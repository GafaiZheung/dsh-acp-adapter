/**
 * `StdioAcpClient` — the ACP v1 client that DSH consumes.
 *
 * One instance owns exactly one agent CLI process and one ACP session (v1
 * "one DSH session = one CLI process"). It implements the `AcpClient` contract
 * from `docs/dsh-acp-wiring.md` §3.3 plus the §3.1 revision: `respondPermission`
 * accepts ACP v1's `{ outcome: 'cancelled' }`, and `cancel()`/`close()` flush
 * every pending permission request as cancelled (ACP v1 MUST).
 *
 * Internals: transport (stdio + teardown ladder) → JSON-RPC peer → normalizer /
 * tool tracker / permission gate → one bounded event queue per prompt. The
 * permission and tool-update planes are pushed through the queue's control
 * channel, so they are never stuck behind a text backlog.
 */
import { AcpEventQueue } from './event-queue'
import { AcpError, createAbortError, isAbortError, isAcpError, mapJsonRpcError, measureSetup, redactSecrets } from './errors'
import type { AcpSetupTrace, RpcErrorPhase } from './errors'
import { InvalidParamsError, JsonRpcPeer, JsonRpcRemoteError, MethodNotSupportedError } from './jsonrpc'
import { MAX_QUESTION_BYTES, questionSchema, validateQuestionAnswer } from './interaction'
import type { AcpQuestion, AcpQuestionDecision, AcpSessionOption } from './interaction'
import { AcpOptionManager } from './option-manager'
import { AcpNormalizer } from './normalizer'
import { PermissionGate } from './permission-gate'
import { boundedRawInput, ToolCallTracker, truncateUtf8 } from './tool-tracker'
import { AcpTransport } from './transport'
import { resolveBackendDialect } from '../backends/registry'
import type { BackendDialect } from '../backends/types'
import type {
  AcpAuthStatus,
  AcpAvailableCommand,
  AcpClient,
  AcpContextUsage,
  AcpEvent,
  AcpInitializeResult,
  AcpLogger,
  AcpPermissionDecision,
  AcpPermissionOption,
  AcpProcessSpawner,
  AcpPromptBlock,
  AcpSessionInfo,
  AcpSessionListItem,
  BackendSpec,
} from './types'
import {
  authStatusResponseSchema,
  initializeResultSchema,
  newSessionResultSchema,
  parseWith,
  promptResultSchema,
  requestPermissionParamsSchema,
  resumeSessionResultSchema,
  sessionListResultSchema,
} from './wire-schema'
import type { JsonRpcId, RequestPermissionParams } from './wire-schema'

export interface AcpTimeoutBudget {
  resolveTimeoutMs: number
  startupTimeoutMs: number
  sessionSetupTimeoutMs: number
  promptTimeoutMs: number
  cancelGraceMs: number
  closeRpcGraceMs: number
  eofExitGraceMs: number
  terminateWaitMs: number
}

/** Default timing budget; every value is overridable per backend. */
export const ACP_TIMEOUT_DEFAULTS: Readonly<AcpTimeoutBudget> = Object.freeze({
  resolveTimeoutMs: 5_000,
  startupTimeoutMs: 20_000,
  sessionSetupTimeoutMs: 20_000,
  promptTimeoutMs: 600_000,
  cancelGraceMs: 3_000,
  closeRpcGraceMs: 1_500,
  eofExitGraceMs: 1_500,
  terminateWaitMs: 6_500,
})

export const ACP_CLIENT_INFO = Object.freeze({
  name: 'dsh-acp-bridge',
  title: 'DeepSeek Harness ACP Bridge',
  version: '0.1.0',
})

export interface CreateAcpClientOptions {
  readonly backend: BackendSpec
  /** Absolute working directory for the agent CLI (required for spawning). */
  readonly cwd: string
  readonly spawner: AcpProcessSpawner
  readonly logger?: AcpLogger
  readonly traceSetup?: AcpSetupTrace
  /** Override the advertised client identity (diagnostics/tests). */
  readonly clientInfo?: { readonly name: string; readonly title?: string; readonly version: string }
  readonly askQuestion?: (question: AcpQuestion, signal: AbortSignal) => Promise<AcpQuestionDecision>
  /** Backend-pushed `session_info_update.title`. */
  readonly onSessionTitle?: (update: { sessionId: string; title: string }) => void
  /** Authentication state from initialize, `auth/status`, or status updates. */
  readonly onAuthStatus?: (status: AcpAuthStatus) => void
  /** Backend-pushed `available_commands_update`. */
  readonly onAvailableCommands?: (commands: readonly AcpAvailableCommand[]) => void
}

interface PromptContext {
  readonly sessionId: string
  readonly seq: number
  readonly queue: AcpEventQueue
  readonly tracker: ToolCallTracker
  readonly interactions: AbortController
  readonly waitingForInput: Map<JsonRpcId, AbortController>
  settled: boolean
  readonly settledPromise: Promise<void>
  readonly markSettled: () => void
  cancelling: boolean
  cancelPromise: Promise<void> | undefined
  abortListener: (() => void) | undefined
  idleTimer: ReturnType<typeof setTimeout> | undefined
  timeoutError: AcpError | undefined
  lastTextChunk: string | undefined
  trailingText: string
}

interface Capabilities {
  readonly resume: boolean
  readonly close: boolean
  readonly load: boolean
  readonly list: boolean
  readonly title: boolean
  readonly additionalDirectories: boolean
}

type ClientState = 'new' | 'starting' | 'ready' | 'closing' | 'closed'

