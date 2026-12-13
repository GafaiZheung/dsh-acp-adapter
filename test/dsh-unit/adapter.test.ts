import { describe, expect, it, vi } from 'vitest'
import { AcpLlmAdapter, deriveLocalTitle, pendingUserText } from '../../src/adapter'
import type { AcpStepInput, AdapterBridge } from '../../src/adapter'
import { acpPromptBlocks, MAX_EMBEDDED_BYTES } from '../../src/attachments'
import { BridgeError } from '../../src/errors'
import type { AcpEvent } from '../../src/acp/types'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { asBinding, bindingStub, createFakeAgent, backend } from './fixtures'

function makeAdapter(options: {
  events?: AcpEvent[]
  promptOpen?: boolean
  agentMessages?: { role: 'user' | 'assistant' | 'tool'; content: { type: string; text?: string }[] }[]
  lazyAttach?: boolean
  stepInput?: AcpStepInput
} = {}) {
  const fake = createFakeAgent({ agentPreset: 'acp-codex', messages: options.agentMessages })
  const stub = bindingStub(options.events ?? [], { promptOpen: options.promptOpen })
  const ensureAttached = vi.fn(async (sessionId: never) => (
    options.lazyAttach === true && String(sessionId) === 'sess_lazy' ? asBinding(stub) : undefined
  ))
  const bridge: AdapterBridge = {
    providerName: 'ACP bridge',
    listBackends: () => [backend()],
    backendForModel: model => (model === 'codex' ? backend() : undefined),
    bindingFor: sessionId => (
      options.lazyAttach === true || String(sessionId) !== 'sess_test' ? undefined : asBinding(stub)
    ),
    agentForSession: () => fake.agent,
    stepInput: () => options.stepInput,
    ensureAttached,
  }
  return { adapter: new AcpLlmAdapter(bridge), stub, fake, ensureAttached }
}

function options(overrides: Partial<GenerateOptions> = {}): GenerateOptions {
  return {
    provider: 'acp',
    model: 'codex',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    sessionId: 'sess_test' as never,
    ...overrides,
  }
}

