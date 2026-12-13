/**
 * `AcpLlmAdapter` — ACP dressed as an `LlmAdapter` under provider `acp`.
 *
 * The standard DSH agent loop keeps owning turns, steps, the session log, tool
 * dispatch, and approvals. The first DSH step sends the admitted user input;
 * later steps drain the same ACP prompt. The selected backend owns its
 * system prompt and context. Model id = backend id (`codex`, `claude-code`, …).
 *
 * Retries are disabled on purpose: an ACP prompt has already executed side
 * effects in the CLI, so replaying it automatically would duplicate work.
 */
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type {
  ContentBlock,
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  ModelModality,
  RequestMessage,
  ResolvedRetryPolicy,
  StreamChunk,
  UserMessage,
} from '@deepseek-ai/dsh-llm'
import type { ImageAttachmentRef, ImageRequestTarget } from '@deepseek-ai/dsh-attachment'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { modelDescription } from './backend-guidance'
import type { BackendReadiness } from './backend-guidance'
import { BridgeError, isBridgeError, toLlmFailure } from './errors'
import type { ResolvedBackend } from './config'
import type { AcpSessionBinding } from './bindings'
import { acpPromptBlocks, MAX_EMBEDDED_BYTES } from './attachments'
import type { AttachmentFace } from './attachments'

/** What the adapter needs from the bridge service. */
export interface AdapterBridge {
  readonly providerName: string
  listBackends(): readonly ResolvedBackend[]
  backendForModel(model: string): ResolvedBackend | undefined
  /** Executable readiness for model-list descriptions, when probed. */
  readinessFor?(backendId: string): BackendReadiness | undefined
  bindingFor(sessionId: SessionId): AcpSessionBinding | undefined
  agentForSession(sessionId: SessionId): Agent | undefined
  attachmentStore?(): AttachmentFace | undefined
  supportsImages?(model: string): boolean | undefined
  stepInput?(sessionId: SessionId, signal: AbortSignal): AcpStepInput | undefined
  /**
   * Attach a live ACP agent on demand (e.g. when a prompt arrives before an
   * async preset attachment settles, or when resuming a historical ACP session).
   * Returns `undefined` when the agent is not live, is a subagent, or is a new
   * session not created with an ACP preset.
   */
  ensureAttached(sessionId: SessionId, backend: ResolvedBackend): Promise<AcpSessionBinding | undefined>
}

export interface AcpStepInput {
  readonly turn: number
  readonly step: number
  readonly messages: readonly UserMessage[]
}

/** Session-title prompt marker declared by `@deepseek-ai/dsh-session-title`. */
const SESSION_TITLE_PURPOSE = 'session-title'

/** One bounded, deterministic local title. */
export function deriveLocalTitle(agent: Agent | undefined, messages: GenerateOptions['messages']): string {
  const candidates: string[] = []
  if (agent !== undefined) {
    for (const message of agent.session.deriveMessages()) {
      if (message.role !== 'user' || (message.source !== undefined && message.source.kind !== 'user')) continue
      const text = textOfContent(message.content)
      if (text !== '') candidates.push(text)
    }
  }
  if (candidates.length === 0) {
    for (const message of messages) {
      if (message.role !== 'user' || (message.source !== undefined && message.source.kind !== 'user')) continue
      const text = textOfContent(message.content)
      if (text !== '') candidates.push(text)
    }
  }
  const first = candidates[0] ?? ''
  const normalized = first.replace(/\s+/gu, ' ').trim()
  if (normalized === '') return 'ACP session'
  return normalized.length > 60 ? `${normalized.slice(0, 60)}…` : normalized
}

