/**
 * Fakes for the DSH-side unit tests: a minimal Agent/Session surface, a memory
 * session store, an event-queue helper, and a binding stub for adapter tests.
 */
import { vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AcpEvent, AcpLogger } from '../../src/acp/types'
import type { AcpSessionBinding } from '../../src/bindings'
import { AcpSessionStore } from '../../src/storage'
import type { ResolvedBackend } from '../../src/config'

export const silentLogger: AcpLogger = { debug: () => {}, warn: () => {}, error: () => {} }

export function recordingLogger(): AcpLogger & { warns: string[]; debugs: string[] } {
  const warns: string[] = []
  const debugs: string[] = []
  return {
    warns,
    debugs,
    debug: (message: string) => { debugs.push(message) },
    warn: (message: string) => { warns.push(message) },
    error: (message: string) => { warns.push(message) },
  }
}

export interface FakeMessage {
  role: 'user' | 'assistant' | 'tool' | 'system' | 'developer'
  content: { type: string; text?: string }[]
}

export interface FakeAgentOptions {
  sessionId?: string
  agentPreset?: string
  origin?: 'subagent'
  cwd?: string
  messages?: FakeMessage[]
  provider?: string
  model?: string
}

export interface FakeAgent {
  agent: Agent
  selected: { provider: string; model: string }[]
  restricted: unknown[]
  sessionId: string
}

/** Build a structurally valid Agent stub for adapter/binding/bridge tests. */
export function createFakeAgent(options: FakeAgentOptions = {}): FakeAgent {
  const sessionId = (options.sessionId ?? 'sess_test') as never
  const selected: { provider: string; model: string }[] = []
  const restricted: unknown[] = []
  const messages = options.messages ?? []
  const session = {
    id: sessionId,
    header: {
      id: sessionId,
      agentPreset: options.agentPreset,
      origin: options.origin,
      cwd: options.cwd ?? '/tmp',
      createdAt: 0,
      isSeeded: false,
      version: 1,
    },
    deriveMessages: () => messages,
    append: vi.fn(),
  }
  let current = options.provider === undefined
    ? undefined
    : { provider: options.provider, model: options.model ?? 'deepseek-chat' }
  const agent = {
    id: sessionId,
    session,
    model: {
      current: () => current,
      select: (selection: { provider: string; model: string }) => {
        current = selection
        selected.push(selection)
      },
    },
    ctx: {
      tools: {
        restrict: (filter: unknown) => {
          restricted.push(filter)
          return () => {}
        },
      },
    },
    status: 'idle',
    whenIdle: () => Promise.resolve(),
    cancel: () => {},
    followup: () => {},
    steer: () => {},
    inject: () => {},
    send: () => {},
    runMaintenance: (task: (signal: AbortSignal) => Promise<unknown>) => task(new AbortController().signal),
  }
  return { agent: agent as unknown as Agent, selected, restricted, sessionId: String(sessionId) }
}

export function backend(overrides: Partial<ResolvedBackend> = {}): ResolvedBackend {
  return {
    id: 'codex',
    label: 'Codex CLI',
    command: 'codex-acp',
    args: [],
    env: {},
    icon: 'codex',
    presetId: 'acp-codex',
    startupTimeoutMs: undefined,
    sessionSetupTimeoutMs: undefined,
    promptTimeoutMs: undefined,
    cancelGraceMs: undefined,
    idleTimeoutMs: 600_000,
    resume: 'auto',
    resumeStrategy: 'resume-or-load-drop-replay' as ResolvedBackend['resumeStrategy'],
    authMethodId: undefined,
    authHint: 'Run `codex login`.',
    ...overrides,
  }
}

/** A memory-only session store (no storage facility). */
export function memoryStore(): AcpSessionStore {
  return new AcpSessionStore(undefined, silentLogger)
}

/** Tool execution context stub for `acp_tool` / binding tests. */
export interface FakeToolExec {
  concludeTurn: ReturnType<typeof vi.fn>
  signal: AbortSignal
  controller: AbortController
  agent: Agent
  callId: string
  context: never
}

export function fakeToolExec(agent: Agent, options: { callId?: string } = {}): FakeToolExec {
  const controller = new AbortController()
  const concludeTurn = vi.fn()
  return {
    concludeTurn,
    controller,
    signal: controller.signal,
    agent,
    callId: options.callId ?? 'call_1',
    context: undefined as never,
  }
}

export interface BindingStub {
  backend: ResolvedBackend
  promptOpen: boolean
  continuesPrompt: (turn?: number) => boolean
  ensurePrompt: ReturnType<typeof vi.fn>
  consume: (signal: AbortSignal) => AsyncGenerator<unknown>
  queue: AcpEvent[]
}

/** A binding double for adapter tests: consumes a scripted event list. */
export function bindingStub(events: AcpEvent[] = [], options: { promptOpen?: boolean } = {}): BindingStub {
  const stub: BindingStub = {
    backend: backend(),
    promptOpen: options.promptOpen ?? false,
    continuesPrompt: () => events.length > 0,
    queue: events,
    ensurePrompt: vi.fn(async () => {}),
    async *consume(_signal: AbortSignal) {
      for (const event of stub.queue) {
        if (event.type === 'done') {
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        if (event.type === 'error') {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: event.code, message: event.message } } }
          return
        }
        if (event.type === 'text') {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: event.text }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: event.text } }
          continue
        }
        if (event.type === 'tool-start') {
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  return stub
}

export function asBinding(stub: BindingStub): AcpSessionBinding {
  return stub as unknown as AcpSessionBinding
}