async function collect(iterable: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

describe('AcpLlmAdapter', () => {
  it('omits acp models from the native model catalog so ACP is entered via presets', async () => {
    const { adapter } = makeAdapter()
    expect(adapter.providerInfo('acp')).toEqual({ id: 'acp', name: 'ACP bridge' })
    await expect(adapter.listModels('acp')).resolves.toEqual([])
    await expect(adapter.listModels('other')).resolves.toEqual([])
  })

  it('disables automatic retries (side-effecting prompts)', () => {
    const { adapter } = makeAdapter()
    expect(adapter.providerRetryPolicy('acp')).toMatchObject({ mode: 'normal', maxRetries: 0 })
  })

  it('resolves known backend models and rejects unknown ones', async () => {
    const { adapter } = makeAdapter()
    await expect(adapter.resolveModel('acp', 'codex')).resolves.toMatchObject({ id: 'codex', name: 'Codex CLI' })
    await expect(adapter.resolveModel('acp', 'nope')).rejects.toMatchObject({ code: 'ACP_UNKNOWN_BACKEND' })
    await expect(adapter.resolveModel('other', 'codex')).rejects.toMatchObject({ code: 'ACP_ROUTE_MISMATCH' })
  })

  it('computes valid DSH 0.3 image request targets and encodes image blocks with maxImageBytes/imageTargetBytes', async () => {
    const { adapter } = makeAdapter()
    const target = adapter.imageRequestTarget('acp', 'codex', {
      attachmentId: 'img_1' as never,
      mediaType: 'image/png',
      bytes: 1024,
      width: 64,
      height: 32,
    })
    expect(target).toEqual({
      width: 64,
      height: 32,
      maxImageBytes: MAX_EMBEDDED_BYTES,
      imageTargetBytes: 1024,
    })
    const oversized = adapter.imageRequestTarget('acp', 'codex', {
      attachmentId: 'img_2' as never,
      mediaType: 'image/png',
      bytes: MAX_EMBEDDED_BYTES * 3,
      width: 1200,
      height: 800,
    })
    expect(oversized.imageTargetBytes).toBe(MAX_EMBEDDED_BYTES)
    expect(oversized.imageTargetBytes).toBeLessThanOrEqual(oversized.maxImageBytes)

    const readImageRequest = vi.fn(async () => ({
      mediaType: 'image/png' as const,
      data: new Uint8Array([1, 2, 3]),
    }))
    const blocks = await acpPromptBlocks(
      [{
        type: 'image',
        attachment: {
          attachmentId: 'img_1' as never,
          mediaType: 'image/png',
          bytes: 3,
          width: 12,
          height: 12,
          name: 'pixel.png',
        },
      }],
      {
        readImageRequest: readImageRequest as never,
        readFileStream: (async function* () {}) as never,
        fileHostPath: () => undefined,
      },
      { image: true, embeddedContext: false },
      new AbortController().signal,
    )
    expect(readImageRequest).toHaveBeenCalledWith(
      expect.objectContaining({ width: 12, height: 12 }),
      { width: 12, height: 12, maxImageBytes: MAX_EMBEDDED_BYTES, imageTargetBytes: MAX_EMBEDDED_BYTES },
      expect.any(AbortSignal),
    )
    expect(blocks).toEqual([{ type: 'image', mimeType: 'image/png', data: 'AQID' }])
  })

  it('starts a prompt with the pending user text and forwards consume chunks', async () => {
    const { adapter, stub } = makeAdapter({ events: [{ type: 'text', text: 'hi' }, { type: 'done', stopReason: 'end_turn' }] })
    const chunks = await collect(adapter.stream(options()))
    expect(stub.ensurePrompt).toHaveBeenCalledWith('hello', expect.anything(), undefined)
    expect(chunks).toEqual([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'hi' },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'hi' } },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
  })

  it('continues an open prompt across steps without re-sending text', async () => {
    const { adapter, stub } = makeAdapter({
      promptOpen: true, stepInput: { turn: 1, step: 2, messages: [] },
      events: [{ type: 'text', text: 'after tool' }, { type: 'done', stopReason: 'end_turn' }],
    })
    const chunks = await collect(adapter.stream(options({
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hello' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'calling tool' }] },
        { role: 'tool', content: [{ type: 'text', text: 'tool result' }] },
        { role: 'user', source: { kind: 'repeat-tool-reminder' }, content: [{ type: 'text', text: 'host reminder' }] },
      ] as never,
    })))
    expect(stub.ensurePrompt).not.toHaveBeenCalled()
    expect(chunks).toContainEqual({ type: 'text-delta', index: 0, text: 'after tool' })
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
  })

  it('sends original admitted input, excluding assembled DSH content', async () => {
    const { adapter, stub } = makeAdapter({
      stepInput: { turn: 2, step: 1, messages: [
        { id: 'original', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'original' }] },
      ] as never },
    })
    await collect(adapter.stream(options({
      system: 'Host system prompt',
      messages: [
        { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'modified duplicate' }] },
        { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'host context' }] },
      ] as never,
    })))
    expect(stub.ensurePrompt).toHaveBeenCalledExactlyOnceWith('original', expect.any(AbortSignal), 2)
  })

  it('generates the session title locally without touching the binding', async () => {
    const { adapter, stub } = makeAdapter({ agentMessages: [{ role: 'user', content: [{ type: 'text', text: 'Explain the repo layout' }] }] })
    const chunks = await collect(adapter.stream(options({ purpose: 'session-title' as never })))
    expect(stub.ensurePrompt).not.toHaveBeenCalled()
    expect(chunks[0]).toEqual({ type: 'block-start', index: 0, blockType: 'text' })
    expect(chunks[1]).toEqual({ type: 'text-delta', index: 0, text: 'Explain the repo layout' })
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
  })

  it('rejects unsupported auxiliary purposes', async () => {
    const { adapter } = makeAdapter()
    const chunks = await collect(adapter.stream(options({ purpose: 'compaction' as never })))
    expect(chunks[0]).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: 'ACP_UNSUPPORTED_PURPOSE' } } })
  })

  it('rejects route mismatches and missing sessions', async () => {
    const { adapter } = makeAdapter()
    const mismatch = await collect(adapter.stream(options({ provider: 'deepseek' })))
    expect(mismatch[0]).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: 'ACP_ROUTE_MISMATCH' } } })
    const noSession = await collect(adapter.stream(options({ sessionId: undefined })))
    expect(noSession[0]).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: 'ACP_NO_SESSION' } } })
  })

  it('rejects sessions without a binding', async () => {
    const { adapter } = makeAdapter()
    const chunks = await collect(adapter.stream(options({ sessionId: 'other' as never })))
    expect(chunks[0]).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: 'ACP_NO_BINDING' } } })
  })

  it('lazily attaches when ensureAttached admits an ACP session (preset race or resumed session)', async () => {
    const { adapter, stub, ensureAttached } = makeAdapter({
      lazyAttach: true,
      events: [{ type: 'text', text: 'lazy' }, { type: 'done', stopReason: 'end_turn' }],
    })
    const chunks = await collect(adapter.stream(options({ sessionId: 'sess_lazy' as never })))
    expect(ensureAttached).toHaveBeenCalledWith('sess_lazy', expect.objectContaining({ id: 'codex' }))
    expect(stub.ensurePrompt).toHaveBeenCalledWith('hello', expect.anything(), undefined)
    expect(chunks).toContainEqual({ type: 'text-delta', index: 0, text: 'lazy' })
  })

  it('maps a binding failure to a finish error', async () => {
    const { adapter, stub } = makeAdapter()
    stub.ensurePrompt.mockRejectedValueOnce(new BridgeError('ACP_SESSION_LIMIT', 'too many'))
    const chunks = await collect(adapter.stream(options()))
    expect(chunks[0]).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: 'ACP_SESSION_LIMIT' } } })
  })

  it('ends aborted prompts with finish aborted', async () => {
    const { adapter, stub } = makeAdapter()
    const controller = new AbortController()
    controller.abort()
    stub.ensurePrompt.mockRejectedValueOnce(new Error('aborted'))
    const chunks = await collect(adapter.stream(options({ signal: controller.signal })))
    expect(chunks[0]).toMatchObject({ type: 'finish', reason: { kind: 'aborted' } })
  })
})