/** One ACP agent process and session. */
export class StdioAcpClient implements AcpClient {
  private readonly backend: BackendSpec
  private readonly cwd: string
  private readonly spawner: AcpProcessSpawner
  private readonly logger: AcpLogger | undefined
  private readonly traceSetup: AcpSetupTrace | undefined
  private readonly label: string
  private readonly clientInfo: { readonly name: string; readonly title?: string; readonly version: string }
  private readonly timeouts: AcpTimeoutBudget
  private readonly permissionGate: PermissionGate
  private readonly normalizer: AcpNormalizer
  private readonly optionManager: AcpOptionManager
  private readonly askQuestion: CreateAcpClientOptions['askQuestion']
  private readonly onSessionTitle: CreateAcpClientOptions['onSessionTitle']
  private readonly onAuthStatus: CreateAcpClientOptions['onAuthStatus']
  private readonly onAvailableCommands: CreateAcpClientOptions['onAvailableCommands']
  private resolvedDialect: BackendDialect
  private reportedContext?: { sessionId: string; usage: AcpContextUsage }
  private state: ClientState = 'new'
  private transport: AcpTransport | undefined
  private peer: JsonRpcPeer | undefined
  private initializeResult: AcpInitializeResult | undefined
  private capabilities: Capabilities = {
    resume: false,
    close: false,
    load: false,
    list: false,
    title: false,
    additionalDirectories: false,
  }
  private authStatusValue: AcpAuthStatus | undefined
  private titleSeen = false
  private titleSyncStarted = false
  private titleSyncTimer: ReturnType<typeof setTimeout> | undefined
  /** Whether the agent advertises `session/resume` directly (load is a separate fallback). */
  private directResume = false
  private sessionId: string | undefined
  private activePrompt: PromptContext | undefined
  private promptSeq = 0
  private startPromise: Promise<void> | undefined
  private closePromise: Promise<void> | undefined

  constructor(options: CreateAcpClientOptions) {
    this.backend = options.backend
    this.cwd = options.cwd
    this.spawner = options.spawner
    this.logger = options.logger
    this.traceSetup = options.traceSetup
    this.label = options.backend.label
    this.clientInfo = options.clientInfo ?? ACP_CLIENT_INFO
    this.askQuestion = options.askQuestion
    this.onSessionTitle = options.onSessionTitle
    this.onAuthStatus = options.onAuthStatus
    this.onAvailableCommands = options.onAvailableCommands
    this.resolvedDialect = resolveBackendDialect({
      backendId: options.backend.id,
      explicitDialect: options.backend.dialect,
    })
    this.timeouts = {
      resolveTimeoutMs: options.backend.resolveTimeoutMs ?? ACP_TIMEOUT_DEFAULTS.resolveTimeoutMs,
      startupTimeoutMs: options.backend.startupTimeoutMs ?? ACP_TIMEOUT_DEFAULTS.startupTimeoutMs,
      sessionSetupTimeoutMs: options.backend.sessionSetupTimeoutMs ?? ACP_TIMEOUT_DEFAULTS.sessionSetupTimeoutMs,
      promptTimeoutMs: options.backend.promptTimeoutMs ?? ACP_TIMEOUT_DEFAULTS.promptTimeoutMs,
      cancelGraceMs: options.backend.cancelGraceMs ?? ACP_TIMEOUT_DEFAULTS.cancelGraceMs,
      closeRpcGraceMs: options.backend.closeRpcGraceMs ?? ACP_TIMEOUT_DEFAULTS.closeRpcGraceMs,
      eofExitGraceMs: options.backend.eofExitGraceMs ?? ACP_TIMEOUT_DEFAULTS.eofExitGraceMs,
      terminateWaitMs: options.backend.terminateWaitMs ?? ACP_TIMEOUT_DEFAULTS.terminateWaitMs,
    }
    this.optionManager = new AcpOptionManager({
      label: this.label,
      cwd: this.cwd,
      sessionSetupTimeoutMs: this.timeouts.sessionSetupTimeoutMs,
      traceSetup: this.traceSetup,
      logger: this.logger,
      mapRpcError: (error, phase) => this.mapRpcError(error, phase),
      onModelChanged: () => { this.reportedContext = undefined },
      getDialect: () => this.resolvedDialect,
    })
    this.permissionGate = new PermissionGate(this.logger)
    this.normalizer = new AcpNormalizer({
      logger: this.logger,
      label: this.label,
      emit: event => this.publish(event),
      tracker: this.makeDetachedTracker(),
      onConfigOptions: configOptions => this.optionManager.updateSessionConfig({ configOptions }),
      onContextUsage: (sessionId, usage) => {
        if (this.sessionId === undefined || this.sessionId === sessionId) this.reportedContext = { sessionId, usage }
      },
      onMode: mode => this.optionManager.setModeFromUpdate(mode),
      onSessionInfo: (sessionId, title) => {
        this.titleSeen = true
        this.onSessionTitle?.({ sessionId, title })
      },
      onAvailableCommands: commands => {
        this.onAvailableCommands?.(commands)
      },
    })
  }

  /** Whether a prompt is currently open (diagnostics/binding guard). */
  get promptOpen(): boolean {
    return this.activePrompt !== undefined && !this.activePrompt.settled
  }

  /** The active ACP session id, when one was created or resumed. */
  get acpSessionId(): string | undefined {
    return this.sessionId
  }

  /** The initialize result after a successful handshake. */
  get handshake(): AcpInitializeResult | undefined {
    return this.initializeResult
  }

  /** Last observed authentication status, when the agent reports it. */
  get authStatus(): AcpAuthStatus | undefined {
    return this.authStatusValue
  }

  /** Capability facts derived from `initialize`. */
  get sessionCapabilities(): Capabilities {
    return this.capabilities
  }

  get connected(): boolean {
    return this.state === 'ready'
  }

  /** Spawned CLI process id, when the spawner exposes one (diagnostics/tests). */
  get processId(): number | undefined {
    return this.transport?.processId
  }

  /** Resolved vendor dialect for this connection. */
  get dialect(): BackendDialect {
    return this.resolvedDialect
  }

  /** Latest backend-advertised slash commands (`available_commands_update`). */
  get availableCommands(): readonly AcpAvailableCommand[] {
    return this.normalizer.lastAvailableCommands
  }

  /** Latest ACP plan entries pushed via `session/update`. */
  get lastPlan(): readonly unknown[] | undefined {
    return this.normalizer.lastPlanEntries
  }

  // ---------------------------------------------------------------- lifecycle

  async initialize(signal: AbortSignal): Promise<AcpInitializeResult> {
    await this.ensureStarted(signal)
    // `ensureStarted` always populates the handshake before resolving.
    const result = this.initializeResult
    if (result === undefined) throw new AcpError('ACP_PROTOCOL_ERROR', `${this.label}: initialize produced no handshake`)
    return result
  }

