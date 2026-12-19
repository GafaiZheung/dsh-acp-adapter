/**
 * Layer 2 — process-level ACP contract tests.
 *
 * Each test drives the real `StdioAcpClient` against `test/fake-acp.mjs` over
 * real pipes, covering the T1–T16 ACP v1 protocol and lifecycle scenarios. Two
 * system-level assertions run across the suite:
 *
 * - **no orphan processes** — after `close()`, `kill(pid, 0)` reports `ESRCH`;
 * - **wire conformance** — every outbound request/notification's `params` is
 *   validated against `@agentclientprotocol/sdk`'s `schema.json` (the SDK is a
 *   devDependency only; it never enters the plugin runtime).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AcpError, type AcpBackgroundEvent, type AcpEvent, type StdioAcpClient } from '../../src/acp/index'
import {
  autoRespond,
  consumePrompt,
  createTestClient,
  sleep,
  waitForProcessExit,
  type RecordingSpawner,
  type TestClientOptions,
} from '../helpers'
import { assertOutboundParamsValid, assertOutboundParamsValidV2 } from './schema-validator'

interface Fixture {
  client: StdioAcpClient
  spawner: RecordingSpawner
}

const live: Fixture[] = []

afterEach(async () => {
  for (const fixture of live.splice(0)) {
    const pid = fixture.client.processId
    await fixture.client.close().catch(() => {})
    if (pid !== undefined) {
      const gone = await waitForProcessExit(pid, 4_000)
      expect(gone, `process ${String(pid)} must exit after close()`).toBe(true)
    }
  }
})

async function open(env?: Readonly<Record<string, string>>, options: TestClientOptions = {}): Promise<{
  client: StdioAcpClient
  spawner: RecordingSpawner
  initialize: Awaited<ReturnType<StdioAcpClient['initialize']>>
  acpSessionId: string
}> {
  const { client, spawner } = createTestClient({ ...options, env })
  live.push({ client, spawner })
  const signal = new AbortController().signal
  const initialize = await client.initialize(signal)
  const session = await client.newSession({ cwd: process.cwd(), signal })
  return { client, spawner, initialize, acpSessionId: session.acpSessionId }
}

async function openUnstarted(env: Readonly<Record<string, string>>, startupTimeoutMs: number): Promise<Fixture & { startupTimeoutMs: number }> {
  const { client, spawner } = createTestClient({ env, startupTimeoutMs })
  live.push({ client, spawner })
  return { client, spawner, startupTimeoutMs }
}

function promptText(events: AcpEvent[]): string {
  return events.filter((event): event is Extract<AcpEvent, { type: 'text' }> => event.type === 'text')
    .map(event => event.text)
    .join('')
}

describe('ACP interactive sessions', () => {
  it('advertises forms and mirrors a question even when the answer outlasts the timeout', async () => {
    const fixture = createTestClient({
      promptTimeoutMs: 250,
      askQuestion: async (question) => {
        expect(question.message).toBe('Which approach should I use?')
        await sleep(400)
        return { action: 'accept', content: { approach: 'review' } }
      },
    })
    live.push(fixture)
    const signal = new AbortController().signal
    await fixture.client.initialize(signal)
    const { acpSessionId } = await fixture.client.newSession({ cwd: process.cwd(), signal })
    const events = await consumePrompt(fixture.client, acpSessionId, { text: '/scenario question' })
    expect(promptText(events)).toContain('answer=accept:review')
    expect(events).toContainEqual(expect.objectContaining({
      type: 'tool-start', kind: 'question', title: 'Question from Fake ACP',
      rawInput: expect.stringContaining('Which approach should I use?'),
    }))
    assertOutboundParamsValid(fixture.spawner.messages, ['initialize', 'session/new', 'session/prompt'])
  })

  it('applies confirmed settings, sends ordered image and resource blocks, and carries late tool titles', async () => {
    const { client, spawner, acpSessionId, initialize } = await open({
      FAKE_ACP_MODE: 'config', FAKE_ACP_CAPS: '{"promptCapabilities":{"image":true,"embeddedContext":true}}',
    })
    const signal = new AbortController().signal
    expect(initialize.promptCapabilities).toEqual({ image: true, embeddedContext: true })
    expect(client.options[0]?.currentValue).toBe('small')
    await client.setOption('model', 'large', signal)
    expect(client.options[0]?.currentValue).toBe('large')
    const blocks = [
      { type: 'text', text: '/scenario late-title' },
      { type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' },
      { type: 'resource', resource: { uri: 'attachment:///test', text: 'test' } },
    ] as const
    const events = []
    for await (const event of client.prompt({ sessionId: acpSessionId, text: blocks, signal })) events.push(event)
    expect(events).toContainEqual(expect.objectContaining({
      type: 'tool-update', status: 'completed',
      details: { title: 'Check project settings', rawInput: '{"name":"workspace"}' },
    }))
    expect(spawner.messages.map(message => message.raw)).toContainEqual(expect.objectContaining({
      method: 'session/prompt', params: { sessionId: acpSessionId, prompt: blocks },
    }))
    assertOutboundParamsValid(spawner.messages, ['initialize', 'session/new', 'session/set_config_option', 'session/prompt'])
  })
})

describe('ACP prompt inactivity', () => {
  it('allows turns longer than the timeout while the backend sends updates', async () => {
    const { client, acpSessionId } = await open(undefined, { promptTimeoutMs: 300 })
    const events = await consumePrompt(client, acpSessionId, { text: '/scenario slow-progress' })
    expect(promptText(events)).toContain('progress-8')
    expect(events.at(-1)).toEqual({ type: 'done', stopReason: 'end_turn' })
  })

  it('excludes time waiting on permission', async () => {
    const { client, acpSessionId } = await open(undefined, { promptTimeoutMs: 250 })
    const events = await consumePrompt(client, acpSessionId, {
      text: '/scenario perm-allow-reject',
      onEvent: event => {
        if (event.type === 'permission') {
          void sleep(400).then(() => client.respondPermission(event.requestId, 'allow_1'))
        }
      },
    })
    expect(promptText(events)).toContain('permission:allow_1')
    expect(events.at(-1)).toEqual({ type: 'done', stopReason: 'end_turn' })
  })

  it.each(['interrupt-wait', 'cancel-hang-kill'])('cancels and recycles %s after silence', async scenario => {
    const { client, spawner, acpSessionId } = await open(undefined, { promptTimeoutMs: 200, cancelGraceMs: 150 })
    const pid = client.processId!
    const events = await consumePrompt(client, acpSessionId, { text: `/scenario ${scenario}` })
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'ACP_TIMEOUT', message: expect.stringContaining('no updates for 200ms') })
    expect(spawner.messages.filter(({ raw }) => raw.method === 'session/cancel')).toHaveLength(1)
    expect(client.connected).toBe(false)
    expect(await waitForProcessExit(pid)).toBe(true)
  })

  it('resumes the inactivity timer when the backend withdraws a question', async () => {
    let closedQuestion = false
    const { client, acpSessionId } = await open(undefined, {
      promptTimeoutMs: 200,
      askQuestion: (_, signal) => new Promise(resolve => {
        signal.addEventListener('abort', () => {
          closedQuestion = true
          resolve({ action: 'cancel' })
        }, { once: true })
      }),
    })
    const events = await consumePrompt(client, acpSessionId, { text: '/scenario withdrawn-question' })
    expect(closedQuestion).toBe(true)
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'ACP_TIMEOUT' })
  })

  it('enforces openToolTimeoutMs ceiling when an open tool call wedges and never settles', async () => {
    const { client, spawner, acpSessionId } = await open(undefined, {
      promptTimeoutMs: 120,
      openToolTimeoutMs: 260,
      cancelGraceMs: 120,
    })
    const pid = client.processId!
    const startedAt = Date.now()
    const events = await consumePrompt(client, acpSessionId, { text: '/scenario wedged-open-tool' })
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(220)
    expect(events).toContainEqual(expect.objectContaining({
      type: 'tool-update',
      callId: 'wedged_1',
      status: 'failed',
    }))
    expect(events.at(-1)).toMatchObject({
      type: 'error',
      code: 'ACP_TIMEOUT',
      message: expect.stringContaining('no updates for 260ms'),
    })
    expect(spawner.messages.filter(({ raw }) => raw.method === 'session/cancel')).toHaveLength(1)
    expect(client.connected).toBe(false)
    expect(await waitForProcessExit(pid)).toBe(true)
  })

  it('restores promptTimeoutMs immediately after an open tool call completes', async () => {
    const { client, acpSessionId } = await open(undefined, {
      promptTimeoutMs: 120,
      openToolTimeoutMs: 1_500,
      cancelGraceMs: 120,
    })
    const startedAt = Date.now()
    const events = await consumePrompt(client, acpSessionId, { text: '/scenario open-tool-then-silence' })
    const elapsed = Date.now() - startedAt
    expect(elapsed).toBeGreaterThanOrEqual(300)
    expect(elapsed).toBeLessThan(1_100)
    expect(events).toContainEqual(expect.objectContaining({
      type: 'tool-update',
      callId: 'ok_1',
      status: 'completed',
    }))
    expect(events.at(-1)).toMatchObject({
      type: 'error',
      code: 'ACP_TIMEOUT',
      message: expect.stringContaining('no updates for 120ms'),
    })
  })
})

describe('T1 text-and-thought', () => {
  it('streams thoughts, text, and PromptResponse usage', async () => {
    const { client, spawner, acpSessionId } = await open({ FAKE_ACP_MODE: 'text-and-thought' })
    const events = await consumePrompt(client, acpSessionId, { text: '/scenario text-and-thought' })
    expect(events.some(event => event.type === 'thought')).toBe(true)
    expect(promptText(events)).toContain('Hello from fake ACP.')
    expect(events.find(event => event.type === 'usage')).toMatchObject({ type: 'usage', inputTokens: 12, outputTokens: 34 })
    expect(events.at(-1)).toEqual({ type: 'done', stopReason: 'end_turn' })
    assertOutboundParamsValid(spawner.messages, ['initialize', 'session/new', 'session/prompt'])
  })

  it('applies a model-specific reasoning effort and reads context usage separately', async () => {
    const { client, spawner, acpSessionId } = await open({ FAKE_ACP_MODE: 'reasoning-context' })
    const signal = new AbortController().signal
    const effort = client.options.find(option => option.category === 'thought_level')!
    await client.selectOption(effort, 'high', signal)
    const events = await consumePrompt(client, acpSessionId, { text: '/scenario reasoning-context' })
    expect(promptText(events)).toBe('model=small effort=high')
    expect(client.contextUsage).toEqual({ used: 50_000, size: 100_000 })
    expect(events.filter(event => event.type === 'usage')).toEqual([
      { type: 'usage', inputTokens: 12, outputTokens: 34, totalTokens: 46 },
    ])
    await client.setOption('model', 'large', signal)
    expect(client.contextUsage).toBeUndefined()
    expect(client.options.find(option => option.category === 'thought_level')).toMatchObject({
      currentValue: 'medium', options: [{ value: 'medium' }, { value: 'xhigh' }],
    })
    assertOutboundParamsValid(spawner.messages, ['initialize', 'session/new', 'session/set_config_option', 'session/prompt'])
  })
})

describe('T2 tool-single', () => {
  it('emits tool-start, completed update, then continuation text', async () => {
    const { client, spawner, acpSessionId } = await open()
    const events = await consumePrompt(client, acpSessionId, { text: '/scenario tool-single' })
    expect(events[0]).toMatchObject({ type: 'tool-start', callId: 'call_1', title: 'Read file' })
    expect(events[1]).toMatchObject({ type: 'tool-update', callId: 'call_1', status: 'completed', text: 'file content' })
    expect(promptText(events)).toContain('done reading')
    expect(events.at(-1)).toMatchObject({ type: 'done' })
    assertOutboundParamsValid(spawner.messages, ['initialize', 'session/new', 'session/prompt'])
  })
})

describe('T3 tool-immediate-done', () => {
  it('emits tool-start and an early completed update from a single tool_call', async () => {
    const { client, acpSessionId } = await open()
    const events = await consumePrompt(client, acpSessionId, { text: '/scenario tool-immediate-done' })
    expect(events[0]).toMatchObject({ type: 'tool-start', callId: 'call_instant' })
    expect(events[1]).toMatchObject({ type: 'tool-update', callId: 'call_instant', status: 'completed', text: 'immediate result' })
    expect(promptText(events)).toContain('instant done')
  })
})

describe('T4 tool-upsert-only', () => {
  it('synthesizes tool-start for an update-first call', async () => {
    const { client, acpSessionId } = await open()
    const events = await consumePrompt(client, acpSessionId, { text: '/scenario tool-upsert-only' })
    expect(events[0]).toMatchObject({ type: 'tool-start', callId: 'call_up', title: 'Upsert tool' })
    expect(events[1]).toMatchObject({ type: 'tool-update', callId: 'call_up', status: 'completed', text: 'upsert result' })
  })
})

describe('T5 tool-multi-serial', () => {
  it('reports both tool cards in order plus the summary text', async () => {
    const { client, acpSessionId } = await open()
    const events = await consumePrompt(client, acpSessionId, { text: '/scenario tool-multi-serial' })
    const starts = events.filter(event => event.type === 'tool-start')
    expect(starts.map(event => (event as { callId: string }).callId)).toEqual(['call_a', 'call_b'])
    expect(promptText(events)).toContain('both tools done')
    expect(events.at(-1)).toMatchObject({ type: 'done' })
  })
})

describe('T6 tool-diff-and-large', () => {
  it('bounds raw input to 16 KiB and output text to 64 KiB with a diff header', async () => {
    const { client, acpSessionId } = await open()
    const events = await consumePrompt(client, acpSessionId, { text: '/scenario tool-diff-and-large' })
    const start = events.find(event => event.type === 'tool-start')
    expect(start).toBeDefined()
    const rawInput = (start as { rawInput?: unknown }).rawInput
    expect(typeof rawInput).toBe('string')
    expect(Buffer.byteLength(String(rawInput), 'utf8')).toBeLessThanOrEqual(16 * 1024 + 64)
    expect(String(rawInput)).toContain('[truncated:')
    const update = events.find(event => event.type === 'tool-update')
    expect(update).toBeDefined()
    const text = (update as { text?: string }).text ?? ''
    expect(text).toContain('--- src/example.ts')
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(64 * 1024 + 64)
  })
})

describe('T7 tool-failed-and-unclosed', () => {
  it('reports failure and settles an unclosed call before done', async () => {
    const { client, acpSessionId } = await open()
    const events = await consumePrompt(client, acpSessionId, { text: '/scenario tool-failed-and-unclosed' })
    expect(events.find(event => event.type === 'tool-update' && event.callId === 'call_fail'))
      .toMatchObject({ status: 'failed', text: 'boom' })
    const unclosed = events.filter(event => event.type === 'tool-update' && event.callId === 'call_open').at(-1)
    expect(unclosed).toBeDefined()
    expect((unclosed as { status: string }).status).toBe('completed')
    expect(events.at(-1)).toMatchObject({ type: 'done' })
  })
})

describe('T8 perm-allow-reject', () => {
  it('selects allow_once for an allow and reject_once for a reject', async () => {
    const { client, spawner, acpSessionId } = await open()
    const allowEvents = await consumePrompt(client, acpSessionId, {
      text: '/scenario perm-allow-reject',
      onEvent: event => {
        if (event.type !== 'permission') return
        const allowOnce = event.options.find(option => option.kind === 'allow_once')
        expect(allowOnce).toBeDefined()
        client.respondPermission(event.requestId, { kind: 'selected', optionId: allowOnce!.optionId })
      },
    })
    expect(promptText(allowEvents)).toContain('permission:allow_1')

    const rejectEvents = await consumePrompt(client, acpSessionId, {
      text: '/scenario perm-allow-reject',
      onEvent: event => {
        if (event.type !== 'permission') return
        const rejectOnce = event.options.find(option => option.kind === 'reject_once')
        expect(rejectOnce).toBeDefined()
        client.respondPermission(event.requestId, { kind: 'selected', optionId: rejectOnce!.optionId })
      },
    })
    expect(promptText(rejectEvents)).toContain('permission:reject_1')
    assertOutboundParamsValid(spawner.messages, ['initialize', 'session/new', 'session/prompt'])
  })
})

describe('T9 perm-only-allow-always', () => {
  it('fails closed even when DSH allows and only allow_always is offered', async () => {
    const { client, spawner, acpSessionId } = await open()
    const events = await consumePrompt(client, acpSessionId, {
      text: '/scenario perm-only-allow-always',
      onEvent: event => {
        if (event.type !== 'permission') return
        // A DSH allow must never be silently promoted to a permanent allow.
        const allowAlways = event.options.find(option => option.kind === 'allow_always')
        expect(allowAlways).toBeDefined()
        client.respondPermission(event.requestId, { kind: 'cancelled' })
      },
    })
    expect(promptText(events)).toContain('permission:cancelled')
    await vi.waitFor(() => expect(client.stderrTail()).toContain('perm-option:cancelled'))
    assertOutboundParamsValid(spawner.messages, ['initialize', 'session/new', 'session/prompt'])
    const responses = spawner.messages.filter(message => message.raw['result'] !== undefined)
    for (const response of responses) {
      const result = response.raw['result'] as { outcome?: { outcome?: string } }
      if (result.outcome === undefined) continue
      expect(result.outcome.outcome).toBe('cancelled')
    }
  })
})

describe('T10 perm-before-tool', () => {
  it('delivers a permission request before any tool_call and links the call id', async () => {
    const { client, acpSessionId } = await open()
    let permissionCallId: string | undefined
    const events = await consumePrompt(client, acpSessionId, {
      text: '/scenario perm-before-tool',
      onEvent: (event) => {
        if (event.type !== 'permission') return
        permissionCallId = event.callId
        const allowOnce = event.options.find(option => option.kind === 'allow_once')
        client.respondPermission(event.requestId, { kind: 'selected', optionId: allowOnce!.optionId })
      },
    })
    expect(permissionCallId).toBe('early_call')
    const firstTool = events.find(event => event.type === 'tool-start')
    expect(firstTool).toMatchObject({ callId: 'early_call' })
    expect(promptText(events)).toContain('permission:allow_1')
  })
})

describe('T11 cancel-with-pending-perm', () => {
  it('flushes the pending permission as cancelled and keeps the process reusable', async () => {
    const { client, acpSessionId } = await open()
    const controller = new AbortController()
    const iterate = async (): Promise<void> => {
      for await (const event of client.prompt({
        sessionId: acpSessionId,
        text: '/scenario cancel-with-pending-perm',
        signal: controller.signal,
      })) {
        if (event.type === 'permission') controller.abort()
        if (event.type === 'done' || event.type === 'error') return
      }
    }
    await expect(iterate()).rejects.toMatchObject({ name: 'AbortError' })
    await sleep(150)
    expect(client.stderrTail()).toMatch(/perm-outcome:cancelled|cancel-notification/)
    // The prompt settled within the cancel grace, so the CLI process survives.
    expect(client.connected).toBe(true)
    const followUp = await consumePrompt(client, acpSessionId, { text: '/scenario text-and-thought' })
    expect(promptText(followUp)).toContain('Hello from fake ACP.')
  })
})

describe('T12 cancel-hang-kill', () => {
  it('kills a CLI that ignores session/cancel and exits promptly without orphans', async () => {
    const { client, acpSessionId } = await open()
    const pid = client.processId
    expect(pid).toBeDefined()
    const controller = new AbortController()
    const start = Date.now()
    const iterate = async (): Promise<void> => {
      for await (const event of client.prompt({
        sessionId: acpSessionId,
        text: '/scenario cancel-hang-kill',
        signal: controller.signal,
      })) {
        if (event.type === 'text') controller.abort()
        if (event.type === 'done' || event.type === 'error') return
      }
    }
    await expect(iterate()).rejects.toMatchObject({ name: 'AbortError' })
    const elapsed = Date.now() - start
    expect(elapsed).toBeLessThan(6_000)
    const gone = await waitForProcessExit(pid!, 4_000)
    expect(gone).toBe(true)
    expect(client.stderrTail()).toMatch(/cancel-notification/)
  })
})

describe('T13 resume-and-load', () => {
  it('resumes with session/resume when advertised', async () => {
    const { client, spawner } = await open({ FAKE_ACP_MODE: 'resume-ok' })
    const info = await client.resumeSession({ sessionId: 'sess_old', cwd: process.cwd(), signal: new AbortController().signal })
    expect(info.acpSessionId).toBe('sess_old')
    expect(client.sessionCapabilities.resume).toBe(true)
    assertOutboundParamsValid(spawner.messages, ['initialize', 'session/new', 'session/resume'])
  })

  it('maps -32002 to recoverable ACP_RESUME_UNAVAILABLE', async () => {
    const { client } = await open({ FAKE_ACP_MODE: 'resume-404' })
    await expect(client.resumeSession({ sessionId: 'sess_old', cwd: process.cwd(), signal: new AbortController().signal }))
      .rejects.toMatchObject({ code: 'ACP_RESUME_UNAVAILABLE', recoverable: true })
  })

  it('falls back to session/load and suppresses replayed updates', async () => {
    const { client, spawner } = await open({ FAKE_ACP_MODE: 'load-only' })
    const info = await client.resumeSession({ sessionId: 'sess_old', cwd: process.cwd(), signal: new AbortController().signal })
    expect(info.acpSessionId).toBe('sess_old')
    expect(client.sessionCapabilities.load).toBe(true)
    expect(client.sessionCapabilities.resume).toBe(true)
    assertOutboundParamsValid(spawner.messages, ['initialize', 'session/new', 'session/load'])
    // Replayed updates must not leak into the next prompt's event stream.
    const events = await consumePrompt(client, 'sess_old', { text: '/scenario resume-and-load' })
    expect(promptText(events)).toBe('resumed context')
  })
})

describe('T14 auth-required', () => {
  it('maps -32000 on session/new to ACP_AUTH_REQUIRED with a login hint', async () => {
    const { client } = await open({ FAKE_ACP_MODE: 'auth-required' }).catch(error => ({ error })) as { error?: unknown; client?: StdioAcpClient }
    // open() rejects; build the client manually to inspect the error.
    if (client !== undefined) await client.close()
    const manual = createTestClient({ env: { FAKE_ACP_MODE: 'auth-required' } })
    live.push({ client: manual.client, spawner: manual.spawner })
    const signal = new AbortController().signal
    await manual.client.initialize(signal)
    let caught: unknown
    try {
      await manual.client.newSession({ cwd: process.cwd(), signal })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(AcpError)
    expect(caught).toMatchObject({ code: 'ACP_AUTH_REQUIRED' })
    expect((caught as AcpError).message).toMatch(/authentication|login/i)
  })
})

describe('T15 crash-and-protocol-fault', () => {
  it('startup-noise: tolerates two non-JSON lines before the handshake', async () => {
    const fixture = await open({ FAKE_ACP_MODE: 'startup-noise', FAKE_ACP_NOISE_LINES: '2' })
    expect(fixture.initialize.protocolVersion).toBe('1')
  })

  it('startup-noise-excess: rejects too much non-JSON startup output', async () => {
    const { client } = await openUnstarted({ FAKE_ACP_MODE: 'startup-noise', FAKE_ACP_NOISE_LINES: '6' }, 5_000)
    await expect(client.initialize(new AbortController().signal)).rejects.toMatchObject({ code: 'ACP_PROTOCOL_ERROR' })
  })

  it('startup-timeout: reports ACP_START_TIMEOUT and reaps the process', async () => {
    const { client } = await openUnstarted({ FAKE_ACP_MODE: 'startup-timeout' }, 700)
    await expect(client.initialize(new AbortController().signal)).rejects.toMatchObject({ code: 'ACP_START_TIMEOUT' })
  })

  it('bad-json: reports ACP_PROTOCOL_ERROR on non-JSON runtime output', async () => {
    const { client, acpSessionId } = await open({ FAKE_ACP_MODE: 'bad-json' })
    const events = await consumePrompt(client, acpSessionId, { text: '/scenario bad-json' })
    const terminal = events.at(-1)
    expect(terminal).toMatchObject({ type: 'error', code: 'ACP_PROTOCOL_ERROR' })
  })

  it('line-too-large: reports ACP_LINE_TOO_LARGE', async () => {
    const { client, acpSessionId } = await open({ FAKE_ACP_MODE: 'line-too-large' })
    const events = await consumePrompt(client, acpSessionId, { text: '/scenario line-too-large' })
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'ACP_LINE_TOO_LARGE' })
  })

  it('crash-mid-prompt: reports ACP_PROCESS_EXITED with a redacted stderr tail', async () => {
    const { client, acpSessionId } = await open({ FAKE_ACP_MODE: 'crash-mid-prompt' })
    const events = await consumePrompt(client, acpSessionId, { text: '/scenario crash-mid-prompt' })
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'ACP_PROCESS_EXITED' })
    const stderr = client.stderrTail()
    expect(stderr).toContain('[REDACTED]')
    expect(stderr).not.toContain('sk-abcdefghijklmnopqrstuvwxyz012345')
  })
})

describe('T16 unadvertised-rpc-and-flood', () => {
  it('answers fs/* with -32601 and delivers the control-plane tool update under a text flood', async () => {
    const { client, acpSessionId } = await open({ FAKE_ACP_MODE: 'unadvertised-rpc-and-flood' })
    const start = Date.now()
    const events = await consumePrompt(client, acpSessionId, { text: '/scenario unadvertised-rpc-and-flood' })
    const elapsed = Date.now() - start
    expect(elapsed).toBeLessThan(10_000)
    await vi.waitFor(() => expect(client.stderrTail()).toContain('fs-response:-32601'))
    const toolUpdate = events.find(event => event.type === 'tool-update')
    expect(toolUpdate).toMatchObject({ callId: 'call_flood', status: 'completed' })
    const textEvents = events.filter(event => event.type === 'text')
    // Consecutive deltas coalesce while the reader catches up; 2000 chars must
    // never produce 2000 events (exact counts depend on scheduling).
    expect(textEvents.length).toBeLessThan(200)
    expect(promptText(events)).toContain('flood done')
    expect(events.at(-1)).toMatchObject({ type: 'done' })
    expect(events.some(event => event.type === 'error')).toBe(false)
  })
})

describe('lifecycle', () => {
  it('close() is idempotent and leaves no orphan process', async () => {
    const { client } = await open()
    const pid = client.processId
    expect(pid).toBeDefined()
    await Promise.all([client.close(), client.close(), client.close()])
    expect(await waitForProcessExit(pid!, 4_000)).toBe(true)
    await expect(client.initialize(new AbortController().signal)).rejects.toMatchObject({ code: 'ACP_CLOSED' })
  })

  it('rejects concurrent prompts with ACP_PROMPT_BUSY', async () => {
    const { client, acpSessionId } = await open({ FAKE_ACP_MODE: 'cancel-hang-kill' })
    const controller = new AbortController()
    const first = consumePrompt(client, acpSessionId, { text: '/scenario cancel-hang-kill', signal: controller.signal }).catch(() => [])
    await sleep(100)
    await expect(client.prompt({ sessionId: acpSessionId, text: 'second', signal: new AbortController().signal }).next())
      .rejects.toMatchObject({ code: 'ACP_PROMPT_BUSY' })
    controller.abort()
    await first
  })

  it('fails unsupported reverse methods immediately (defense in depth)', async () => {
    const { client, acpSessionId } = await open()
    // The fake server's T16 scenario already proves the -32601 path end to end.
    const events = await consumePrompt(client, acpSessionId, { text: '/scenario unadvertised-rpc-and-flood' })
    expect(events.at(-1)).toMatchObject({ type: 'done' })
    await vi.waitFor(() => expect(client.stderrTail()).toContain('fs-response:-32601'))
  })

  it('rejects spawn of a missing executable with ACP_BINARY_NOT_FOUND', async () => {
    const { client } = createTestClient({ command: '/nonexistent/dsh-acp-binary', args: [] })
    live.push({ client, spawner: createTestClient().spawner })
    await expect(client.initialize(new AbortController().signal)).rejects.toMatchObject({ code: 'ACP_BINARY_NOT_FOUND' })
  })
})

describe('ACP session titles and authentication state', () => {
  it('delivers a backend session_info_update title without treating it as transcript text', async () => {
    const titles: Array<{ sessionId: string; title: string }> = []
    const { client, spawner } = createTestClient({ onSessionTitle: update => titles.push(update) })
    live.push({ client, spawner })
    const signal = new AbortController().signal
    await client.initialize(signal)
    const { acpSessionId } = await client.newSession({ cwd: process.cwd(), signal })
    const events = await consumePrompt(client, acpSessionId, { text: '/scenario session-title' })
    expect(promptText(events)).toContain('ok')
    expect(titles).toContainEqual({ sessionId: acpSessionId, title: 'Backend generated title' })
    assertOutboundParamsValid(spawner.messages, ['initialize', 'session/new', 'session/prompt'])
  })

  it('falls back to session/list when the backend does not push a title', async () => {
    const titles: Array<{ sessionId: string; title: string }> = []
    const { client, spawner } = createTestClient({
      env: { FAKE_ACP_CAPS: '{"sessionCapabilities":{"resume":{},"close":{},"list":{}}}' },
      onSessionTitle: update => titles.push(update),
    })
    live.push({ client, spawner })
    const signal = new AbortController().signal
    await client.initialize(signal)
    const { acpSessionId } = await client.newSession({ cwd: process.cwd(), signal })
    await consumePrompt(client, acpSessionId, { text: '/scenario list-title' })
    await vi.waitFor(() => expect(titles).toContainEqual({ sessionId: acpSessionId, title: 'List generated title' }))
    expect(spawner.messages.some(message => message.raw['method'] === 'session/list')).toBe(true)
  })

  it('sends session/set_title only when the capability is advertised', async () => {
    const caps = '{"sessionCapabilities":{"resume":{},"close":{},"title":{}}}'
    const { client, spawner } = createTestClient({ env: { FAKE_ACP_CAPS: caps } })
    live.push({ client, spawner })
    const signal = new AbortController().signal
    const initialize = await client.initialize(signal)
    expect(initialize.capabilities.title).toBe(true)
    const { acpSessionId } = await client.newSession({ cwd: process.cwd(), signal })
    await client.setSessionTitle?.({ sessionId: acpSessionId, title: 'User title', signal })
    expect(spawner.messages.some(message => message.raw['method'] === 'session/set_title')).toBe(true)
  })

  it('reads ACP auth/status when the agent advertises it', async () => {
    const { client, spawner } = createTestClient({ env: { FAKE_ACP_CAPS: '{"auth":{"status":{}}}' } })
    live.push({ client, spawner })
    const initialize = await client.initialize(new AbortController().signal)
    expect(initialize.authStatus).toEqual({
      state: 'authenticated',
      accounts: [{ label: 'Fake account', active: true }],
    })
    expect(client.authStatus?.state).toBe('authenticated')
    expect(spawner.messages.some(message => message.raw['method'] === 'auth/status')).toBe(true)
  })
})

describe('v2 contract scenarios', () => {
  it('tool-concurrent-batch: delivers concurrent tool-start calls and settles both cleanly', async () => {
    const { client, acpSessionId } = await open()
    const events = await consumePrompt(client, acpSessionId, { text: '/scenario tool-concurrent-batch' })
    const starts = events.filter(e => e.type === 'tool-start')
    const updates = events.filter(e => e.type === 'tool-update')
    expect(starts.map(s => s.callId)).toEqual(['batch_1', 'batch_2'])
    expect(updates.filter(u => u.status === 'completed').map(u => u.callId).sort()).toEqual(['batch_1', 'batch_2'])
    expect(events.at(-1)).toMatchObject({ type: 'done', stopReason: 'end_turn' })
  })

  it('structured-tools: attaches normalized kind, diffs, terminal, and web details', async () => {
    const { client, acpSessionId } = await open()
    const events = await consumePrompt(client, acpSessionId, { text: '/scenario structured-tools' })
    const execUpdate = events.find(e => e.type === 'tool-update' && e.callId === 'st_exec')
    const editUpdate = events.find(e => e.type === 'tool-update' && e.callId === 'st_edit')
    const fetchUpdate = events.find(e => e.type === 'tool-update' && e.callId === 'st_fetch')
    expect(execUpdate).toMatchObject({ type: 'tool-update', details: { kind: 'execute', terminal: { command: 'npm test', exitCode: 0 } } })
    expect(editUpdate).toMatchObject({ type: 'tool-update', details: { kind: 'edit', diffs: [{ path: 'src/app.ts', oldText: 'v1', newText: 'v2' }] } })
    expect(fetchUpdate).toMatchObject({ type: 'tool-update', details: { kind: 'fetch', web: { mode: 'fetch', url: 'https://example.com/docs', statusCode: 200 } } })
  })

  it('available-commands: captures advertised slash commands via available_commands_update', async () => {
    const observed: Array<readonly { name: string }[]> = []
    const { client, spawner } = createTestClient({ onAvailableCommands: cmds => observed.push(cmds) })
    live.push({ client, spawner })
    const signal = new AbortController().signal
    await client.initialize(signal)
    const { acpSessionId } = await client.newSession({ cwd: process.cwd(), signal })
    await consumePrompt(client, acpSessionId, { text: '/scenario available-commands' })
    expect(client.availableCommands.map(c => c.name)).toEqual(['plan', 'review'])
    expect(observed.at(-1)?.map(c => c.name)).toEqual(['plan', 'review'])
  })

  it('agy-inline-404: turns antigravity in-band 404 warning before end_turn into a structured turn error', async () => {
    const { client, acpSessionId } = await open({ FAKE_ACP_MODE: 'agy-inline-404' })
    const events = await consumePrompt(client, acpSessionId, { text: '/scenario agy-inline-404' })
    expect(client.dialect.id).toBe('antigravity')
    expect(events.at(-1)).toMatchObject({
      type: 'error',
      code: 'ACP_AGENT_ERROR',
      retryable: true,
    })
    const err = events.at(-1) as Extract<AcpEvent, { type: 'error' }>
    expect(err.message).toContain('NOT_FOUND (code 404)')
    expect(err.message).toContain('404 NOT_FOUND')
  })

  it('additionalDirectories: sends additionalDirectories only when advertised and validates against ACP schema', async () => {
    const extraDir = process.cwd()
    const { client, spawner } = createTestClient({
      env: { FAKE_ACP_CAPS: JSON.stringify({ sessionCapabilities: { additionalDirectories: {}, resume: {} } }) },
    })
    live.push({ client, spawner })
    const signal = new AbortController().signal
    const handshake = await client.initialize(signal)
    expect(handshake.capabilities.additionalDirectories).toBe(true)

    const { acpSessionId } = await client.newSession({ cwd: process.cwd(), additionalDirectories: [extraDir], signal })
    await client.resumeSession({ sessionId: acpSessionId, cwd: process.cwd(), additionalDirectories: [extraDir], signal })

    const newMsg = spawner.messages.find(m => m.raw['method'] === 'session/new')
    const resumeMsg = spawner.messages.find(m => m.raw['method'] === 'session/resume')
    expect((newMsg?.raw['params'] as Record<string, unknown>)['additionalDirectories']).toEqual([extraDir])
    expect((resumeMsg?.raw['params'] as Record<string, unknown>)['additionalDirectories']).toEqual([extraDir])
  })

  it('long-open-tool: suppresses prompt inactivity timeout while a schedule/long tool call is open', async () => {
    const { client, acpSessionId } = await open(undefined, { promptTimeoutMs: 150 })
    const events = await consumePrompt(client, acpSessionId, { text: '/scenario long-open-tool' })
    expect(promptText(events)).toContain('schedule finished')
    expect(events.at(-1)).toEqual({ type: 'done', stopReason: 'end_turn' })
    const start = events.find(e => e.type === 'tool-start' && e.callId === 'sched_1')
    expect(start).toMatchObject({ type: 'tool-start', title: 'Run schedule', kind: 'other' })
  })
})

describe('Experimental ACP v2 protocol negotiation and background jobs', () => {
  it('negotiates ACP v2, validates outbound params against SDK v2 schema, runs v2 prompts/options/permissions, and cancels background terminals/tools', async () => {
    const bgEvents: AcpBackgroundEvent[] = []
    const { client, spawner, initialize, acpSessionId } = await open(
      { FAKE_ACP_PROTOCOL: '2' },
      { experimentalAcpV2: true, onBackgroundEvent: e => bgEvents.push(e) },
    )
    expect(client.protocolVersion).toBe(2)
    expect(initialize.protocolVersion).toBe('2')
    expect(initialize.capabilities.resume).toBe(true)
    expect(initialize.capabilities.list).toBe(true)
    expect(initialize.capabilities.options).toBe(true)
    expect(initialize.promptCapabilities).toEqual({ image: true, embeddedContext: true })

    // v2 session/set_config_option uses `type: 'id'` and parses `configId`.
    const modelOpt = client.options.find(opt => opt.category === 'model')
    expect(modelOpt?.id).toBe('model')
    await client.setOption('model', 'large', new AbortController().signal)
    expect(client.options.find(opt => opt.category === 'model')?.currentValue).toBe('large')

    // v2 prompt + background terminal continuing past idle + terminal/cancel.
    const events = await consumePrompt(client, acpSessionId, { text: '/scenario v2-bg-terminal' })
    expect(promptText(events)).toContain('started background server')
    expect(events.find(e => e.type === 'usage')).toMatchObject({ inputTokens: 5, outputTokens: 7, totalTokens: 12 })
    expect(events.at(-1)).toEqual({ type: 'done', stopReason: 'end_turn' })
    await sleep(60)
    expect(client.hasActiveBackground).toBe(true)
    expect(bgEvents.some(e => e.type === 'started' && e.kind === 'terminal' && e.id === 'term_bg_1' && e.cancellable)).toBe(true)
    expect(bgEvents.some(e => e.type === 'output' && e.text.includes('listening on :3000'))).toBe(true)

    await client.cancelTerminal({ sessionId: acpSessionId, terminalId: 'term_bg_1' })
    await sleep(30)
    expect(client.hasActiveBackground).toBe(false)
    expect(bgEvents.some(e => e.type === 'settled' && e.status === 'killed' && e.detail === 'signal: SIGTERM')).toBe(true)

    // v2 permission request with command subject.
    const permEvents = await consumePrompt(client, acpSessionId, {
      text: '/scenario v2-permission',
      onEvent: event => {
        if (event.type === 'permission') {
          expect(event.title).toBe('Run deploy script')
          expect(event.kind).toBe('execute')
          client.respondPermission(event.requestId, 'allow_1')
        }
      },
    })
    expect(promptText(permEvents)).toContain('v2-perm:allow_1')

    // v2 background tool call cancellation via tool_call/cancel.
    await consumePrompt(client, acpSessionId, { text: '/scenario v2-bg-tool-cancel' })
    expect(bgEvents.some(e => e.type === 'started' && e.kind === 'tool_call' && e.id === 'tc_bg_1')).toBe(true)
    await client.cancelToolCall({ sessionId: acpSessionId, toolCallId: 'tc_bg_1' })
    await sleep(30)
    expect(bgEvents.some(e => e.type === 'settled' && e.key === 'tool_call:tc_bg_1' && e.status === 'killed')).toBe(true)

    assertOutboundParamsValidV2(spawner.messages, [
      'initialize',
      'session/new',
      'session/list',
      'session/set_config_option',
      'session/prompt',
      'terminal/cancel',
      'tool_call/cancel',
    ])
  })

  it('falls back cleanly to ACP v1 when a v1-only CLI rejects initialize(v2)', async () => {
    const { client, initialize, acpSessionId } = await open(
      { FAKE_ACP_PROTOCOL: 'v1-reject-v2' },
      { experimentalAcpV2: true },
    )
    expect(client.protocolVersion).toBe(1)
    expect(initialize.protocolVersion).toBe('1')
    const events = await consumePrompt(client, acpSessionId, { text: '/scenario text-and-thought' })
    expect(promptText(events)).toContain('Hello from fake ACP.')
  })

  it('reconnects with pure ACP v1 capabilities when a legacy v1 CLI downgrades a v2 probe and askQuestion is active', async () => {
    const { client, initialize, acpSessionId } = await open(
      { FAKE_ACP_PROTOCOL: 'v1-downgrade' },
      {
        experimentalAcpV2: true,
        askQuestion: async () => ({ action: 'accept', content: { approach: 'review' } }),
      },
    )
    expect(client.protocolVersion).toBe(1)
    expect(initialize.protocolVersion).toBe('1')
    await vi.waitFor(() => expect(client.stderrTail()).toContain('FAKE_ACP:EVENT:v1-init-elicitation:true'))
    const events = await consumePrompt(client, acpSessionId, { text: '/scenario question' })
    expect(promptText(events)).toContain('answer=accept:review')
  })

  it('queries quota/status on initialize when advertised and tracks quota/status_update + usage_update.cost', async () => {
    const quotaUpdates: Array<{ pools: readonly { poolId: string; meters: readonly { usedPercent?: number }[] }[] }> = []
    const costUpdates: Array<{ amount: number; currency: string }> = []
    const { client, initialize, acpSessionId, spawner } = await open(
      { FAKE_ACP_CAPS: JSON.stringify({ quota: {} }) },
      {
        backendId: 'codex',
        onQuotaStatus: status => { quotaUpdates.push(status) },
        onSessionCost: cost => { costUpdates.push(cost) },
      },
    )
    expect(initialize.capabilities.quota).toBe(true)
    expect(initialize.quotaStatus?.pools[0]?.meters[0]?.usedPercent).toBe(25)
    expect(client.quotaStatus?.pools[0]?.meters[0]?.usedPercent).toBe(25)

    const events = await consumePrompt(client, acpSessionId, { text: '/scenario quota-and-cost' })
    expect(promptText(events)).toContain('quota-and-cost-ok')
    expect(client.contextUsage).toEqual({ used: 18_500, size: 200_000 })
    expect(client.sessionCost).toEqual({ amount: 0.32, currency: 'USD' })
    expect(costUpdates).toEqual([{ amount: 0.32, currency: 'USD' }])
    expect(client.quotaStatus?.pools[0]?.meters[0]?.usedPercent).toBe(67)
    expect(client.quotaStatus?.pools[0]?.meters[0]?.resetsAt).toBe(new Date(1797271200 * 1000).toISOString())
    expect(quotaUpdates.at(-1)?.pools[0]?.meters[0]?.usedPercent).toBe(67)

    assertOutboundParamsValid(spawner.messages, [
      'initialize',
      'quota/status',
      'session/new',
      'session/prompt',
    ])

    // Subsequent usage_update._meta must not clobber or downgrade authoritative protocol quota.
    const updatesBeforeMeta = quotaUpdates.length
    const metaEvents = await consumePrompt(client, acpSessionId, { text: '/scenario quota-meta-ignored-when-protocol' })
    expect(promptText(metaEvents)).toContain('meta-sent')
    expect(client.quotaStatus?.source).toBe('protocol')
    expect(client.quotaStatus?.pools[0]?.meters[0]?.usedPercent).toBe(67)
    expect(quotaUpdates).toHaveLength(updatesBeforeMeta)
  })

  it('preserves ACP_QUOTA_EXCEEDED resetsAt hint even on backends with generic rate-limit classifyError rules', async () => {
    const { client, acpSessionId } = await open(undefined, { backendId: 'claude-code' })
    const events = await consumePrompt(client, acpSessionId, { text: '/scenario quota-exceeded' })
    const errorEvent = events.find((e): e is Extract<AcpEvent, { type: 'error' }> => e.type === 'error')
    expect(errorEvent).toMatchObject({
      type: 'error',
      code: 'ACP_QUOTA_EXCEEDED',
      retryable: true,
    })
    expect(errorEvent?.hint).toContain('2026-12-14T18:00:00Z')
  })

  it('isolates out-of-range _meta timestamps and throwing quota/cost callbacks without failing the turn', async () => {
    const { client, acpSessionId } = await open(undefined, {
      backendId: 'codex',
      onQuotaStatus: () => { throw new Error('quota observer boom') },
      onSessionCost: () => { throw new Error('cost observer boom') },
    })
    const events = await consumePrompt(client, acpSessionId, { text: '/scenario quota-meta-out-of-range-ts' })
    expect(promptText(events)).toContain('out-of-range-ok')
    expect(events.some(e => e.type === 'error')).toBe(false)
    expect(client.sessionCost).toEqual({ amount: 0.05, currency: 'USD' })
    expect(client.quotaStatus?.pools[0]?.meters[0]).toMatchObject({
      meterId: 'primary',
      usedPercent: 40,
      window: 'PT5H',
    })
    expect(client.quotaStatus?.pools[0]?.meters[0]?.resetsAt).toBeUndefined()
  })

  it('propagates ACP_TIMEOUT, ACP_PROCESS_EXITED, and ACP_PROTOCOL_ERROR cleanly after ACP v2 prompt acceptance', async () => {
    // 1. ACP v2 prompt timeout when CLI ignores session/cancel and is killed via close().
    const timeoutSession = await open(
      { FAKE_ACP_PROTOCOL: '2' },
      { experimentalAcpV2: true, promptTimeoutMs: 180, cancelGraceMs: 120 },
    )
    expect(timeoutSession.client.protocolVersion).toBe(2)
    const timeoutPid = timeoutSession.client.processId!
    const timeoutEvents = await consumePrompt(timeoutSession.client, timeoutSession.acpSessionId, {
      text: '/scenario cancel-hang-kill',
    })
    expect(timeoutEvents.at(-1)).toMatchObject({
      type: 'error',
      code: 'ACP_TIMEOUT',
      message: expect.stringContaining('no updates for 180ms'),
    })
    expect(timeoutSession.client.connected).toBe(false)
    expect(await waitForProcessExit(timeoutPid)).toBe(true)

    // 2. ACP v2 unexpected CLI process exit mid-prompt after acceptPromptV2.
    const crashSession = await open(
      { FAKE_ACP_PROTOCOL: '2' },
      { experimentalAcpV2: true },
    )
    const crashPid = crashSession.client.processId!
    const crashEvents = await consumePrompt(crashSession.client, crashSession.acpSessionId, {
      text: '/scenario crash-mid-prompt',
    })
    expect(crashEvents.at(-1)).toMatchObject({
      type: 'error',
      code: 'ACP_PROCESS_EXITED',
    })
    const crashErr = crashEvents.at(-1) as Extract<AcpEvent, { type: 'error' }>
    expect(crashErr.message).not.toContain('sk-abcdefghijklmnopqrstuvwxyz012345')
    expect(await waitForProcessExit(crashPid)).toBe(true)

    // 3. ACP v2 NDJSON framing error mid-prompt after acceptPromptV2.
    const badJsonSession = await open(
      { FAKE_ACP_PROTOCOL: '2' },
      { experimentalAcpV2: true },
    )
    const badJsonPid = badJsonSession.client.processId!
    const badJsonEvents = await consumePrompt(badJsonSession.client, badJsonSession.acpSessionId, {
      text: '/scenario bad-json',
    })
    expect(badJsonEvents.at(-1)).toMatchObject({
      type: 'error',
      code: 'ACP_PROTOCOL_ERROR',
    })
    expect(await waitForProcessExit(badJsonPid)).toBe(true)
  })
})