describe('pendingUserText', () => {
  it('concatenates only the user messages after the last assistant/tool boundary', () => {
    const text = pendingUserText([
      { role: 'user', content: [{ type: 'text', text: 'old' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
      { role: 'user', content: [{ type: 'text', text: 'first' }] },
      { role: 'user', content: [{ type: 'text', text: 'second' }] },
    ] as never)
    expect(text).toBe('first\n\nsecond')
  })

  it('rejects image-only content', () => {
    expect(() => pendingUserText([
      { role: 'user', content: [{ type: 'image' }] },
    ] as never)).toThrowError(/image\/file attachments/)
  })

  it('rejects an empty prompt', () => {
    expect(() => pendingUserText([{ role: 'assistant', content: [{ type: 'text', text: 'hi' }] }] as never))
      .toThrowError(/no new user text/)
  })
})

describe('deriveLocalTitle', () => {
  it('uses the first user text, collapses whitespace, and truncates', () => {
    const fake = createFakeAgent({ messages: [{ role: 'user', content: [{ type: 'text', text: `first\n\n  line ${'x'.repeat(80)}` }] }] })
    const title = deriveLocalTitle(fake.agent, [])
    expect(title.startsWith('first line ')).toBe(true)
    expect(title.length).toBeLessThanOrEqual(61)
  })

  it('falls back to a generic title', () => {
    expect(deriveLocalTitle(undefined, [])).toBe('ACP session')
  })

  it('falls back to request messages when the agent is unavailable', () => {
    expect(deriveLocalTitle(undefined, [{ role: 'user', content: [{ type: 'text', text: 'from request' }] }])).toBe('from request')
  })
})