  async newSession(input: {
    cwd: string
    additionalDirectories?: readonly string[]
    mcpServers?: readonly unknown[]
    signal: AbortSignal
  }): Promise<AcpSessionInfo> {
    await this.ensureStarted(input.signal)
    const peer = this.requirePeer()
    const extraDirs = this.capabilities.additionalDirectories
      && input.additionalDirectories !== undefined
      && input.additionalDirectories.length > 0
      ? { additionalDirectories: [...input.additionalDirectories] }
      : {}
    let result: unknown
    try {
      result = await measureSetup('session/new', () => peer.request('session/new', {
        cwd: input.cwd,
        ...extraDirs,
        mcpServers: input.mcpServers ?? [],
      }, {
        timeoutMs: this.timeouts.sessionSetupTimeoutMs,
        signal: input.signal,
        timeoutCode: 'ACP_TIMEOUT',
        label: 'session/new',
      }), this.traceSetup)
    } catch (error) {
      throw this.mapRpcError(error, 'new')
    }
    const parsed = parseWith(newSessionResultSchema, result, `${this.label} session/new`)
    this.sessionId = parsed.sessionId
    this.optionManager.updateSessionConfig(parsed)
    this.logger?.debug(`${this.label}: created ACP session ${parsed.sessionId}`)
    return {
      acpSessionId: parsed.sessionId,
      ...parsed.configOptions === undefined ? {} : { configOptions: parsed.configOptions },
    }
  }

  async resumeSession(input: {
    sessionId: string
    cwd: string
    additionalDirectories?: readonly string[]
    signal: AbortSignal
  }): Promise<AcpSessionInfo> {
    await this.ensureStarted(input.signal)
    if (this.backend.resume === 'never') {
      throw new AcpError('ACP_RESUME_UNAVAILABLE', `${this.label}: resume is disabled by configuration`, { recoverable: true })
    }
    const peer = this.requirePeer()
    const extraDirs = this.capabilities.additionalDirectories
      && input.additionalDirectories !== undefined
      && input.additionalDirectories.length > 0
      ? { additionalDirectories: [...input.additionalDirectories] }
      : {}
    if (this.directResume) {
      try {
        const result = await measureSetup('session/resume', () => peer.request('session/resume', {
          sessionId: input.sessionId,
          cwd: input.cwd,
          ...extraDirs,
          mcpServers: [],
        }, {
          timeoutMs: this.timeouts.sessionSetupTimeoutMs,
          signal: input.signal,
          timeoutCode: 'ACP_TIMEOUT',
          label: 'session/resume',
        }), this.traceSetup)
        const parsed = parseWith(resumeSessionResultSchema, result, `${this.label} session/resume`)
        this.sessionId = input.sessionId
        this.logger?.debug(`${this.label}: resumed ACP session ${input.sessionId}`)
        this.optionManager.updateSessionConfig(parsed)
        return {
          acpSessionId: input.sessionId,
          ...parsed.configOptions === undefined ? {} : { configOptions: parsed.configOptions },
        }
      } catch (error) {
        throw this.mapRpcError(error, 'resume')
      }
    }
    if (this.capabilities.load) {
      this.normalizer.setReplaySuppression(true)
      try {
        const result = await measureSetup('session/load', () => peer.request('session/load', {
          sessionId: input.sessionId,
          cwd: input.cwd,
          ...extraDirs,
          mcpServers: [],
        }, {
          timeoutMs: this.timeouts.sessionSetupTimeoutMs,
          signal: input.signal,
          timeoutCode: 'ACP_TIMEOUT',
          label: 'session/load',
        }), this.traceSetup)
        const parsed = parseWith(resumeSessionResultSchema, result, `${this.label} session/load`)
        this.sessionId = input.sessionId
        this.logger?.debug(`${this.label}: loaded ACP session ${input.sessionId} (replay suppressed)`)
        this.optionManager.updateSessionConfig(parsed)
        return {
          acpSessionId: input.sessionId,
          ...parsed.configOptions === undefined ? {} : { configOptions: parsed.configOptions },
        }
      } catch (error) {
        throw this.mapRpcError(error, 'load')
      } finally {
        this.normalizer.setReplaySuppression(false)
      }
    }
    throw new AcpError(
      'ACP_RESUME_UNAVAILABLE',
      `${this.label}: this CLI advertises neither session/resume nor session/load; a new CLI context will be created`,
      { recoverable: true },
    )
  }

  /** Set a title on the backend; only advertised via `sessionCapabilities.title`. */
  async setSessionTitle(input: {
    sessionId: string
    title: string
    signal: AbortSignal
  }): Promise<void> {
    await this.ensureStarted(input.signal)
    if (!this.capabilities.title) return
    const peer = this.requirePeer()
    try {
      await measureSetup('session/title', () => peer.request('session/set_title', {
        sessionId: input.sessionId,
        title: input.title,
      }, {
        timeoutMs: this.timeouts.sessionSetupTimeoutMs,
        signal: input.signal,
        timeoutCode: 'ACP_TIMEOUT',
        label: 'session/set_title',
      }), this.traceSetup)
    } catch (error) {
      if (error instanceof JsonRpcRemoteError && (error.code === -32601 || error.code === -32602)) {
        this.logger?.debug(`${this.label}: session/set_title is not supported by this agent`)
        return
      }
      throw this.mapRpcError(error, 'options')
    }
  }

  /** List backend sessions; only advertised via `sessionCapabilities.list`. */
  async listSessions(input: {
    cwd?: string
    signal: AbortSignal
  }): Promise<readonly AcpSessionListItem[]> {
    await this.ensureStarted(input.signal)
    if (!this.capabilities.list) return []
    const result = await this.requirePeer().request('session/list', {
      ...input.cwd === undefined ? {} : { cwd: input.cwd },
    }, {
      timeoutMs: this.timeouts.sessionSetupTimeoutMs,
      signal: input.signal,
      timeoutCode: 'ACP_TIMEOUT',
      label: 'session/list',
    })
    const parsed = parseWith(sessionListResultSchema, result, `${this.label} session/list`)
    return parsed.sessions.map(session => ({
      sessionId: session.sessionId,
      ...session.cwd === undefined ? {} : { cwd: session.cwd },
      ...typeof session.title !== 'string' || session.title.trim() === '' ? {} : { title: session.title.trim() },
      ...typeof session.updatedAt !== 'string' ? {} : { updatedAt: session.updatedAt },
    }))
  }

  // ------------------------------------------------------------------- prompt