/** Concatenate the user text this ACP prompt should receive (deterministic from the DSH log). */
export function pendingUserText(messages: GenerateOptions['messages']): string {
  const pending = pendingUserInputs(messages)
  if (pending.length === 0) {
    throw new BridgeError('ACP_EMPTY_PROMPT', 'ACP prompt has no new user text to send')
  }
  const parts: string[] = []
  let sawUnsupported = false
  for (const message of pending) {
    const text = textOfContent(message.content)
    if (text !== '') parts.push(text)
    for (const block of message.content) {
      if (block.type === 'image' || block.type === 'file') sawUnsupported = true
    }
  }
  if (parts.length === 0) {
    throw new BridgeError(
      'ACP_UNSUPPORTED_CONTENT',
      sawUnsupported
        ? 'ACP sessions do not support image/file attachments in v1; send text instead'
        : 'ACP prompt has no sendable text content',
    )
  }
  return parts.join('\n\n')
}

function textOfContent(content: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of content) {
    if (block.type === 'text') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

/** Provider adapter serving the `acp` route. */
export class AcpLlmAdapter extends LlmAdapter {
  private readonly bridge: AdapterBridge

  constructor(bridge: AdapterBridge) {
    super()
    this.bridge = bridge
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: this.bridge.providerName }
  }

  override providerRetryPolicy(_provider: string): ResolvedRetryPolicy {
    // ACP prompts are side-effecting: never let the retry layer replay one.
    return {
      mode: 'normal',
      maxRetries: 0,
      retryableCodes: ['ACP_ERROR'],
      initialDelayMs: 1,
      maxDelayMs: 1,
      jitterRatio: 0,
    }
  }

  override imageRequestTarget(_provider: string, _model: string, image: ImageAttachmentRef): ImageRequestTarget {
    const targetBytes = Math.max(1, Math.min(image.bytes, MAX_EMBEDDED_BYTES))
    return {
      width: image.width,
      height: image.height,
      maxImageBytes: MAX_EMBEDDED_BYTES,
      imageTargetBytes: targetBytes,
    }
  }

  override async listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    // ACP backends are entered via their dedicated ACP agent presets (`acp-<id>`)
    // when creating a new session, never through DSH's native model picker used
    // by DSH's built-in or third-party presets. Returning an empty list omits
    // the `acp` provider group from DSH's `buildModelCatalog` and prevents
    // `session.selectModel` from switching ordinary sessions onto `acp/*`, while
    // `resolveModel` continues serving preset-bound ACP routes.
    return []
  }

  override async resolveModel(provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    if (provider !== 'acp') {
      throw new BridgeError('ACP_ROUTE_MISMATCH', `AcpLlmAdapter only serves provider "acp", got "${provider}"`)
    }
    const backend = this.bridge.backendForModel(model)
    if (backend === undefined) {
      throw new BridgeError(
        'ACP_UNKNOWN_BACKEND',
        `ACP backend "${model}" is not configured. Known backends: ${this.bridge.listBackends().map(item => item.id).join(', ') || '(none)'}.`,
      )
    }
    const inputModalities = this.modalities(backend.id)
    return {
      provider,
      id: backend.id,
      name: backend.label,
      description: modelDescription(backend, this.bridge.readinessFor?.(backend.id)),
      ...(inputModalities === undefined ? {} : { inputModalities }),
    }
  }

  private modalities(model: string): readonly ModelModality[] | undefined {
    if (this.bridge.attachmentStore?.() === undefined) return ['text']
    const supported = this.bridge.supportsImages?.(model)
    if (supported === undefined) return undefined
    return supported ? ['text', 'image'] : ['text']
  }

  override async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
    if (options.purpose === SESSION_TITLE_PURPOSE) {
      yield* this.localTitle(options)
      return
    }
    if (options.purpose !== undefined) {
      yield finishError(
        new BridgeError(
          'ACP_UNSUPPORTED_PURPOSE',
          `ACP sessions do not support the auxiliary purpose "${String(options.purpose)}"; `
          + 'compaction/auto-review are unavailable for external agent sessions',
        ),
      )
      return
    }
    if (options.provider !== 'acp') {
      yield finishError(new BridgeError('ACP_ROUTE_MISMATCH', `AcpLlmAdapter only serves provider "acp", got "${options.provider}"`))
      return
    }
    const sessionId = options.sessionId
    if (sessionId === undefined) {
      yield finishError(new BridgeError('ACP_NO_SESSION', 'ACP calls require a DSH session id'))
      return
    }
    let binding = this.bridge.bindingFor(sessionId)
    if (binding === undefined || binding.backend.id !== options.model) {
      // Wait for or complete lazy attachment for an ACP-preset session (or a
      // resumed historical ACP session); brand-new non-ACP preset sessions are
      // rejected by `ensureAttached`.
      const backend = this.bridge.backendForModel(options.model)
      if (backend === undefined) {
        yield finishError(new BridgeError(
          'ACP_UNKNOWN_BACKEND',
          `ACP backend "${options.model}" is not configured`,
        ))
        return
      }
      binding = await this.bridge.ensureAttached(sessionId, backend)
    }
    if (binding === undefined) {
      yield finishError(new BridgeError(
        'ACP_NO_BINDING',
        'This session cannot attach to the ACP bridge: create a new session with an ACP Agent preset '
        + '(Codex CLI / Claude Code / Antigravity / OpenCode) instead of switching models on a non-ACP preset.',
      ))
      return
    }

    const signal = options.signal ?? new AbortController().signal
    try {
      signal.throwIfAborted()
      const step = this.bridge.stepInput?.(sessionId, signal)
      if (step === undefined && this.bridge.agentForSession(sessionId)?.status === 'running') {
        throw new BridgeError('ACP_EMPTY_PROMPT', 'ACP could not identify the current turn’s admitted user input')
      }
      const pending = step?.messages ?? pendingUserInputs(options.messages)
      if ((step !== undefined && step.step > 1) || (step === undefined && pending.length === 0 && binding.continuesPrompt())) {
        if (binding.continuesPrompt(step?.turn)) yield* binding.consume(signal)
        else yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const content = pending.flatMap(message => message.content)
      const hasAttachments = content.some(block => block.type === 'image' || block.type === 'file')
      const store = this.bridge.attachmentStore?.()
      if (hasAttachments) {
        if (store === undefined) throw new BridgeError('ACP_UNSUPPORTED_CONTENT', 'The DSH attachment service is unavailable')
        const client = await binding.ensureClient(signal)
        const blocks = await acpPromptBlocks(content, store, client.handshake?.promptCapabilities, signal)
        await binding.ensurePrompt(blocks, signal, step?.turn)
      } else {
        await binding.ensurePrompt(pendingUserText([...pending]), signal, step?.turn)
      }
      yield* binding.consume(signal)
    } catch (error) {
      if (signal.aborted) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'ACP turn aborted' } } }
        return
      }
      if (isBridgeError(error) || error instanceof Error) {
        yield finishError(error)
        return
      }
      yield { type: 'finish', reason: { kind: 'error', failure: toLlmFailure(error) } }
    }
  }

  /** Locally generated session title; never touches the CLI. */
  private async *localTitle(options: GenerateOptions): AsyncGenerator<StreamChunk> {
    const agent = options.sessionId === undefined ? undefined : this.bridge.agentForSession(options.sessionId)
    const title = deriveLocalTitle(agent, options.messages)
    const block: ContentBlock = { type: 'text', text: title }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: title }
    yield { type: 'block-end', index: 0, block }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function pendingUserInputs(messages: GenerateOptions['messages']) {
  const pending: Extract<RequestMessage, { role: 'user' }>[] = []
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role === 'assistant' || message?.role === 'tool') break
    const sourceKind = message?.role === 'user' ? (message.source?.kind as string | undefined) : undefined
    if (message?.role === 'user' && (
      sourceKind === 'user'
      || sourceKind === 'schedule'
      || (message.source === undefined && message.id === undefined)
    )) {
      pending.push(message)
    }
  }
  return pending.reverse()
}

function finishError(error: unknown): StreamChunk {
  return { type: 'finish', reason: { kind: 'error', failure: toLlmFailure(error) } }
}