  async *prompt(input: {
    sessionId: string
    text: string | readonly AcpPromptBlock[]
    signal: AbortSignal
  }): AsyncGenerator<AcpEvent> {
    await this.ensureStarted(input.signal)
    if (input.signal.aborted) throw createAbortError(`${this.label}: prompt aborted`)
    if (this.activePrompt !== undefined) {
      throw new AcpError('ACP_PROMPT_BUSY', `${this.label}: the previous prompt has not settled yet`)
    }
    const peer = this.requirePeer()
    const sessionId = input.sessionId === '' ? this.sessionId : input.sessionId
    if (sessionId === undefined || sessionId === '') {
      throw new AcpError('ACP_PROTOCOL_ERROR', `${this.label}: prompt called without a session id`)
    }

    const ctx = this.createPromptContext(sessionId, input.signal)
    this.activePrompt = ctx
    this.normalizer.setTracker(ctx.tracker)
    this.refreshPromptTimeout(ctx)

    const requestPromise = peer.request('session/prompt', {
      sessionId,
      prompt: typeof input.text === 'string' ? [{ type: 'text', text: input.text }] : input.text,
    })
    requestPromise.then(
      result => this.settlePrompt(ctx, result),
      error => this.failPrompt(ctx, error),
    )

    try {
      while (true) {
        let event: AcpEvent
        try {
          event = await ctx.queue.next(input.signal)
        } catch (error) {
          if (isAbortError(error)) {
            await this.cancelPrompt(ctx)
            throw createAbortError(`${this.label}: prompt aborted`)
          }
          if (isAcpError(error) && error.code === 'ACP_OUTPUT_OVERFLOW') {
            await this.cancelPrompt(ctx)
            throw error
          }
          throw error
        }
        yield event
        if (event.type === 'done' || event.type === 'error') return
      }
    } finally {
      if (ctx.abortListener !== undefined) input.signal.removeEventListener('abort', ctx.abortListener)
      clearTimeout(ctx.idleTimer)
      try {
        if (!ctx.settled) await this.cancelPrompt(ctx)
        // A CLI may acknowledge cancellation yet still wedge on the next prompt.
        if (ctx.timeoutError !== undefined) await this.close()
      } finally {
        ctx.queue.close()
        if (this.activePrompt === ctx) this.activePrompt = undefined
      }
    }
  }

  /** Cancel the active prompt; repeatable and safe after settlement. */
  async cancel(sessionId: string): Promise<void> {
    const ctx = this.activePrompt
    if (ctx === undefined) {
      // Best-effort: tell a possibly-detached CLI to stop, never throw.
      try {
        this.peer?.notify('session/cancel', { sessionId })
      } catch {
        /* peer gone */
      }
      return
    }
    await this.cancelPrompt(ctx)
  }

  respondPermission(requestId: string, decision: string | AcpPermissionDecision): void {
    const normalized: AcpPermissionDecision = typeof decision === 'string'
      ? { kind: 'selected', optionId: decision }
      : decision
    this.permissionGate.respond(requestId, normalized)
  }

  stderrTail(): string {
    return this.transport?.stderrTail() ?? ''
  }

  /** Idempotent connection shutdown with the stdin-EOF-first teardown ladder. */
  close(): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise
    this.closePromise = this.runClose()
    return this.closePromise
  }

  // ------------------------------------------------------------------ internals

  private async ensureStarted(signal: AbortSignal): Promise<void> {
    if (this.state === 'closed' || this.state === 'closing') {
      throw new AcpError('ACP_CLOSED', `${this.label}: connection is closed`)
    }
    if (this.startPromise !== undefined) {
      await this.startPromise
      return
    }
    this.state = 'starting'
    this.startPromise = this.startConnection(signal)
    try {
      await this.startPromise
    } catch (error) {
      this.startPromise = undefined
      this.state = 'closed'
      await this.closeTransportQuietly()
      throw error
    }
    this.state = 'ready'
  }

  private async startConnection(signal: AbortSignal): Promise<void> {
    const transport = new AcpTransport({
      spawner: this.spawner,
      spec: {
        label: this.label,
        command: this.backend.command,
        args: this.backend.args,
        cwd: this.cwd,
        ...this.backend.env === undefined ? {} : { env: this.backend.env },
        ...this.backend.installHint === undefined ? {} : { installHint: this.backend.installHint },
        ...this.backend.docsUrl === undefined ? {} : { docsUrl: this.backend.docsUrl },
      },
      timeouts: {
        resolveTimeoutMs: this.timeouts.resolveTimeoutMs,
        eofExitGraceMs: this.timeouts.eofExitGraceMs,
        terminateWaitMs: this.timeouts.terminateWaitMs,
      },
      ...this.logger === undefined ? {} : { logger: this.logger },
      onMessage: value => this.peer?.handleMessage(value),
      traceSetup: this.traceSetup,
      onFramingError: error => {
        this.peer?.fail(error)
        void this.close()
      },
      onExit: outcome => this.handleExit(outcome),
    })
    this.transport = transport

    const peer = new JsonRpcPeer({
      label: this.label,
      ...this.logger === undefined ? {} : { logger: this.logger },
      send: message => transport.send(message),
      onRequest: (method, params, id) => this.handleReverseRequest(method, params, id),
      onNotification: (method, params) => this.handleNotification(method, params),
      onFailure: error => this.logger?.debug(`${this.label}: peer failed: ${error.message}`),
    })
    this.peer = peer

    await transport.start(signal)

    let result: unknown
    try {
      result = await measureSetup('initialize', () => peer.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          auth: { terminal: false },
          ...(this.askQuestion === undefined ? {} : { elicitation: { form: {} } }),
        },
        clientInfo: this.clientInfo,
      }, {
        timeoutMs: this.timeouts.startupTimeoutMs,
        signal,
        timeoutCode: 'ACP_START_TIMEOUT',
        label: 'initialize',
      }), this.traceSetup)
    } catch (error) {
      if (isAcpError(error) && error.code === 'ACP_TIMEOUT') {
        throw new AcpError('ACP_START_TIMEOUT', `${this.label}: initialize handshake timed out after ${String(this.timeouts.startupTimeoutMs)}ms`, { cause: error, phase: 'initialize' })
      }
      throw this.mapRpcError(error, 'initialize')
    }

    const parsed = parseWith(initializeResultSchema, result, `${this.label} initialize`)
    if (parsed.protocolVersion !== 1) {
      throw new AcpError(
        'ACP_INCOMPATIBLE_PROTOCOL',
        `${this.label}: agent speaks ACP protocol version ${String(parsed.protocolVersion)}; this bridge supports only version 1`,
      )
    }
    transport.markProtocolReady()

    const agentCapabilities = parsed.agentCapabilities ?? {}
    const sessionCapabilities = agentCapabilities.sessionCapabilities ?? {}
    const resumeCapability = supportsCapability(sessionCapabilities.resume)
    const closeCapability = supportsCapability(sessionCapabilities.close)
    const loadCapability = agentCapabilities.loadSession === true
    const strategy = this.backend.resumeStrategy ?? 'resume-or-load-drop-replay'
    const additionalDirectoriesCapability = supportsCapability(sessionCapabilities.additionalDirectories)
    this.directResume = resumeCapability
    this.capabilities = {
      resume: strategy === 'resume-only' ? resumeCapability : resumeCapability || loadCapability,
      close: closeCapability,
      load: strategy === 'resume-only' ? false : loadCapability,
      list: supportsCapability(sessionCapabilities.list),
      title: supportsCapability(sessionCapabilities.title),
      additionalDirectories: additionalDirectoriesCapability,
    }
    const authStatusCapability = agentCapabilities.auth?.status !== undefined
    this.initializeResult = {
      protocolVersion: String(parsed.protocolVersion),
      capabilities: {
        resume: this.capabilities.resume,
        permissions: true,
        list: this.capabilities.list,
        title: this.capabilities.title,
        authStatus: authStatusCapability,
        additionalDirectories: this.capabilities.additionalDirectories,
      },
      ...(agentCapabilities.promptCapabilities === undefined ? {} : { promptCapabilities: {
        image: agentCapabilities.promptCapabilities['image'] === true,
        embeddedContext: agentCapabilities.promptCapabilities['embeddedContext'] === true,
      } }),
      ...parsed.authMethods === undefined ? {} : { authMethods: parsed.authMethods.map(method => ({
        id: method.id,
        name: method.name ?? method.id,
        ...method.description === undefined ? {} : { description: method.description },
        ...method.type === undefined ? {} : { type: method.type },
        ...method.args === undefined ? {} : { args: method.args },
        ...method.env === undefined ? {} : { env: method.env },
      })) },
      ...parsed.agentInfo === undefined ? {} : { agentInfo: {
        name: parsed.agentInfo.name,
        version: parsed.agentInfo.version ?? 'unknown',
        ...parsed.agentInfo.title === undefined ? {} : { title: parsed.agentInfo.title },
      } },
    }
    this.resolvedDialect = resolveBackendDialect({
      backendId: this.backend.id,
      explicitDialect: this.backend.dialect,
      ...(this.initializeResult.agentInfo === undefined ? {} : { agentInfo: this.initializeResult.agentInfo }),
    })

    if (this.backend.authMethodId !== undefined) {
      const methodId = this.backend.authMethodId
      const available = this.initializeResult.authMethods?.some(method => method.id === methodId) ?? false
      if (!available) {
        this.logger?.warn(`${this.label}: configured auth method "${methodId}" is not advertised by the agent`)
      } else {
        try {
          await measureSetup('authenticate', () => peer.request('authenticate', { methodId }, {
            timeoutMs: this.timeouts.sessionSetupTimeoutMs,
            signal,
            label: 'authenticate',
          }), this.traceSetup)
        } catch (error) {
          throw this.mapRpcError(error, 'authenticate')
        }
      }
    }

    if (authStatusCapability) {
      try {
        const status = parseWith(authStatusResponseSchema, await measureSetup('initialize',
          () => peer.request('auth/status', {}, {
            timeoutMs: this.timeouts.sessionSetupTimeoutMs,
            signal,
            label: 'auth/status',
          }), this.traceSetup), `${this.label} auth/status`)
        this.acceptAuthStatus(status, 'initialize')
      } catch (error) {
        // Authentication state is advisory; a failed query never blocks the session.
        this.logger?.debug(`${this.label}: auth/status query failed: ${errorMessage(error)}`)
      }
    }
  }

  private acceptAuthStatus(value: unknown, source: 'initialize' | 'update'): void {
    const parsed = authStatusResponseSchema.safeParse(
      typeof value === 'object' && value !== null && 'authStatus' in value
        ? (value as { authStatus: unknown }).authStatus
        : value,
    )
    if (!parsed.success) return
    const status: AcpAuthStatus = {
      state: parsed.data.state,
      ...parsed.data.accounts === undefined ? {} : {
        accounts: parsed.data.accounts.map(account => ({
          label: account.label,
          ...account.description == null ? {} : { description: account.description },
          ...account.active == null ? {} : { active: account.active },
        })),
      },
    }
    this.authStatusValue = status
    if (this.initializeResult !== undefined) this.initializeResult.authStatus = status
    this.logger?.debug(`${this.label}: auth status (${source}): ${status.state}`)
    this.onAuthStatus?.(status)
  }

  private createPromptContext(sessionId: string, signal: AbortSignal): PromptContext {
    let markSettled: () => void = () => {}
    const settledPromise = new Promise<void>((resolve) => {
      markSettled = resolve
    })
    const queue = new AcpEventQueue({
      label: this.label,
      onHighWatermark: () => this.transport?.pauseStdout(),
      onLowWatermark: () => this.transport?.resumeStdout(),
    })
    const ctx: PromptContext = {
      sessionId,
      seq: ++this.promptSeq,
      queue,
      tracker: new ToolCallTracker({
        promptSeq: this.promptSeq,
        dialect: this.resolvedDialect,
        ...this.logger === undefined ? {} : { logger: this.logger },
        emit: event => this.publish(event),
      }),
      settled: false,
      settledPromise,
      markSettled,
      cancelling: false,
      interactions: new AbortController(),
      cancelPromise: undefined,
      abortListener: undefined,
      idleTimer: undefined,
      waitingForInput: new Map(),
      timeoutError: undefined,
      lastTextChunk: undefined,
      trailingText: '',
    }
    ctx.abortListener = () => this.beginPromptCancellation(ctx)
    signal.addEventListener('abort', ctx.abortListener, { once: true })
    return ctx
  }

  private refreshPromptTimeout(ctx: PromptContext): void {
    const ms = this.timeouts.promptTimeoutMs
    if (ctx.settled || ctx.cancelling || ctx.waitingForInput.size > 0 || ms === 0) {
      clearTimeout(ctx.idleTimer)
      ctx.idleTimer = undefined
      return
    }
    if (ctx.idleTimer !== undefined) {
      ctx.idleTimer.refresh()
      return
    }
    ctx.idleTimer = setTimeout(() => {
      ctx.timeoutError = new AcpError('ACP_TIMEOUT',
        `${this.label}: session/prompt received no updates for ${String(ms)}ms; the ACP turn was cancelled`,
        { recoverable: true })
      this.logger?.warn(ctx.timeoutError.message)
      void this.cancelPrompt(ctx).catch(error => this.logger?.warn(`${this.label}: timeout cleanup failed: ${errorMessage(error)}`))
    }, ms)
    ctx.idleTimer.unref?.()
  }

  private async waitForInput<T>(ctx: PromptContext, id: JsonRpcId, answer: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const request = new AbortController()
    ctx.waitingForInput.get(id)?.abort()
    ctx.waitingForInput.set(id, request)
    this.refreshPromptTimeout(ctx)
    try {
      return await answer(AbortSignal.any([ctx.interactions.signal, request.signal]))
    } finally {
      if (ctx.waitingForInput.get(id) === request) ctx.waitingForInput.delete(id)
      this.refreshPromptTimeout(ctx)
    }
  }

  private publish(event: AcpEvent): void {
    const ctx = this.activePrompt
    if (ctx === undefined || ctx.settled) {
      // Late notifications after settlement are dropped (spec §7.4).
      this.logger?.debug(`${this.label}: dropping ${event.type} event after prompt settlement`)
      return
    }
    if (event.type === 'text') {
      ctx.lastTextChunk = event.text
      ctx.trailingText = (ctx.trailingText + event.text).slice(-2048)
    }
    try {
      ctx.queue.push(event)
    } catch (error) {
      // Overflow already failed the queue; surface via the prompt iterator.
      this.logger?.warn(`${this.label}: event queue rejected ${event.type}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private settlePrompt(ctx: PromptContext, result: unknown): void {
    if (ctx.settled) return
    if (ctx.timeoutError !== undefined) {
      this.failPrompt(ctx, ctx.timeoutError)
      return
    }
    const tracker = ctx.tracker
    try {
      const parsed = parseWith(promptResultSchema, result, `${this.label} session/prompt`)
      const cancelled = parsed.stopReason === 'cancelled'
      if (!cancelled && this.resolvedDialect.detectTurnError !== undefined) {
        const trailingLine = ctx.trailingText.trimEnd().split('\n').pop()?.trim() ?? ''
        const detected = (ctx.lastTextChunk !== undefined ? this.resolvedDialect.detectTurnError(ctx.lastTextChunk) : undefined)
          ?? (trailingLine !== '' ? this.resolvedDialect.detectTurnError(trailingLine) : undefined)
        if (detected !== undefined) {
          tracker.settleAll('failed', detected.message)
          ctx.queue.push({
            type: 'error',
            code: detected.code,
            message: detected.message,
            ...(detected.hint === undefined ? {} : { hint: detected.hint }),
            ...(detected.retryable === undefined ? {} : { retryable: detected.retryable }),
          })
          return
        }
      }
      // Settle mirrored tools BEFORE the prompt is marked settled so the final
      // tool updates are still accepted by the queue.
      tracker.settleAll(cancelled ? 'cancelled' : 'completed')
      if (parsed.usage !== undefined) {
        const inputTokens = numberOr(parsed.usage.inputTokens, 0)
        const outputTokens = numberOr(parsed.usage.outputTokens, 0)
        ctx.queue.push({
          type: 'usage',
          inputTokens,
          outputTokens,
          ...parsed.usage.totalTokens === undefined ? {} : { totalTokens: parsed.usage.totalTokens },
        })
      }
      ctx.queue.push({ type: 'done', stopReason: parsed.stopReason })
      this.scheduleTitleFromList()
    } catch (error) {
      const acpError = isAcpError(error) ? error : new AcpError('ACP_PROTOCOL_ERROR', `${this.label}: malformed prompt response: ${errorMessage(error)}`)
      tracker.settleAll('failed', acpError.message)
      ctx.queue.push({ type: 'error', code: acpError.code, message: acpError.message })
    } finally {
      this.finishPrompt(ctx)
    }
  }

  /**
   * Best-effort title recovery for agents that expose titles in `session/list`
   * but never push `session_info_update.title` (observed with OpenCode 2.4.2).
   * Runs once per connection after the first prompt, with one delayed retry so
   * asynchronous title generation has a chance to land.
   */
  private scheduleTitleFromList(): void {
    if (this.titleSyncStarted || this.titleSeen || !this.capabilities.list || this.sessionId === undefined) return
    this.titleSyncStarted = true
    queueMicrotask(() => { void this.syncTitleFromList(0) })
  }

  private async syncTitleFromList(attempt: number): Promise<void> {
    if (this.state === 'closed' || this.state === 'closing' || this.titleSeen || this.sessionId === undefined) return
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(new Error('session/list timed out')), 5_000)
      timer.unref?.()
      try {
        const sessions = await this.listSessions({ cwd: this.cwd, signal: controller.signal })
        const match = sessions.find(session => session.sessionId === this.sessionId)
        if (match?.title !== undefined && match.title !== '') {
          this.titleSeen = true
          this.onSessionTitle?.({ sessionId: this.sessionId, title: match.title })
          return
        }
      } finally {
        clearTimeout(timer)
      }
    } catch (error) {
      this.logger?.debug(`${this.label}: session/list title lookup failed: ${errorMessage(error)}`)
    }
    if (attempt >= 1 || this.titleSeen) return
    this.titleSyncTimer = setTimeout(() => {
      this.titleSyncTimer = undefined
      void this.syncTitleFromList(attempt + 1)
    }, 2_000)
    this.titleSyncTimer.unref?.()
  }

  private failPrompt(ctx: PromptContext, error: unknown): void {
    if (ctx.settled) return
    const acpError = ctx.timeoutError ?? this.mapRpcError(error, 'prompt')
    try {
      ctx.tracker.settleAll(isAbortError(error) ? 'cancelled' : 'failed', acpError.message)
      ctx.queue.push({ type: 'error', code: acpError.code, message: acpError.message })
    } finally {
      this.finishPrompt(ctx)
    }
  }

  private finishPrompt(ctx: PromptContext): void {
    ctx.settled = true
    this.refreshPromptTimeout(ctx)
    ctx.interactions.abort()
    this.permissionGate.cancelAll(ctx.sessionId)
    ctx.queue.close()
    ctx.markSettled()
  }

  private beginPromptCancellation(ctx: PromptContext): void {
    if (ctx.cancelling || ctx.settled) return
    ctx.cancelling = true
    this.refreshPromptTimeout(ctx)
    this.permissionGate.cancelAll(ctx.sessionId)
    ctx.interactions.abort()
    try {
      this.peer?.notify('session/cancel', { sessionId: ctx.sessionId })
    } catch {
      /* peer already gone */
    }
  }

  private async cancelPrompt(ctx: PromptContext): Promise<void> {
    if (ctx.settled) return
    if (ctx.cancelPromise !== undefined) {
      await ctx.cancelPromise
      return
    }
    ctx.cancelPromise = (async () => {
      this.beginPromptCancellation(ctx)
      const settled = await raceTimeout(ctx.settledPromise, this.timeouts.cancelGraceMs)
      if (!settled && !ctx.settled) {
        this.logger?.warn(`${this.label}: session/cancel did not settle within ${String(this.timeouts.cancelGraceMs)}ms; recycling the CLI process`)
        await this.close()
      }
    })()
    await ctx.cancelPromise
  }

  private async runClose(): Promise<void> {
    if (this.state === 'closed') return
    this.state = 'closing'
    if (this.titleSyncTimer !== undefined) {
      clearTimeout(this.titleSyncTimer)
      this.titleSyncTimer = undefined
    }
    this.permissionGate.cancelAll()
    const ctx = this.activePrompt
    if (ctx !== undefined) this.beginPromptCancellation(ctx)
    const peer = this.peer
    if (peer !== undefined && !peer.closed && this.capabilities.close && this.sessionId !== undefined && this.transport?.isClosed !== true) {
      try {
        await peer.request('session/close', { sessionId: this.sessionId }, {
          timeoutMs: this.timeouts.closeRpcGraceMs,
          timeoutCode: 'ACP_TIMEOUT',
          label: 'session/close',
        })
      } catch (error) {
        this.logger?.debug(`${this.label}: best-effort session/close failed: ${errorMessage(error)}`)
      }
    }
    peer?.fail(new AcpError('ACP_CLOSED', `${this.label}: connection closed`))
    await this.transport?.shutdown()
    this.state = 'closed'
    if (ctx !== undefined && !ctx.settled) this.finishPrompt(ctx)
    this.logger?.debug(`${this.label}: ACP connection closed`)
  }

  private async closeTransportQuietly(): Promise<void> {
    try {
      this.peer?.fail(new AcpError('ACP_CLOSED', `${this.label}: connection closed`))
      await this.transport?.shutdown()
    } catch (error) {
      this.logger?.debug(`${this.label}: teardown after failure: ${errorMessage(error)}`)
    }
  }

  private handleExit(outcome: { readonly exitCode: number | null; readonly signal: string | null; readonly unexpected: boolean }): void {
    if (this.state === 'closing' || this.state === 'closed') return
    if (!outcome.unexpected) return
    const error = new AcpError(
      'ACP_PROCESS_EXITED',
      `${this.label}: agent process exited unexpectedly (code=${String(outcome.exitCode)}, signal=${String(outcome.signal)})${this.stderrTail() === '' ? '' : `; stderr: ${this.stderrTail()}`}`,
    )
    this.logger?.warn(error.message)
    this.permissionGate.cancelAll()
    this.activePrompt?.interactions.abort()
    this.activePrompt?.tracker.settleAll('failed', error.message)
    this.peer?.fail(error)
    this.state = 'closed'
  }

  private handleNotification(method: string, params: unknown): void {
    switch (method) {
      case 'session/update': {
        const sessionId = this.normalizer.handleUpdate(params)
        const ctx = this.activePrompt
        if (ctx?.sessionId === sessionId) this.refreshPromptTimeout(ctx)
        return
      }
      case 'auth/status_update':
      case '_auth/status_update':
        this.acceptAuthStatus(params, 'update')
        return
      case '$/cancel_request': {
        if (typeof params !== 'object' || params === null || !('requestId' in params)) return
        const { requestId } = params
        if (typeof requestId === 'string' || typeof requestId === 'number') {
          this.activePrompt?.waitingForInput.get(requestId)?.abort()
        }
        return
      }
      default:
        this.logger?.debug(`${this.label}: ignoring unknown notification ${method}`)
        return
    }
  }

  private async handleReverseRequest(method: string, params: unknown, id: JsonRpcId): Promise<unknown> {
    if (method === 'session/request_permission') {
      return this.handlePermissionRequest(params, id)
    }
    if (method === 'elicitation/create' && this.askQuestion !== undefined) {
      return this.handleQuestion(params, id, this.askQuestion)
    }
    throw new MethodNotSupportedError(method)
  }

  private async handleQuestion(params: unknown, id: JsonRpcId, ask: NonNullable<CreateAcpClientOptions['askQuestion']>): Promise<AcpQuestionDecision> {
    const question = questionSchema.safeParse(params)
    if (!question.success || Buffer.byteLength(JSON.stringify(question.data)) > MAX_QUESTION_BYTES) {
      this.logger?.warn(`${this.label}: received an unsupported or invalid ACP question form`)
      throw new InvalidParamsError('Unsupported or invalid ACP question form')
    }
    const ctx = this.activePrompt
    if (ctx === undefined || ctx.sessionId !== question.data.sessionId || ctx.interactions.signal.aborted) {
      this.logger?.debug(`${this.label}: ACP question did not belong to an active prompt`)
      return { action: 'cancel' }
    }
    this.logger?.debug(`${this.label}: received ACP question for prompt ${String(ctx.seq)}`)
    const callId = `acp_question_${ctx.seq}_${String(id)}`
    ctx.tracker.handleToolCall({ toolCallId: callId, title: 'Question from ' + this.label, kind: 'question', rawInput: question.data })
    let decision: AcpQuestionDecision
    try {
      decision = await this.waitForInput(ctx, id, async signal => {
        const answer = await ask(question.data, signal)
        return signal.aborted ? { action: 'cancel' } : answer
      })
      if (decision.action === 'accept') decision = validateQuestionAnswer(question.data, decision.content)
    } catch {
      decision = { action: 'cancel' }
    }
    if (ctx.interactions.signal.aborted) decision = { action: 'cancel' }
    this.logger?.debug(`${this.label}: ACP question finished for prompt ${String(ctx.seq)} (${decision.action})`)
    ctx.tracker.handleToolCallUpdate({ toolCallId: callId, status: 'completed', content: [{
      type: 'content', content: { type: 'text', text: decision.action },
    }] })
    return decision
  }

  get options(): readonly AcpSessionOption[] {
    return this.optionManager.options
  }

  /** Read the backend ACP catalog without creating or changing a session (when supported). */
  async discoverOptions(signal: AbortSignal): Promise<readonly AcpSessionOption[] | undefined> {
    const handshake = await this.initialize(signal)
    return this.optionManager.discoverOptions(this.requirePeer(), handshake, this.resolvedDialect, signal)
  }

  get contextUsage(): AcpContextUsage | undefined {
    return this.reportedContext?.sessionId === this.sessionId ? this.reportedContext?.usage : undefined
  }

  async selectOption(option: AcpSessionOption, value: string, signal: AbortSignal): Promise<AcpSessionOption> {
    return this.optionManager.selectOption(this.requirePeer(), this.sessionId, option, value, signal)
  }

  async setOption(id: string, value: string, signal: AbortSignal): Promise<void> {
    await this.optionManager.setOption(this.requirePeer(), this.sessionId, id, value, signal)
  }

  private async handlePermissionRequest(params: unknown, id: JsonRpcId): Promise<unknown> {
    const cancelledOutcome = { outcome: { outcome: 'cancelled' } }
    const parsed = requestPermissionParamsSchema.safeParse(params)
    if (!parsed.success) {
      this.logger?.warn(`${this.label}: malformed session/request_permission; answering cancelled`)
      return cancelledOutcome
    }
    const request = parsed.data satisfies RequestPermissionParams
    const ctx = this.activePrompt
    if (ctx === undefined || ctx.settled || ctx.cancelling || ctx.sessionId !== request.sessionId) {
      this.logger?.warn(`${this.label}: permission request outside an active prompt; answering cancelled`)
      return cancelledOutcome
    }
    const requestId = String(id)
    const options: readonly AcpPermissionOption[] = request.options.map(option => ({
      optionId: option.optionId,
      kind: option.kind ?? 'unknown',
      ...option.name === undefined ? {} : { name: option.name },
    }))
    const tracked = ctx.tracker.get(request.toolCall.toolCallId)
    const title = request.toolCall.title ?? tracked?.title ?? 'ACP tool'
    const kind = request.toolCall.kind ?? tracked?.kind
    const details = boundedRawInput(request.toolCall.rawInput) ?? tracked?.rawInput
    const decision = await this.waitForInput(ctx, id, async signal => {
      const cancel = () => this.permissionGate.respond(requestId, { kind: 'cancelled' })
      try {
        return await new Promise<AcpPermissionDecision>((resolve) => {
          this.permissionGate.register(requestId, request.sessionId, options, resolve)
          signal.addEventListener('abort', cancel, { once: true })
          try {
            ctx.queue.push({
              type: 'permission', requestId, callId: request.toolCall.toolCallId, title, options, signal,
              ...(kind === undefined ? {} : { kind }),
              ...(details === undefined ? {} : { description: truncateUtf8(redactSecrets(details), 2000) }),
            })
          } catch (error) {
            this.logger?.warn(`${this.label}: could not queue permission request: ${errorMessage(error)}`)
            cancel()
          }
        })
      } finally {
        signal.removeEventListener('abort', cancel)
      }
    })
    if (decision.kind === 'selected') {
      return { outcome: { outcome: 'selected', optionId: decision.optionId } }
    }
    return cancelledOutcome
  }

  private requirePeer(): JsonRpcPeer {
    if (this.peer === undefined) throw new AcpError('ACP_CLOSED', `${this.label}: connection is not started`)
    return this.peer
  }

  private mapRpcError(error: unknown, phase: RpcErrorPhase): AcpError {
    if (isAcpError(error)) return error
    if (isAbortError(error)) {
      return new AcpError('ACP_AGENT_ERROR', `${this.label}: prompt aborted`, { recoverable: true, cause: error })
    }
    if (error instanceof JsonRpcRemoteError) {
      const stderrTail = this.stderrTail()
      const base = mapJsonRpcError(
        { code: error.code, message: error.message, data: error.data },
        {
          phase,
          label: this.label,
          command: this.backend.command,
          ...this.backend.authHint === undefined ? {} : { authHint: this.backend.authHint },
          ...this.initializeResult?.authMethods === undefined ? {} : { authMethods: this.initializeResult.authMethods },
          ...stderrTail === '' ? {} : { stderrTail },
        },
      )
      const classified = this.resolvedDialect.classifyError?.({
        code: error.code,
        message: error.message,
        ...(stderrTail === '' ? {} : { stderrTail }),
      })
      const failure = classified === undefined
        ? base
        : new AcpError(
            base.code,
            classified.hint !== undefined && !base.message.includes(classified.hint)
              ? `${base.message} — ${classified.hint}`
              : base.message,
            {
              recoverable: classified.retryable ?? base.recoverable,
              ...(base.jsonRpcCode === undefined ? {} : { jsonRpcCode: base.jsonRpcCode }),
              ...(base.stderrTail === undefined ? {} : { stderrTail: base.stderrTail }),
              ...(base.data === undefined ? {} : { data: base.data }),
              ...(classified.hint === undefined ? {} : { hint: classified.hint }),
              cause: error,
            },
          )
      if (phase === 'initialize' || phase === 'authenticate') failure.phase = phase
      if (phase === 'new' || phase === 'resume' || phase === 'load' || phase === 'options') failure.phase = `session/${phase}`
      return failure
    }
    return new AcpError(
      'ACP_AGENT_ERROR',
      `${this.label}: ${errorMessage(error)}${this.stderrTail() === '' ? '' : `; stderr: ${this.stderrTail()}`}`,
      { cause: error },
    )
  }

  private makeDetachedTracker(): ToolCallTracker {
    return new ToolCallTracker({ promptSeq: 0, emit: () => {} })
  }
}

/** Create one client for a backend; the caller owns `close()`. */
export function createAcpClient(options: CreateAcpClientOptions): StdioAcpClient {
  return new StdioAcpClient(options)
}

function supportsCapability(value: unknown): boolean {
  return value !== undefined && value !== null && value !== false
}

function numberOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error) ?? String(error)
  } catch {
    return String(error)
  }
}

function raceTimeout(promise: Promise<void>, ms: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(false)
    }, ms)
    timer.unref?.()
    void promise.then(() => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(true)
    })
  })
}
