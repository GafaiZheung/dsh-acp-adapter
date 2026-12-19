/**
 * `AcpSessionBinding` — one DSH session's bridge to one ACP CLI process.
 *
 * Responsibilities (the DSH half of the ACP execution plan's §3.5 contract):
 *
 * - **lazy process**: attaching never spawns a CLI. Settings can discover a
 *   catalog before the first prompt opens the external session;
 * - **single pump**: one `AcpClient.prompt()` iterator is pumped in the
 *   background into a bounded stream queue. `stream()` calls only consume that
 *   queue, so a turn split across several DSH steps (tool call → continuation)
 *   keeps reading the same ACP prompt;
 * - **control plane never blocks**: permissions are forwarded to
 *   `ctx.approval.request()` immediately and tool updates resolve waiting
 *   `acp_tool` executions directly — neither ever waits behind queued text;
 * - **settlement guarantees**: prompt settlement, abort, process death, and
 *   disposal reject outstanding tool waits and close the stream queue.
 */
import { randomUUID } from 'node:crypto'
import { resolve as resolvePath } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { StreamChunk, TokenUsage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval/types'
import {
  createAcpClient,
  decideForApproval,
  isAbortError,
  isAcpError,
} from './acp/index'
import type { StdioAcpClient } from './acp/client'
import type { AcpSessionOption } from './acp/interaction'
import type {
  AcpAuthStatus,
  AcpAvailableCommand,
  AcpBackgroundEvent,
  AcpClient,
  AcpEvent,
  AcpInitializeResult,
  AcpLogger,
  AcpPermissionOption,
  AcpProcessSpawner,
  AcpPromptBlock,
  AcpProtocolVersion,
  AcpQuotaSnapshot,
  AcpSessionCost,
  AcpToolUpdateStatus,
  DshApprovalOutcome,
} from './acp/types'
import { AcpEventQueue } from './acp/event-queue'
import { resolveBackendDialect, shouldRecycleAfterCancel } from './backends/registry'
import type { AssistantTextNormalizer, BackendDialect, DialectBackgroundDirective } from './backends/types'
import { SessionDiagnostics } from './bridge/diagnostics'
import { SessionFsm } from './bridge/session-fsm'
import type { SessionFsmSnapshot, SessionNotice } from './bridge/session-fsm'
import { isAllowedTaskLogPath, TaskLogTailer } from './bridge/task-log-tailer'
import { toBackendSpec } from './config'
import type { ResolvedBackend } from './config'
import { AcpBackgroundJobBridge } from './jobs'
import type { JobsRegistryFace } from './jobs'
import { ACP_TOOL_NAME } from './tools'
import type { AcpToolArguments, AcpToolResult } from './tools'
import { askAcpQuestion } from './questions'
import type { QuestionsFace } from './questions'
import { BridgeError, toLlmFailure } from './errors'
import { isAbsoluteLocalPath, parseFileUri } from './shared/file-links'
import { normalizePlanEntries } from './shared/plan-model'
import { formatPermissionSummary, safeParseJsonRecord } from './shared/tool-presentation'
import type { AcpCacheStore, AcpSelectedOptions, AcpSessionRecord, AcpSessionStore } from './storage'
import { resolveWorktreeAdditionalDirectories } from './worktree'
import type { SessionWorktreeRecord } from './worktree'

/** Approval service face used by the binding (fail-closed when absent). */
export interface ApprovalFace {
  request(request: {
    agent: Agent
    toolName: string
    callId?: ToolCallId
    reason?: string
    displayReason?: { en: string; [locale: string]: string }
    signal?: AbortSignal
  }): Promise<ApprovalOutcome>
}

export interface BindingOptions {
  readonly sessionId: SessionId
  readonly agent: Agent
  readonly backend: ResolvedBackend
  readonly cwd: string
  readonly spawner: AcpProcessSpawner
  readonly storage: AcpSessionStore
  readonly cacheStore?: AcpCacheStore
  readonly diagnostics?: SessionDiagnostics
  readonly approval: ApprovalFace | undefined
  readonly questions?: QuestionsFace
  /** Optional agent-scoped DSH `ctx.jobs` registry for ACP v2 background work. */
  readonly jobs?: JobsRegistryFace
  /** Whether experimental ACP v2 protocol negotiation is enabled (default false if omitted). */
  readonly experimentalAcpV2?: boolean | (() => boolean)
  /** Optional cached v1 hint (skips redundant v2 probe for known v1-only CLI binaries). */
  readonly preferV1ForBackend?: () => boolean
  /** Reports negotiated protocol version after initialize completes. */
  readonly onProtocolNegotiated?: (version: AcpProtocolVersion) => void
  readonly logger: AcpLogger
  /** Number of bindings currently holding a live CLI process. */
  readonly liveClientCount: () => number
  readonly maxConcurrentSessions: number | (() => number)
  /** Called whenever this binding starts or stops holding a live process. */
  readonly onClientStateChange: () => void
  readonly onImageCapability?: (supported: boolean) => void
  readonly onPromptCapabilities?: (capabilities: NonNullable<AcpInitializeResult['promptCapabilities']>) => void
  /** Pre-hydrated cached or static baseline slash commands available before the CLI spawns. */
  readonly initialAvailableCommands?: readonly AcpAvailableCommand[]
  readonly onAvailableCommands?: (commands: readonly AcpAvailableCommand[]) => void
  /** Optional extra allowed roots for ACP v1 background task log tailing (tests). */
  readonly taskLogAllowedRoots?: readonly string[]
  /** Backend-pushed session title (already de-duplicated by the ACP client). */
  readonly onSessionTitle?: (title: string) => void
  /** Backend authentication state from initialize, auth/status, or updates. */
  readonly onAuthStatus?: (status: AcpAuthStatus) => void
  /** Backend `agentInfo` observed during `initialize` handshake. */
  readonly onAgentInfo?: (info: { readonly name: string; readonly version: string }) => void
  /** Backend account quota snapshot from ACP wire or `_meta`. */
  readonly onQuotaStatus?: (status: AcpQuotaSnapshot) => void
  /** Read the bridge-cached account quota snapshot for this backend. */
  readonly getQuotaStatus?: () => AcpQuotaSnapshot | undefined
  /** Invoked when a prompt turn settles normally or hits quota exhaustion so the bridge can refresh quota. */
  readonly onTurnSettled?: (info: { readonly forceQuotaRefresh: boolean }) => void
  /** Resolve the Session's current effective working directory (e.g. after worktree checkout). */
  readonly resolveCurrentCwd?: (signal?: AbortSignal) => Promise<string | undefined>
  /** Return recorded worktree metadata when `cwd` resides in a removed DSH worktree. */
  readonly missingWorktree?: (cwd: string) => SessionWorktreeRecord | undefined
}

export interface BindingPlanStep {
  readonly content: string
  readonly status?: string
  readonly priority?: string
}

export interface BindingSessionSnapshot {
  readonly sessionId: string
  readonly backend: string
  readonly cwd: string
  readonly processId?: number
  readonly acpSessionId?: string
  readonly protocolVersion?: AcpProtocolVersion
  readonly activeBackgroundJobs?: number
  readonly agentInfo?: { readonly name: string; readonly version: string }
  readonly paused: boolean
  readonly fsm: SessionFsmSnapshot
  readonly selectedOptions: AcpSelectedOptions
  readonly availableCommands: readonly AcpAvailableCommand[]
  readonly activeToolTitles?: readonly string[]
  readonly plan?: readonly BindingPlanStep[]
  readonly contextUsage?: { readonly used: number; readonly size: number }
  readonly sessionCost?: AcpSessionCost
  readonly quota?: AcpQuotaSnapshot
}

interface PendingTool {
  readonly resolve: (result: AcpToolResult) => void
  readonly reject: (error: unknown) => void
}

interface ToolResult extends AcpToolResult {
  readonly status: AcpToolUpdateStatus
}

/** One session's process, prompt pump, and pending tool table. */
export class AcpSessionBinding {
  readonly sessionId: SessionId
  readonly agent: Agent
  readonly backend: ResolvedBackend
  private currentCwd: string
  private readonly spawner: AcpProcessSpawner
  private readonly storage: AcpSessionStore
  private readonly cacheStore: AcpCacheStore | undefined
  private readonly diagnostics: SessionDiagnostics | undefined
  private readonly approval: ApprovalFace | undefined
  private readonly questions: QuestionsFace | undefined
  private readonly jobBridge: AcpBackgroundJobBridge
  private readonly experimentalAcpV2Enabled: () => boolean
  private readonly preferV1ForBackend: (() => boolean) | undefined
  private readonly onProtocolNegotiated: ((version: AcpProtocolVersion) => void) | undefined
  private readonly logger: AcpLogger
  private readonly liveClientCount: () => number
  private readonly maxConcurrentSessionsLimit: () => number
  private readonly onClientStateChange: () => void
  private readonly onImageCapability: BindingOptions['onImageCapability']
  private readonly onPromptCapabilities: BindingOptions['onPromptCapabilities']
  private readonly onAvailableCommandsCallback: BindingOptions['onAvailableCommands']
  private readonly onSessionTitle: BindingOptions['onSessionTitle']
  private readonly onAuthStatus: BindingOptions['onAuthStatus']
  private readonly onAgentInfo: BindingOptions['onAgentInfo']
  private readonly onQuotaStatus: BindingOptions['onQuotaStatus']
  private readonly getQuotaStatus: BindingOptions['getQuotaStatus']
  private readonly onTurnSettled: BindingOptions['onTurnSettled']
  private readonly resolveCurrentCwd: BindingOptions['resolveCurrentCwd']
  private readonly missingWorktree: BindingOptions['missingWorktree']
  private readonly fsm = new SessionFsm()
  private resolvedDialect: BackendDialect
  private selectedOptions: AcpSelectedOptions = {}
  private lastResetReason: string | undefined
  private lastAgentInfo: { name: string; version: string } | undefined
  private lastAvailableCommands: readonly AcpAvailableCommand[] = []
  private receivedLiveCommands = false
  private authStatusValue: AcpAuthStatus | undefined
  private sessionCostValue: AcpSessionCost | undefined
  private pendingTitle: string | undefined
  private client: StdioAcpClient | undefined
  private openingClient: Promise<StdioAcpClient> | undefined
  private openingSession: Promise<StdioAcpClient> | undefined
  private connectionAbort: AbortController | undefined
  private sessionClient: StdioAcpClient | undefined
  private discovery: Promise<readonly AcpSessionOption[] | undefined> | undefined
  private diagnosticId: string | undefined
  private closingClient: Promise<void> | undefined
  private acpSessionId: string | undefined
  private streamQueue: AcpEventQueue | undefined
  private promptTurn: number | undefined
  private pumpSignal: AbortSignal | undefined
  private promptAbort: AbortController | undefined
  private pumpTask: Promise<void> | undefined
  private promptSettled = true
  private promptEndedNormally = false
  private readonly pendingTools = new Map<string, PendingTool>()
  private readonly activeToolTitles = new Map<string, string>()
  private readonly toolStartMeta = new Map<string, { readonly title: string; readonly kind?: string; readonly rawInput?: unknown }>()
  private readonly toolResults = new Map<string, ToolResult>()
  private readonly observedToolPaths = new Set<string>()
  private readonly taskLogAllowedRoots: readonly string[] | undefined
  private readonly logTailer: TaskLogTailer
  private readonly v1BackgroundTasks = new Map<string, {
    readonly jobKey: string
    readonly kind: 'terminal' | 'tool_call'
    readonly isDaemon: boolean
    readonly logFilePath?: string
  }>()
  private readonly stateListeners = new Set<() => void>()
  private lastPlanEntries: readonly BindingPlanStep[] = []
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private recycleTimer: ReturnType<typeof setTimeout> | undefined
  private cwdSyncChain: Promise<void> = Promise.resolve()
  private pendingCwdChange: string | undefined
  private pendingWorktreeRestore = false
  private disposed = false
  private cancelled = false

  constructor(options: BindingOptions) {
    this.sessionId = options.sessionId
    this.agent = options.agent
    this.backend = options.backend
    this.currentCwd = options.cwd
    this.spawner = options.spawner
    this.storage = options.storage
    this.cacheStore = options.cacheStore
    this.diagnostics = options.diagnostics
    this.approval = options.approval
    this.questions = options.questions
    this.experimentalAcpV2Enabled = typeof options.experimentalAcpV2 === 'function'
      ? options.experimentalAcpV2
      : () => options.experimentalAcpV2 === true
    this.preferV1ForBackend = options.preferV1ForBackend
    this.onProtocolNegotiated = options.onProtocolNegotiated
    this.logger = options.logger
    this.jobBridge = new AcpBackgroundJobBridge({
      sessionId: options.sessionId,
      backendLabel: options.backend.label,
      jobs: options.jobs,
      logger: options.logger,
      ...(options.backend.cancelGraceMs === undefined ? {} : { cancelGraceMs: options.backend.cancelGraceMs }),
      onActiveCountChange: (count) => {
        if (count > 0) this.clearIdleTimer()
        else if (this.promptSettled && this.client?.connected === true) this.scheduleIdleRecycle()
        this.notifyStateChange()
      },
    })
    this.liveClientCount = options.liveClientCount
    this.maxConcurrentSessionsLimit = typeof options.maxConcurrentSessions === 'function'
      ? options.maxConcurrentSessions
      : () => options.maxConcurrentSessions as number
    this.onClientStateChange = options.onClientStateChange
    this.onImageCapability = options.onImageCapability
    this.onPromptCapabilities = options.onPromptCapabilities
    this.onAvailableCommandsCallback = options.onAvailableCommands
    if (options.initialAvailableCommands !== undefined && options.initialAvailableCommands.length > 0) {
      this.lastAvailableCommands = options.initialAvailableCommands
    }
    this.taskLogAllowedRoots = options.taskLogAllowedRoots
    this.logTailer = new TaskLogTailer({
      ...(options.taskLogAllowedRoots === undefined ? {} : { allowedRoots: options.taskLogAllowedRoots }),
    })
    this.onSessionTitle = options.onSessionTitle
    this.onAuthStatus = options.onAuthStatus
    this.onAgentInfo = options.onAgentInfo
    this.onQuotaStatus = options.onQuotaStatus
    this.getQuotaStatus = options.getQuotaStatus
    this.onTurnSettled = options.onTurnSettled
    this.resolveCurrentCwd = options.resolveCurrentCwd
    this.missingWorktree = options.missingWorktree
    this.resolvedDialect = resolveBackendDialect({
      backendId: options.backend.id,
      explicitDialect: options.backend.dialect,
    })
    const record = this.storage.get(String(this.sessionId))
    if (record?.backend === options.backend.id) {
      if (record.selectedOptions !== undefined) {
        this.selectedOptions = { ...record.selectedOptions }
      }
      this.lastAgentInfo = record.lastAgentInfo
      this.lastResetReason = record.lastResetReason
      if (record.cwd === options.cwd) {
        this.acpSessionId = record.acpSessionId
      } else if (record.acpSessionId !== undefined) {
        if (this.hasConversationHistory()) {
          this.lastResetReason = 'cwd_changed'
          this.fsm.setNotice(
            'context_reset',
            `${options.backend.label}: working directory changed; a fresh ACP context will start while keeping your options.`,
          )
        }
        this.diagnostics?.record({
          backend: options.backend.id,
          sessionId: String(this.sessionId),
          kind: 'reset',
          message: `Working directory changed from ${record.cwd} to ${options.cwd}; cleared acpSessionId`,
        })
      }
    }
  }

  /** Effective working directory this binding spawns and creates ACP sessions in. */
  get cwd(): string {
    return this.currentCwd
  }

  /** Whether a prompt is currently open (steering is unsupported in v1). */
  get promptOpen(): boolean {
    return !this.promptSettled
  }

  /** The backend can finish while its last updates still await presentation. */
  continuesPrompt(turn?: number): boolean {
    return this.streamQueue !== undefined && (turn === undefined || turn === this.promptTurn)
  }

  get contextUsage() {
    return this.client?.connected === true ? this.client.contextUsage : undefined
  }

  get paused(): boolean {
    return this.storage.get(String(this.sessionId))?.paused === true
  }

  get dialect(): BackendDialect {
    return this.resolvedDialect
  }

  get availableCommands(): readonly AcpAvailableCommand[] {
    return this.receivedLiveCommands && this.client?.connected === true
      ? this.client.availableCommands
      : this.lastAvailableCommands
  }

  /** Refresh pre-connect slash commands (e.g. after cwd change before CLI spawn). */
  seedAvailableCommands(commands: readonly AcpAvailableCommand[]): void {
    if (this.receivedLiveCommands) return
    this.lastAvailableCommands = commands
    this.notifyStateChange()
  }

  get notice(): SessionNotice | undefined {
    return this.fsm.notice
  }

  dismissNotice(): void {
    this.fsm.dismissNotice()
    this.notifyStateChange()
  }

  onStateChange(listener: () => void): () => void {
    this.stateListeners.add(listener)
    return () => {
      this.stateListeners.delete(listener)
    }
  }

  private notifyStateChange(): void {
    for (const listener of this.stateListeners) {
      try {
        listener()
      } catch {
        /* ignore subscriber failures */
      }
    }
  }

  /** Wake session-state subscribers when bridge-cached backend quota updates. */
  notifyQuotaUpdated(): void {
    this.notifyStateChange()
  }

  /** Whether the live ACP client advertised `capabilities.quota`. */
  get supportsQuotaStatus(): boolean {
    return this.client?.connected === true && this.client.handshake?.capabilities.quota === true
  }

  /** Last negotiated `agentInfo` for this binding, when observed. */
  get agentInfo(): { readonly name: string; readonly version: string } | undefined {
    return this.lastAgentInfo
  }

  /** Poll `quota/status` on the live ACP connection when supported by the backend. */
  async refreshClientQuota(signal: AbortSignal): Promise<AcpQuotaSnapshot | undefined> {
    if (this.supportsQuotaStatus && this.client !== undefined) {
      return this.client.queryQuotaStatus(signal)
    }
    return undefined
  }

  get sessionCost(): AcpSessionCost | undefined {
    return this.client?.sessionCost ?? this.sessionCostValue
  }

  get selectedOptionsSnapshot(): AcpSelectedOptions {
    return { ...this.selectedOptions }
  }

  sessionSnapshot(): BindingSessionSnapshot {
    const usage = this.contextUsage
    const cost = this.sessionCost
    const quota = this.getQuotaStatus?.() ?? this.client?.quotaStatus
    return {
      sessionId: String(this.sessionId),
      backend: this.backend.id,
      cwd: this.cwd,
      ...(this.clientProcessId === undefined ? {} : { processId: this.clientProcessId }),
      ...(this.acpSessionId === undefined ? {} : { acpSessionId: this.acpSessionId }),
      ...(this.client?.connected === true ? { protocolVersion: this.client.protocolVersion } : {}),
      ...(this.jobBridge.activeCount === 0 ? {} : { activeBackgroundJobs: this.jobBridge.activeCount }),
      ...(this.lastAgentInfo === undefined ? {} : { agentInfo: this.lastAgentInfo }),
      paused: this.paused,
      fsm: this.fsm.snapshot(),
      selectedOptions: { ...this.selectedOptions },
      availableCommands: this.availableCommands,
      ...(this.activeToolTitles.size === 0 ? {} : { activeToolTitles: [...this.activeToolTitles.values()].slice(0, 8) }),
      ...(this.lastPlanEntries.length === 0 ? {} : { plan: this.lastPlanEntries }),
      ...(usage === undefined ? {} : { contextUsage: usage }),
      ...(cost === undefined ? {} : { sessionCost: cost }),
      ...(quota === undefined ? {} : { quota }),
    }
  }

  async setPaused(paused: boolean): Promise<void> {
    await this.persistRecord({ paused })
    this.notifyStateChange()
  }

  /** Whether this binding currently owns a connected CLI process. */
  get hasLiveClient(): boolean {
    return this.client?.connected === true || this.openingClient !== undefined || this.closingClient !== undefined
  }

  get confirmedOptions(): readonly AcpSessionOption[] | undefined {
    return this.sessionClient?.connected === true ? this.sessionClient.options : undefined
  }

  /** Current ACP session id, when one exists. */
  get acpSessionIdValue(): string | undefined {
    return this.acpSessionId
  }

  /** Last authentication status reported on this connection. */
  get authStatus(): AcpAuthStatus | undefined {
    return this.authStatusValue
  }

  /**
   * Forward an explicit DSH user title to ACP when the backend advertises
   * `session/set_title`. Without a live session the title stays pending until
   * the next connection/session setup; unsupported backends drop it.
   */
  async syncTitle(title: string): Promise<void> {
    const normalized = title.trim()
    if (normalized === '') return
    this.pendingTitle = normalized
    const client = this.sessionClient
    if (client === undefined || this.acpSessionId === undefined) return
    await this.flushPendingTitle(client)
  }

  private async flushPendingTitle(client: AcpClient): Promise<void> {
    const title = this.pendingTitle
    if (title === undefined || this.acpSessionId === undefined) return
    if (client.handshake?.capabilities.title !== true || client.setSessionTitle === undefined) {
      this.pendingTitle = undefined
      return
    }
    try {
      const controller = new AbortController()
      await client.setSessionTitle({
        sessionId: this.acpSessionId,
        title,
        signal: controller.signal,
      })
      if (this.pendingTitle === title) this.pendingTitle = undefined
    } catch (error) {
      this.logger.debug?.(`ACP: could not set the backend session title: ${errorMessage(error)}`)
    }
  }

  /** Exposed for diagnostics/tests. */
  get clientProcessId(): number | undefined {
    const candidate = this.client as unknown as { processId?: number } | undefined
    return candidate?.processId
  }

  // ------------------------------------------------------------------ prompt

  /**
   * Start (or continue) the ACP prompt that backs the next `consume()` call.
   * @param text user text for this turn (deterministic function of the DSH log).
   * @param signal DSH turn cancellation.
   */
  async ensurePrompt(text: string | readonly AcpPromptBlock[], signal: AbortSignal, turn?: number): Promise<void> {
    if (this.disposed) throw new BridgeError('ACP_DISPOSED', 'The ACP bridge plugin is unloaded')
    if (this.paused) throw new BridgeError('ACP_PAUSED', 'Resume the ACP session before sending a prompt')
    if (!this.promptSettled && this.pumpSignal?.aborted !== true) {
      throw new BridgeError(
        'ACP_STEERING_UNSUPPORTED',
        'An ACP prompt is still open; steering another user message into the same ACP turn is not supported in v1',
      )
    }
    if (this.pumpTask !== undefined) await waitFor(this.pumpTask, signal)
    signal.throwIfAborted()
    if (this.recycleTimer !== undefined) {
      this.clearRecycleTimer()
      await this.shutdownClient()
    }
    // Synchronize the effective DSH working directory before connecting so a
    // just-checked-out worktree (created in holdTurn or pre-step) takes effect
    // for this turn, and clear notices from prior turns while allowing a fresh
    // `resume_fallback` raised during `ensureClient` below to remain visible.
    await this.syncLatestCwd(signal)
    signal.throwIfAborted()
    if (this.fsm.clearNoticeIf([
      'idle_recycle',
      'cancel_recycle',
      'manual_restart',
      'context_reset',
      'resume_fallback',
      'permission_downgraded',
    ])) {
      this.notifyStateChange()
    }
    const client = await this.ensureClient(signal)
    signal.throwIfAborted()
    if (this.paused) throw new BridgeError('ACP_PAUSED', 'Resume the ACP session before sending a prompt')
    if (!this.promptSettled) throw new BridgeError('ACP_STEERING_UNSUPPORTED', 'An ACP prompt is still open')
    this.clearIdleTimer()
    this.clearRecycleTimer()
    this.toolResults.clear()
    this.activeToolTitles.clear()
    this.toolStartMeta.clear()
    this.lastPlanEntries = []
    this.promptSettled = false
    this.promptEndedNormally = false
    this.cancelled = false
    this.fsm.beginTurn()
    this.notifyStateChange()
    const queue = new AcpEventQueue({ label: this.backend.label })
    this.streamQueue = queue
    this.promptTurn = turn
    const controller = new AbortController()
    this.promptAbort = controller

    const sessionId = this.requireAcpSessionId()
    this.pumpSignal = AbortSignal.any([signal, controller.signal])
    this.pumpTask = this.pump(client, sessionId, text, this.pumpSignal, queue)
    this.pumpTask.catch(() => { /* failures are pushed into the queue */ })
    void this.persistUsage()
  }

  /** Consume stream chunks for the current step. One consumer at a time. */
  async *consume(signal: AbortSignal): AsyncGenerator<StreamChunk> {
    const queue = this.streamQueue
    if (queue === undefined) {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'ACP_NO_BINDING', message: 'No active ACP prompt' } } }
      return
    }
    const readSignal = this.pumpSignal === undefined ? signal : AbortSignal.any([signal, this.pumpSignal])
    let index = 0
    let open: {
      index: number
      type: 'text' | 'reasoning'
      text: string
      normalizer?: AssistantTextNormalizer
    } | undefined
    const closeOpen = (): StreamChunk[] => {
      if (open === undefined) return []
      const chunks: StreamChunk[] = []
      if (open.type === 'text' && open.normalizer !== undefined) {
        const tail = open.normalizer.flush()
        if (tail !== '') {
          open.text += tail
          chunks.push({ type: 'text-delta', index: open.index, text: tail })
        }
      }
      const block = open.type === 'text'
        ? { type: 'text' as const, text: open.text }
        : { type: 'reasoning' as const, text: open.text }
      chunks.push({ type: 'block-end', index: open.index, block })
      open = undefined
      return chunks
    }

    try {
      while (true) {
        let event: AcpEvent
        try {
          event = await queue.next(readSignal)
        } catch (error) {
          for (const closed of closeOpen()) yield closed
          if (readSignal.aborted || isAbortError(error)) {
            yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'ACP prompt cancelled' } } }
            return
          }
          if (isAcpError(error) && error.code === 'ACP_CLOSED') {
            // The pump settled without a terminal event (e.g. binding disposal).
            yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ACP_CLOSED', message: 'ACP connection closed' } } }
            return
          }
          yield { type: 'finish', reason: { kind: 'error', failure: toLlmFailure(error) } }
          return
        }

        switch (event.type) {
          case 'text':
          case 'thought': {
            const kind = event.type === 'text' ? 'text' : 'reasoning'
            if (open !== undefined && open.type !== kind) {
              for (const closed of closeOpen()) yield closed
            }
            if (open === undefined) {
              const normalizer = kind === 'text'
                ? this.resolvedDialect.createAssistantTextNormalizer?.({
                  cwd: this.currentCwd,
                  observedPaths: () => [...this.observedToolPaths],
                })
                : undefined
              open = {
                index: index++,
                type: kind,
                text: '',
                ...(normalizer === undefined ? {} : { normalizer }),
              }
              yield { type: 'block-start', index: open.index, blockType: kind }
            }
            const emitted = open.normalizer !== undefined ? open.normalizer.push(event.text) : event.text
            if (emitted !== '') {
              open.text += emitted
              yield kind === 'text'
                ? { type: 'text-delta', index: open.index, text: emitted }
                : { type: 'reasoning-delta', index: open.index, text: emitted }
            }
            break
          }
          case 'usage': {
            const usage = toTokenUsage(event)
            if (usage !== undefined) yield { type: 'usage', usage }
            break
          }
          case 'plan': {
            this.logger.debug?.(`ACP plan update recorded (${String(event.entries.length)} entries)`)
            break
          }
          case 'tool-start': {
            for (const closed of closeOpen()) yield closed
            let emitted = 0
            let currentTool: Extract<AcpEvent, { type: 'tool-start' }> | undefined = event
            while (currentTool !== undefined && emitted < 16) {
              const args: AcpToolArguments = {
                title: currentTool.title,
                ...currentTool.kind === undefined ? {} : { kind: currentTool.kind },
                ...currentTool.rawInput === undefined ? {} : { input: typeof currentTool.rawInput === 'string' ? currentTool.rawInput : undefined },
              }
              const argumentsJson = JSON.stringify(args)
              const callIndex = index++
              yield { type: 'block-start', index: callIndex, blockType: 'tool-call' }
              yield {
                type: 'tool-call-delta',
                index: callIndex,
                id: currentTool.callId as unknown as ToolCallId,
                name: ACP_TOOL_NAME,
                argumentsDelta: argumentsJson,
              }
              yield {
                type: 'block-end',
                index: callIndex,
                block: {
                  type: 'tool-call',
                  id: currentTool.callId as unknown as ToolCallId,
                  name: ACP_TOOL_NAME,
                  arguments: argumentsJson,
                },
              }
              emitted += 1
              if (emitted < 16 && !readSignal.aborted && queue.peekNextType() === 'tool-start') {
                try {
                  currentTool = await queue.next(readSignal) as Extract<AcpEvent, { type: 'tool-start' }>
                } catch {
                  currentTool = undefined
                }
              } else {
                currentTool = undefined
              }
            }
            if (readSignal.aborted) {
              yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'ACP prompt cancelled' } } }
              return
            }
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
            return
          }
          case 'done': {
            for (const closed of closeOpen()) yield closed
            if (event.stopReason === 'cancelled') {
              yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'ACP prompt cancelled' } } }
              return
            }
            if (event.stopReason === 'refusal') {
              yield { type: 'finish', reason: { kind: 'error', failure: { code: 'ACP_REFUSAL', message: `${this.backend.label} refused to continue this request` } } }
              return
            }
            if (event.stopReason === 'max_tokens') {
              yield { type: 'finish', reason: { kind: 'max-tokens' } }
              return
            }
            yield { type: 'finish', reason: { kind: 'stop' } }
            return
          }
          case 'error': {
            for (const closed of closeOpen()) yield closed
            const hint = event.hint?.trim()
            const failureMessage = hint !== undefined && hint !== '' && !event.message.includes(hint)
              ? `${event.message} — ${hint}`
              : event.message
            yield { type: 'finish', reason: { kind: 'error', failure: { code: event.code, message: failureMessage } } }
            return
          }
          case 'permission':
          case 'tool-update':
            // Handled by the pump before reaching the queue.
            break
        }
      }
    } finally {
      // A step that ended in `tool-calls` keeps the pump/queue alive; anything
      // else means this prompt is fully consumed.
      if (readSignal.aborted) this.markPromptSettled()
    }
  }

  // -------------------------------------------------------------------- tools

  /**
   * Wait for one mirrored ACP tool call to settle.
   * A settled result may already be cached (ACP sent the update before DSH
   * dispatched the tool), which returns immediately.
   */
  async completeTool(input: {
    readonly agent: Agent
    readonly callId: string
    readonly args: AcpToolArguments
    readonly exec: ToolRunContext
  }): Promise<AcpToolResult> {
    if (input.agent.session.id !== this.sessionId) {
      throw new BridgeError('ACP_NO_BINDING', 'acp_tool execution belongs to a different session')
    }
    const cached = this.toolResults.get(input.callId)
    if (cached !== undefined) {
      this.toolResults.delete(input.callId)
      this.maybeConclude(input.exec)
      if (cached.status === 'failed' || cached.status === 'cancelled') {
        throw new BridgeError('ACP_TOOL_FAILED', cached.text === '' ? 'ACP tool failed' : cached.text)
      }
      return { text: cached.text, ...(cached.details === undefined ? {} : { details: cached.details }) }
    }

    if (this.promptSettled) {
      throw new BridgeError('ACP_TOOL_FAILED', 'ACP prompt settled before the tool returned a result')
    }
    input.exec.signal.throwIfAborted()
    const result = await new Promise<AcpToolResult>((resolve, reject) => {
      const onAbort = (): void => {
        this.pendingTools.delete(input.callId)
        cleanup()
        reject(new BridgeError('ACP_TOOL_FAILED', 'acp_tool execution was cancelled'))
      }
      const cleanup = (): void => {
        input.exec.signal.removeEventListener('abort', onAbort)
      }
      input.exec.signal.addEventListener('abort', onAbort, { once: true })
      this.pendingTools.set(input.callId, {
        resolve: value => { cleanup(); resolve(value) },
        reject: error => { cleanup(); reject(error) },
      })
    })
    this.maybeConclude(input.exec)
    return result
  }

  /** Abort the active prompt and wait for the pump to stop; process may survive. */
  async cancel(reason = 'ACP prompt cancelled'): Promise<void> {
    this.cancelled = true
    this.fsm.markCancelling()
    this.promptAbort?.abort(new Error(reason))
    this.settlePendingTools(new BridgeError('ACP_TOOL_FAILED', reason))
    const pump = this.pumpTask
    if (pump !== undefined) {
      await Promise.race([pump.catch(() => {}), sleep(2_000)])
    }
  }

  /** Restart the CLI process (`fresh = true` resets CLI session context while keeping options). */
  async restart(fresh = false): Promise<void> {
    if (this.disposed) throw new BridgeError('ACP_DISPOSED', 'The ACP bridge plugin is unloaded')
    if (this.promptOpen) {
      await this.cancel('ACP session restarted')
    }
    await this.shutdownClient()
    if (fresh) {
      this.acpSessionId = undefined
      this.sessionCostValue = undefined
      this.observedToolPaths.clear()
      this.lastPlanEntries = []
      this.lastResetReason = 'manual_fresh_restart'
      this.fsm.setNotice(
        'manual_restart',
        `${this.backend.label}: started a fresh ACP context; selected model and permission mode are preserved.`,
      )
      this.diagnostics?.record({
        backend: this.backend.id,
        sessionId: String(this.sessionId),
        kind: 'restart',
        message: 'Fresh ACP restart requested (cleared acpSessionId; preserved selectedOptions)',
      })
      await this.persistRecord({ clearAcpSessionId: true, lastUsedAt: Date.now() })
    } else {
      this.fsm.setNotice('manual_restart', `${this.backend.label}: CLI process restarted.`)
      this.diagnostics?.record({
        backend: this.backend.id,
        sessionId: String(this.sessionId),
        kind: 'restart',
        message: 'ACP process restart requested',
      })
    }
    this.notifyStateChange()
  }

  /** Apply one option category and persist both per-session and per-backend preferences. */
  async selectOption(
    category: 'model' | 'mode' | 'thought_level',
    value: string,
    signal: AbortSignal,
  ): Promise<AcpSessionOption> {
    const client = await this.ensureClient(signal)
    const option = client.options.find(candidate => candidate.category === category)
    if (option === undefined || option.mutable === false) {
      throw new Error(
        this.resolvedDialect.describeUnavailableOption?.(category, client.options)
          ?? `This backend does not advertise an ACP ${category} selector`,
      )
    }
    const updated = await client.selectOption(option, value, signal)
    const nextSelected: AcpSelectedOptions = { ...this.selectedOptions, [category]: updated.currentValue }
    if (category === 'model') {
      const effort = client.options.find(candidate => candidate.category === 'thought_level')
      if (effort === undefined) {
        delete nextSelected.thought_level
      } else if (nextSelected.thought_level !== undefined && !effort.options.some(c => c.value === nextSelected.thought_level)) {
        nextSelected.thought_level = effort.currentValue
      }
      this.reconcileExtraConfigSelections(nextSelected, client.options)
    }
    this.selectedOptions = nextSelected
    await this.persistRecord({ lastUsedAt: Date.now() })
    await this.cacheStore?.putPreference(this.backend.id, nextSelected)
    if (this.promptSettled) this.scheduleIdleRecycle()
    this.notifyStateChange()
    return updated
  }

  /** Apply one ACP config option by explicit `configId` and persist across restarts. */
  async selectConfigOption(
    configId: string,
    value: string,
    signal: AbortSignal,
  ): Promise<AcpSessionOption> {
    const client = await this.ensureClient(signal)
    const option = client.options.find(candidate => candidate.id === configId)
    if (option === undefined || option.mutable === false) {
      throw new Error(`This backend does not advertise an editable ACP option "${configId}"`)
    }
    if (option.category === 'model' || option.category === 'mode' || option.category === 'thought_level') {
      return this.selectOption(option.category, value, signal)
    }
    const updated = await client.selectOptionById(configId, value, signal)
    const nextConfigOptions: Record<string, string> = {
      ...(this.selectedOptions.configOptions ?? {}),
      [configId]: updated.currentValue,
    }
    const nextSelected: AcpSelectedOptions = {
      ...this.selectedOptions,
      configOptions: nextConfigOptions,
    }
    this.reconcileExtraConfigSelections(nextSelected, client.options)
    this.selectedOptions = nextSelected
    await this.persistRecord({ lastUsedAt: Date.now() })
    await this.cacheStore?.putPreference(this.backend.id, nextSelected)
    if (this.promptSettled) this.scheduleIdleRecycle()
    this.notifyStateChange()
    return updated
  }

  private reconcileExtraConfigSelections(
    selected: AcpSelectedOptions,
    liveOptions: readonly AcpSessionOption[],
  ): void {
    const current = selected.configOptions
    if (current === undefined) return
    const next: Record<string, string> = {}
    for (const [id, chosen] of Object.entries(current)) {
      const live = liveOptions.find(opt => opt.id === id)
      if (live === undefined) {
        // Keep persisted value so switching back to a model that exposes this option can restore it.
        next[id] = chosen
        continue
      }
      if (live.options.some(choice => choice.value === chosen)) {
        next[id] = chosen
      } else {
        next[id] = live.currentValue
      }
    }
    if (Object.keys(next).length > 0) selected.configOptions = next
    else delete selected.configOptions
  }

  /**
   * Rebind this session to a new DSH working directory (e.g. a newly checked-out
   * Git worktree or returning to the project directory). Closes any live CLI
   * process bound to the old directory and preserves user-selected options.
   */
  async syncWorkingDirectory(nextCwd: string): Promise<void> {
    const normalized = nextCwd.trim()
    if (this.disposed || normalized === '') return
    const task = this.cwdSyncChain.then(() => this.applyWorkingDirectoryChange(normalized))
    this.cwdSyncChain = task.catch(() => {})
    await task
  }

  /**
   * Recycle a live CLI process after DSH restores a previously deleted worktree
   * at the exact same directory path, so the fresh process opens the new inode
   * while preserving `acpSessionId` and `selectedOptions`.
   */
  async handleWorktreeRestored(): Promise<void> {
    if (this.disposed) return
    const task = this.cwdSyncChain.then(() => this.applyWorktreeRestored())
    this.cwdSyncChain = task.catch(() => {})
    await task
  }

  /** Pull the latest committed DSH working directory and drain any queued cwd sync. */
  async syncLatestCwd(signal?: AbortSignal): Promise<void> {
    if (this.disposed) return
    await (signal === undefined ? this.cwdSyncChain : waitFor(this.cwdSyncChain, signal))
    signal?.throwIfAborted()
    if (!this.promptSettled) return
    if (this.pendingCwdChange !== undefined) {
      const target = this.pendingCwdChange
      this.pendingCwdChange = undefined
      await this.syncWorkingDirectory(target)
      signal?.throwIfAborted()
    }
    if (this.pendingWorktreeRestore) {
      this.pendingWorktreeRestore = false
      await this.handleWorktreeRestored()
      signal?.throwIfAborted()
    }
    if (this.resolveCurrentCwd === undefined) return
    let latest: string | undefined
    try {
      latest = await this.resolveCurrentCwd(signal)
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw error
      this.logger.debug?.(`ACP: resolveCurrentCwd failed during sync: ${errorMessage(error)}`)
      return
    }
    if (latest !== undefined && latest !== '' && latest !== this.currentCwd) {
      await this.syncWorkingDirectory(latest)
    }
  }

  private async applyWorkingDirectoryChange(nextCwd: string): Promise<void> {
    if (this.disposed) return
    if (nextCwd === this.currentCwd) {
      if (this.pendingCwdChange === nextCwd) this.pendingCwdChange = undefined
      return
    }
    if (!this.promptSettled) {
      this.pendingCwdChange = nextCwd
      return
    }
    const prevCwd = this.currentCwd
    const hadHistory = this.hasConversationHistory()
    const hadRecord = this.acpSessionId !== undefined || this.storage.get(String(this.sessionId)) !== undefined
    this.pendingCwdChange = undefined
    this.pendingWorktreeRestore = false
    this.clearIdleTimer()
    this.clearRecycleTimer()
    await this.shutdownClient()
    if (this.disposed) return
    this.currentCwd = nextCwd
    this.acpSessionId = undefined
    this.sessionCostValue = undefined
    this.observedToolPaths.clear()
    this.lastPlanEntries = []
    if (hadHistory) {
      this.lastResetReason = 'cwd_changed'
      this.fsm.setNotice(
        'context_reset',
        `${this.backend.label}: working directory changed; a fresh ACP context will start while keeping your options.`,
      )
      this.diagnostics?.record({
        backend: this.backend.id,
        sessionId: String(this.sessionId),
        kind: 'reset',
        message: `Working directory changed from ${prevCwd} to ${nextCwd}; cleared acpSessionId`,
      })
    } else {
      this.fsm.clearNoticeIf(['idle_recycle', 'cancel_recycle', 'context_reset'])
      this.diagnostics?.record({
        backend: this.backend.id,
        sessionId: String(this.sessionId),
        kind: 'reset',
        message: `Working directory updated from ${prevCwd} to ${nextCwd} before first turn`,
      })
    }
    if (hadRecord) {
      await this.persistRecord({ clearAcpSessionId: true, lastUsedAt: Date.now() })
    }
    this.notifyStateChange()
  }

  private async applyWorktreeRestored(): Promise<void> {
    if (this.disposed) return
    if (!this.promptSettled) {
      this.pendingWorktreeRestore = true
      return
    }
    this.pendingWorktreeRestore = false
    if (!this.hasLiveClient) {
      this.notifyStateChange()
      return
    }
    this.clearIdleTimer()
    this.clearRecycleTimer()
    this.diagnostics?.record({
      backend: this.backend.id,
      sessionId: String(this.sessionId),
      kind: 'recycle',
      message: `Recycled ${this.backend.label} process after worktree restoration at ${this.currentCwd}`,
    })
    this.logger.debug?.(`ACP: recycling ${this.backend.label} after worktree restoration at ${this.currentCwd}`)
    await this.shutdownClient()
    this.notifyStateChange()
  }

  private hasConversationHistory(): boolean {
    if (this.fsm.turnGen > 0) return true
    try {
      return this.agent.session.deriveMessages().some(
        msg => msg.role === 'assistant' || msg.role === 'tool',
      )
    } catch {
      return false
    }
  }

  /** Close the CLI process but keep storage mapping and the binding (archive/idle). */
  async shutdownClient(): Promise<void> {
    if (this.closingClient !== undefined) return this.closingClient
    const closing = this.closeClient()
    this.closingClient = closing
    try { await closing }
    finally {
      if (this.closingClient === closing) this.closingClient = undefined
    }
  }

  private async closeClient(): Promise<void> {
    this.cancelled = true
    this.fsm.transitionConnection('closing')
    this.promptAbort?.abort(new Error('ACP process recycled'))
    this.settlePendingTools(new BridgeError('ACP_TOOL_FAILED', 'ACP process closed'))
    const pump = this.pumpTask
    const client = this.client
    const opening = this.openingClient
    const creating = this.openingSession
    this.connectionAbort?.abort()
    this.connectionAbort = undefined
    this.client = undefined
    this.sessionClient = undefined
    this.discovery = undefined
    this.streamQueue?.close()
    this.streamQueue = undefined
    this.promptTurn = undefined
    if (pump !== undefined) await Promise.race([pump.catch(() => {}), sleep(2_000)])
    if (client !== undefined) {
      try {
        await client.close()
      } catch (error) {
        this.logger.debug?.(`ACP: error closing client: ${errorMessage(error)}`)
      }
    }
    this.receivedLiveCommands = false
    this.toolStartMeta.clear()
    this.logTailer.stopAll()
    this.v1BackgroundTasks.clear()
    this.jobBridge.settleAll('killed', 'ACP process closed')
    await Promise.allSettled([opening, creating])
    this.markPromptSettled()
    this.fsm.transitionConnection('detached')
    this.onClientStateChange()
    this.notifyStateChange()
  }

  /** Full disposal: cancel, close process, reject waiters. Idempotent. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.clearIdleTimer()
    this.clearRecycleTimer()
    await this.shutdownClient()
  }

  // ------------------------------------------------------------------ internals

  async ensureClient(signal: AbortSignal): Promise<StdioAcpClient> {
    if (this.promptSettled) {
      await this.syncLatestCwd(signal)
      signal.throwIfAborted()
    }
    const client = await this.ensureConnection(signal)
    signal.throwIfAborted()
    this.assertAvailable()
    if (this.sessionClient === client) return client
    const lifetime = this.connectionSignal(client)
    if (this.openingSession === undefined) {
      const opening = this.openSession(client, lifetime).finally(() => {
        if (this.openingSession === opening) this.openingSession = undefined
      })
      this.openingSession = opening
    }
    return waitFor(this.openingSession, signal)
  }

  async loadOptions(signal: AbortSignal): Promise<{ options: readonly AcpSessionOption[]; confirmed: boolean }> {
    if (this.promptSettled) {
      await this.syncLatestCwd(signal)
      signal.throwIfAborted()
    }
    const confirmed = this.confirmedOptions
    if (confirmed !== undefined) {
      if (this.promptSettled) this.scheduleIdleRecycle()
      return { options: confirmed, confirmed: true }
    }
    const client = await this.ensureConnection(signal)
    if (this.acpSessionId === undefined && this.openingSession === undefined) {
      if (this.discovery === undefined) {
        const lifetime = this.connectionSignal(client)
        this.discovery = client.discoverOptions(lifetime).catch(error => {
          if (this.client === client) {
            this.discovery = undefined
            if (isAcpError(error)) error.diagnosticId ??= this.diagnosticId
          }
          throw error
        })
      }
      const options = await waitFor(this.discovery, signal)
      if (options !== undefined) {
        const live = this.confirmedOptions
        return { options: live ?? options, confirmed: live !== undefined }
      }
    }
    return { options: (await this.ensureClient(signal)).options, confirmed: true }
  }

  private assertAvailable(): void {
    if (this.disposed) throw new BridgeError('ACP_DISPOSED', 'The ACP session was closed')
    if (this.paused) throw new BridgeError('ACP_PAUSED', 'Resume the ACP session before loading live settings')
  }

  private connectionSignal(client: StdioAcpClient): AbortSignal {
    if (client !== this.client || this.connectionAbort === undefined) {
      throw new BridgeError('ACP_DISPOSED', 'The ACP connection was closed')
    }
    return this.connectionAbort.signal
  }

  private async ensureConnection(signal: AbortSignal): Promise<StdioAcpClient> {
    if (this.closingClient !== undefined) await waitFor(this.closingClient, signal)
    signal.throwIfAborted()
    this.assertAvailable()
    if (this.openingClient !== undefined) return waitFor(this.openingClient, signal)
    if (this.client?.connected === true) return this.client
    const lifetime = new AbortController()
    this.connectionAbort = lifetime
    this.discovery = undefined
    this.sessionClient = undefined
    const opening = this.openConnection(lifetime.signal).finally(() => {
      if (this.openingClient === opening) this.openingClient = undefined
    })
    this.openingClient = opening
    return waitFor(opening, signal)
  }

  private async openConnection(signal: AbortSignal): Promise<StdioAcpClient> {
    if (this.client !== undefined) {
      // A dead client cannot be reused: close and recreate.
      await this.client.close().catch(() => {})
      signal.throwIfAborted()
      this.client = undefined
      this.onClientStateChange()
    }
    const missing = this.missingWorktree?.(this.currentCwd)
    if (missing !== undefined) {
      throw new BridgeError(
        'ACP_WORKTREE_MISSING',
        `${this.backend.label}: worktree directory "${missing.path}" no longer exists. Restore the worktree or continue in the project directory first.`,
        {
          recoverable: true,
          hint: `Use DSH Forge to restore ${missing.branch === undefined ? 'the worktree' : `worktree "${missing.branch}"`} or continue in the main project.`,
        },
      )
    }
    const maxConcurrentSessions = this.maxConcurrentSessionsLimit()
    if (this.liveClientCount() >= maxConcurrentSessions) {
      throw new BridgeError(
        'ACP_SESSION_LIMIT',
        `The ACP bridge is already running ${String(maxConcurrentSessions)} CLI processes; close another ACP session or raise maxConcurrentSessions`,
      )
    }
    const questions = this.questions
    const diagnosticId = randomUUID().slice(0, 8)
    this.diagnosticId = diagnosticId
    this.fsm.transitionConnection('connecting')
    const tryV2 = this.experimentalAcpV2Enabled() && this.preferV1ForBackend?.() !== true
    let lastNotifiedQuota: AcpQuotaSnapshot | undefined
    const client = createAcpClient({
      backend: toBackendSpec(this.backend, { experimentalAcpV2: tryV2 }),
      experimentalAcpV2: tryV2,
      cwd: this.cwd,
      spawner: this.spawner,
      logger: this.logger,
      traceSetup: (phase, elapsed, error) => {
        const outcome = error === undefined ? 'ok' : isAcpError(error) ? error.code : 'failed'
        this.logger.debug?.(`ACP setup ${diagnosticId} backend=${this.backend.id} phase=${phase} elapsedMs=${elapsed} outcome=${outcome}`)
      },
      ...this.onSessionTitle === undefined ? {} : {
        onSessionTitle: update => this.onSessionTitle?.(update.title),
      },
      ...this.onAuthStatus === undefined ? {} : {
        onAuthStatus: status => {
          this.authStatusValue = status
          this.onAuthStatus?.(status)
        },
      },
      onQuotaStatus: status => {
        lastNotifiedQuota = status
        if (this.onQuotaStatus !== undefined) {
          this.onQuotaStatus(status)
        } else {
          this.notifyStateChange()
        }
      },
      onSessionCost: cost => {
        this.sessionCostValue = cost
        this.notifyStateChange()
      },
      onAvailableCommands: commands => {
        this.receivedLiveCommands = true
        this.lastAvailableCommands = commands
        this.onAvailableCommandsCallback?.(commands)
        this.notifyStateChange()
      },
      onBackgroundEvent: event => this.handleBackgroundEvent(client, event),
      ...(questions === undefined ? {} : {
        askQuestion: (question, signal) => askAcpQuestion(questions, this.agent, this.backend.label, question, signal, error => {
          const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'UNKNOWN'
          if (code !== 'ASK_CANCELLED') this.logger.warn(`ACP question surface declined the request (${code})`)
        }),
      }),
    })
    this.client = client
    this.onClientStateChange()
    try {
      const capabilities = await client.initialize(signal)
      this.onProtocolNegotiated?.(client.protocolVersion)
      this.resolvedDialect = resolveBackendDialect({
        backendId: this.backend.id,
        explicitDialect: this.backend.dialect,
        ...(capabilities.agentInfo === undefined ? {} : { agentInfo: capabilities.agentInfo }),
      })
      if (capabilities.agentInfo !== undefined) {
        this.lastAgentInfo = { name: capabilities.agentInfo.name, version: capabilities.agentInfo.version }
        this.onAgentInfo?.(this.lastAgentInfo)
      }
      this.onImageCapability?.(capabilities.promptCapabilities?.image === true)
      if (capabilities.promptCapabilities !== undefined) {
        this.onPromptCapabilities?.(capabilities.promptCapabilities)
      }
      if (capabilities.authStatus !== undefined) {
        this.authStatusValue = capabilities.authStatus
        this.onAuthStatus?.(capabilities.authStatus)
      }
      if (capabilities.quotaStatus !== undefined && capabilities.quotaStatus !== lastNotifiedQuota) {
        lastNotifiedQuota = capabilities.quotaStatus
        this.onQuotaStatus?.(capabilities.quotaStatus)
      }
      signal.throwIfAborted()
      this.assertAvailable()
      this.fsm.transitionConnection('handshaked')
      this.scheduleIdleRecycle()
      return client
    } catch (error) {
      if (isAcpError(error)) error.diagnosticId ??= diagnosticId
      this.diagnostics?.record({
        backend: this.backend.id,
        sessionId: String(this.sessionId),
        kind: 'error',
        ...(isAcpError(error) && error.phase !== undefined ? { phase: error.phase } : { phase: 'initialize' }),
        code: isAcpError(error) ? error.code : 'ACP_CONNECT_FAILED',
        message: errorMessage(error),
        ...(isAcpError(error) && error.stderrTail !== undefined ? { details: error.stderrTail } : {}),
      })
      await client.close().catch(() => {})
      if (this.client === client) {
        this.client = undefined
        this.fsm.transitionConnection('detached')
      }
      this.onClientStateChange()
      throw error
    }
  }

  private async openSession(client: StdioAcpClient, signal: AbortSignal): Promise<StdioAcpClient> {
    const diagnosticId = this.diagnosticId
    this.clearIdleTimer()
    try {
      const record = this.storage.get(String(this.sessionId))
      const additionalDirectories = resolveWorktreeAdditionalDirectories(this.currentCwd)
      let isBrandNew = false
      if (this.backend.resume === 'auto' && record?.acpSessionId !== undefined && this.acpSessionId !== undefined) {
        try {
          const info = await client.resumeSession({
            sessionId: this.acpSessionId,
            cwd: this.currentCwd,
            ...(additionalDirectories.length === 0 ? {} : { additionalDirectories }),
            signal,
          })
          this.logger.debug?.(`ACP: resumed ${this.backend.label} session ${info.acpSessionId}`)
        } catch (error) {
          if (!isAcpError(error) || error.code !== 'ACP_RESUME_UNAVAILABLE') throw error
          this.lastResetReason = 'resume_unavailable'
          this.fsm.setNotice(
            'resume_fallback',
            `${this.backend.label}: could not resume the previous CLI context; started a fresh session while keeping your selected options.`,
          )
          this.diagnostics?.record({
            backend: this.backend.id,
            sessionId: String(this.sessionId),
            kind: 'reset',
            ...(error.phase === undefined ? {} : { phase: error.phase }),
            code: error.code,
            message: error.message,
          })
          this.logger.warn(
            `ACP: ${this.backend.label} could not resume the previous CLI context (${error.message}); `
            + 'starting a new ACP session — the CLI will not remember earlier turns',
          )
          isBrandNew = Object.keys(this.selectedOptions).length === 0
          await this.createSession(client, signal, additionalDirectories)
        }
      } else {
        isBrandNew = record?.acpSessionId === undefined && Object.keys(this.selectedOptions).length === 0
        await this.createSession(client, signal, additionalDirectories)
      }
      await this.restoreSelectedOptions(client, signal, isBrandNew)
      signal.throwIfAborted()
      this.assertAvailable()
      this.connectionSignal(client)
      this.sessionClient = client
      this.fsm.clearNoticeIf(['idle_recycle', 'cancel_recycle'])
      this.fsm.transitionConnection('session_ready')
      this.notifyStateChange()
      this.scheduleIdleRecycle()
      await this.flushPendingTitle(client)
      return client
    } catch (error) {
      if (isAcpError(error)) error.diagnosticId ??= diagnosticId
      this.diagnostics?.record({
        backend: this.backend.id,
        sessionId: String(this.sessionId),
        kind: 'error',
        ...(isAcpError(error) && error.phase !== undefined ? { phase: error.phase } : { phase: 'session' }),
        code: isAcpError(error) ? error.code : 'ACP_SESSION_ERROR',
        message: errorMessage(error),
      })
      await client.close().catch(() => {})
      if (this.client === client) {
        this.client = undefined
        this.fsm.transitionConnection('detached')
      }
      this.onClientStateChange()
      throw error
    }
  }

  private async restoreSelectedOptions(client: StdioAcpClient, signal: AbortSignal, isBrandNew: boolean): Promise<void> {
    const desired: AcpSelectedOptions = {
      ...this.selectedOptions,
      ...(this.selectedOptions.configOptions === undefined ? {} : { configOptions: { ...this.selectedOptions.configOptions } }),
    }
    if (isBrandNew) {
      const pref = this.cacheStore?.getPreference(this.backend.id)
      if (pref?.model !== undefined && desired.model === undefined) desired.model = pref.model
      if (pref?.thought_level !== undefined && desired.thought_level === undefined) desired.thought_level = pref.thought_level
      if (pref?.mode !== undefined && desired.mode === undefined) desired.mode = pref.mode
      if (pref?.configOptions !== undefined && Object.keys(pref.configOptions).length > 0) {
        desired.configOptions = { ...pref.configOptions, ...(desired.configOptions ?? {}) }
      }
    }
    const nextSelected: AcpSelectedOptions = {
      ...this.selectedOptions,
      ...(this.selectedOptions.configOptions === undefined ? {} : { configOptions: { ...this.selectedOptions.configOptions } }),
    }
    for (const category of ['model', 'thought_level', 'mode'] as const) {
      const target = desired[category]
      if (target === undefined) continue
      const option = client.options.find(candidate => candidate.category === category)
      if (option === undefined || option.mutable === false) continue
      if (!option.options.some(choice => choice.value === target)) continue
      if (option.currentValue !== target) {
        try {
          const updated = await client.selectOption(option, target, signal)
          nextSelected[category] = updated.currentValue
        } catch (error) {
          this.logger.warn(`ACP: could not restore ${category}="${target}" on ${this.backend.label}: ${errorMessage(error)}`)
          this.diagnostics?.record({
            backend: this.backend.id,
            sessionId: String(this.sessionId),
            kind: 'error',
            phase: 'restore_options',
            message: `Failed to restore ${category}=${target}: ${errorMessage(error)}`,
          })
          continue
        }
      } else {
        nextSelected[category] = target
      }
    }

    // Cascade restore extra `configOptions` by `configId` in up to two passes so
    // dependent selectors unlocked by a parent choice (e.g. planner_model -> planner_effort)
    // restore cleanly in order.
    const desiredExtras = desired.configOptions
    if (desiredExtras !== undefined && Object.keys(desiredExtras).length > 0) {
      const restoredExtras: Record<string, string> = { ...(nextSelected.configOptions ?? {}) }
      const applied = new Set<string>()
      for (let pass = 0; pass < 2; pass += 1) {
        let progressed = false
        for (const [configId, target] of Object.entries(desiredExtras)) {
          if (applied.has(configId)) continue
          const option = client.options.find(candidate => candidate.id === configId)
          if (option === undefined || option.mutable === false) continue
          if (option.category === 'model' || option.category === 'mode' || option.category === 'thought_level') {
            applied.add(configId)
            continue
          }
          if (!option.options.some(choice => choice.value === target)) continue
          applied.add(configId)
          progressed = true
          if (option.currentValue !== target) {
            try {
              const updated = await client.selectOptionById(configId, target, signal)
              restoredExtras[configId] = updated.currentValue
            } catch (error) {
              this.logger.warn(`ACP: could not restore config option ${configId}="${target}" on ${this.backend.label}: ${errorMessage(error)}`)
              this.diagnostics?.record({
                backend: this.backend.id,
                sessionId: String(this.sessionId),
                kind: 'error',
                phase: 'restore_options',
                message: `Failed to restore ${configId}=${target}: ${errorMessage(error)}`,
              })
            }
          } else {
            restoredExtras[configId] = target
          }
        }
        if (!progressed) break
      }
      if (Object.keys(restoredExtras).length > 0) nextSelected.configOptions = restoredExtras
    }
    this.selectedOptions = nextSelected
    await this.persistRecord({ lastUsedAt: Date.now() })
  }

  private async createSession(
    client: AcpClient,
    signal: AbortSignal,
    additionalDirectories: readonly string[] = resolveWorktreeAdditionalDirectories(this.currentCwd),
  ): Promise<void> {
    const info = await client.newSession({
      cwd: this.currentCwd,
      ...(additionalDirectories.length === 0 ? {} : { additionalDirectories }),
      signal,
    })
    this.acpSessionId = info.acpSessionId
    this.sessionCostValue = undefined
    await this.persistRecord({ acpSessionId: info.acpSessionId, lastUsedAt: Date.now() })
  }

  private async persistRecord(overrides: {
    acpSessionId?: string
    clearAcpSessionId?: boolean
    paused?: boolean
    lastUsedAt?: number
  } = {}): Promise<void> {
    const id = String(this.sessionId)
    const now = Date.now()
    const existing = this.storage.get(id)
    const nextAcpSessionId = overrides.clearAcpSessionId
      ? undefined
      : overrides.acpSessionId ?? this.acpSessionId ?? existing?.acpSessionId
    const nextPaused = overrides.paused ?? existing?.paused
    const selectedEntries = Object.keys(this.selectedOptions).length > 0
      ? this.selectedOptions
      : existing?.selectedOptions
    const resetReason = this.lastResetReason ?? existing?.lastResetReason
    const agentInfo = this.lastAgentInfo ?? existing?.lastAgentInfo
    const record: AcpSessionRecord = {
      backend: this.backend.id,
      cwd: this.cwd,
      createdAt: existing?.createdAt ?? now,
      lastUsedAt: overrides.lastUsedAt ?? existing?.lastUsedAt ?? now,
      ...(nextAcpSessionId === undefined ? {} : { acpSessionId: nextAcpSessionId }),
      ...(nextPaused === undefined ? {} : { paused: nextPaused }),
      ...(selectedEntries === undefined || Object.keys(selectedEntries).length === 0 ? {} : { selectedOptions: selectedEntries }),
      ...(resetReason === undefined ? {} : { lastResetReason: resetReason }),
      ...(agentInfo === undefined ? {} : { lastAgentInfo: agentInfo }),
    }
    await this.storage.put(id, record)
  }

  private async pump(
    client: AcpClient,
    sessionId: string,
    text: string | readonly AcpPromptBlock[],
    signal: AbortSignal,
    queue: AcpEventQueue,
  ): Promise<void> {
    try {
      for await (const event of client.prompt({ sessionId, text, signal })) {
        switch (event.type) {
          case 'permission':
            void this.handlePermission(client, event, signal)
            break
          case 'tool-update':
            this.handleToolUpdate(event)
            break
          default:
            if (event.type === 'text' || event.type === 'thought') {
              this.fsm.markStreaming()
            } else if (event.type === 'tool-start') {
              this.activeToolTitles.set(event.callId, event.title)
              this.toolStartMeta.set(event.callId, {
                title: event.title,
                ...(event.kind === undefined ? {} : { kind: event.kind }),
                ...(event.rawInput === undefined ? {} : { rawInput: event.rawInput }),
              })
              this.recordObservedFromRawInput(typeof event.rawInput === 'string' ? event.rawInput : undefined)
              const extractedPlan = this.resolvedDialect.extractPlanFromToolCall?.({
                title: event.title,
                ...(event.kind === undefined ? {} : { kind: event.kind }),
                ...(event.rawInput === undefined ? {} : { rawInput: event.rawInput }),
              })
              if (extractedPlan !== undefined && extractedPlan.length > 0) {
                this.lastPlanEntries = extractedPlan
              }
              const bgStart = client.protocolVersion === 2
                ? undefined
                : this.resolvedDialect.observeBackgroundTool?.({
                  phase: 'start',
                  callId: event.callId,
                  title: event.title,
                  ...(event.kind === undefined ? {} : { kind: event.kind }),
                  ...(event.rawInput === undefined ? {} : { rawInput: event.rawInput }),
                })
              if (bgStart !== undefined && bgStart.length > 0) {
                this.applyDialectBackgroundDirectives(bgStart)
              }
              this.fsm.trackToolStart(event.callId)
              this.notifyStateChange()
            } else if (event.type === 'plan') {
              this.lastPlanEntries = normalizePlanEntries(event.entries)
              this.notifyStateChange()
            } else if (event.type === 'usage') {
              this.notifyStateChange()
            }
            if (event.type === 'done' && event.stopReason === 'end_turn') {
              await this.flushAndSettleV1NonDaemonTasks(signal)
            }
            queue.push(event)
            if (event.type === 'done') {
              if (event.stopReason === 'cancelled') {
                this.settleAllV1Tasks('killed', 'ACP turn cancelled')
                this.scheduleCancelRecycle()
              }
              this.markPromptSettled(event.stopReason === 'end_turn', { stopReason: event.stopReason })
            } else if (event.type === 'error') {
              this.diagnostics?.record({
                backend: this.backend.id,
                sessionId: String(this.sessionId),
                kind: 'error',
                code: event.code,
                message: event.message,
              })
              this.markPromptSettled(false, { errorCode: event.code })
            }
            break
        }
      }
    } catch (error) {
      if (isAbortError(error) || signal.aborted) {
        this.settleAllV1Tasks('killed', 'ACP turn cancelled')
        queue.close()
        this.markPromptSettled()
        this.scheduleCancelRecycle()
        return
      }
      const code = isAcpError(error) ? error.code : 'ACP_ERROR'
      this.diagnostics?.record({
        backend: this.backend.id,
        sessionId: String(this.sessionId),
        kind: 'error',
        ...(isAcpError(error) && error.phase !== undefined ? { phase: error.phase } : { phase: 'prompt' }),
        code,
        message: errorMessage(error),
      })
      queue.push({
        type: 'error',
        code,
        message: errorMessage(error),
        ...(isAcpError(error) && error.hint !== undefined ? { hint: error.hint } : {}),
      })
      queue.close()
      this.markPromptSettled(false, { errorCode: code })
      return
    }
    this.markPromptSettled()
  }

  private handleToolUpdate(event: Extract<AcpEvent, { type: 'tool-update' }>): void {
    this.recordObservedFromToolDetails(event.details)
    const startMeta = this.toolStartMeta.get(event.callId)
    const effectiveTitle = event.details?.title ?? startMeta?.title ?? ''
    const effectiveKind = event.details?.kind ?? startMeta?.kind
    const effectiveRawInput = event.details?.rawInput ?? startMeta?.rawInput
    const extractedPlan = effectiveTitle === ''
      ? undefined
      : this.resolvedDialect.extractPlanFromToolCall?.({
        title: effectiveTitle,
        ...(effectiveKind === undefined ? {} : { kind: effectiveKind }),
        ...(effectiveRawInput === undefined ? {} : { rawInput: effectiveRawInput }),
        ...(event.text === undefined ? {} : { text: event.text }),
      })
    if (extractedPlan !== undefined && extractedPlan.length > 0) {
      this.lastPlanEntries = extractedPlan
    }
    if (event.status !== 'completed' && event.status !== 'failed' && event.status !== 'cancelled') {
      if (event.details?.title !== undefined && event.details.title.trim() !== '') {
        this.activeToolTitles.set(event.callId, event.details.title)
        this.notifyStateChange()
      } else if (extractedPlan !== undefined && extractedPlan.length > 0) {
        this.notifyStateChange()
      }
      return
    }
    this.activeToolTitles.delete(event.callId)
    this.toolStartMeta.delete(event.callId)
    if (effectiveTitle !== '' && this.client?.protocolVersion !== 2) {
      const bgDirectives = this.resolvedDialect.observeBackgroundTool?.({
        phase: 'settled',
        callId: event.callId,
        title: effectiveTitle,
        ...(effectiveKind === undefined ? {} : { kind: effectiveKind }),
        ...(effectiveRawInput === undefined ? {} : { rawInput: effectiveRawInput }),
        ...(event.text === undefined ? {} : { text: event.text }),
        ...(event.rawOutput === undefined ? {} : { rawOutput: event.rawOutput }),
        status: event.status,
      })
      if (bgDirectives !== undefined && bgDirectives.length > 0) {
        this.applyDialectBackgroundDirectives(bgDirectives)
      }
    }
    this.fsm.trackToolEnd(event.callId)
    this.notifyStateChange()
    const result = { text: event.text ?? '', ...(event.details === undefined ? {} : { details: event.details }) }
    this.toolResults.set(event.callId, { status: event.status, ...result })
    const pending = this.pendingTools.get(event.callId)
    if (pending === undefined) return
    this.pendingTools.delete(event.callId)
    if (event.status === 'completed') {
      this.toolResults.delete(event.callId)
      pending.resolve(result)
      return
    }
    if (event.status === 'cancelled') {
      this.toolResults.delete(event.callId)
      pending.reject(new BridgeError('ACP_TOOL_FAILED', 'ACP tool was cancelled'))
      return
    }
    if (event.status === 'failed') {
      this.toolResults.delete(event.callId)
      pending.reject(new BridgeError('ACP_TOOL_FAILED', event.text === undefined || event.text === '' ? 'ACP tool failed' : event.text))
    }
  }

  private recordObservedFromToolDetails(details: Extract<AcpEvent, { type: 'tool-update' }>['details']): void {
    if (details === undefined) return
    if (details.locations !== undefined) {
      for (const loc of details.locations) this.recordObservedPath(loc.path)
    }
    if (details.diffs !== undefined) {
      for (const diff of details.diffs) this.recordObservedPath(diff.path)
    }
    if (details.read?.path !== undefined) this.recordObservedPath(details.read.path)
    if (details.search?.paths !== undefined) {
      for (const entry of details.search.paths) this.recordObservedPath(entry)
    }
    this.recordObservedFromRawInput(details.rawInput)
  }

  private recordObservedFromRawInput(rawInput: string | undefined): void {
    const parsed = safeParseJsonRecord(rawInput)
    if (parsed === undefined) return
    for (const key of [
      'path',
      'file_path',
      'filePath',
      'target_file',
      'targetFile',
      'TargetFile',
      'AbsolutePath',
      'absolutePath',
      'file',
      'filename',
      'Path',
    ] as const) {
      const value = parsed[key]
      if (typeof value === 'string') this.recordObservedPath(value)
    }
    for (const key of ['paths', 'file_paths', 'TargetFiles'] as const) {
      const value = parsed[key]
      if (Array.isArray(value)) {
        for (const item of value) {
          if (typeof item === 'string') this.recordObservedPath(item)
        }
      }
    }
  }

  private recordObservedPath(rawPath: string | undefined): void {
    if (rawPath === undefined) return
    const trimmed = rawPath.trim()
    if (trimmed === '') return
    const fromUri = parseFileUri(trimmed)
    let candidate = fromUri?.path ?? trimmed
    if (fromUri === undefined && /^[A-Za-z][A-Za-z\d+.-]*:/u.test(candidate) && !/^[A-Za-z]:[/\\]/u.test(candidate)) {
      return
    }
    if (!isAbsoluteLocalPath(candidate)) {
      if (this.currentCwd === '') return
      candidate = resolvePath(this.currentCwd, candidate)
    }
    if (this.observedToolPaths.has(candidate)) {
      this.observedToolPaths.delete(candidate)
    } else if (this.observedToolPaths.size >= 512) {
      const oldest = this.observedToolPaths.values().next().value
      if (oldest !== undefined) this.observedToolPaths.delete(oldest)
    }
    this.observedToolPaths.add(candidate)
  }

  private async handlePermission(
    client: AcpClient,
    event: Extract<AcpEvent, { type: 'permission' }>,
    signal: AbortSignal,
  ): Promise<void> {
    const requestSignal = AbortSignal.any([signal, event.signal])
    if (requestSignal.aborted) return
    const summary = formatPermissionSummary({
      backendLabel: this.backend.label,
      title: event.title,
      ...(event.kind === undefined ? {} : { kind: event.kind }),
      ...(event.description === undefined ? {} : { description: event.description }),
    })
    let outcome: DshApprovalOutcome
    if (this.approval === undefined) {
      outcome = 'unavailable'
      this.logger.warn('ACP: no approval service is available; denying the permission request (fail-closed)')
    } else {
      try {
        outcome = await this.approval.request({
          agent: this.agent,
          toolName: event.title,
          ...event.callId === undefined ? {} : { callId: event.callId as unknown as ToolCallId },
          reason: summary.en,
          displayReason: summary,
          signal: requestSignal,
        })
      } catch (error) {
        if (!requestSignal.aborted) {
          this.logger.warn(`ACP: approval.request failed; denying the permission request (fail-closed): ${errorMessage(error)}`)
        }
        outcome = 'unavailable'
      }
    }
    if (requestSignal.aborted) return
    const decision = decideForApproval(outcome, event.options as readonly AcpPermissionOption[], message => {
      this.logger.warn(`ACP: ${message}`)
      this.fsm.setNotice('permission_downgraded', message)
      this.diagnostics?.record({
        backend: this.backend.id,
        sessionId: String(this.sessionId),
        kind: 'permission_downgrade',
        message,
      })
      this.notifyStateChange()
    })
    client.respondPermission(event.requestId, decision)
    if (outcome === 'cancelled') {
      this.cancelled = true
      this.fsm.markCancelling()
      this.promptAbort?.abort(new Error('ACP permission cancelled by the user'))
      this.settlePendingTools(new BridgeError('ACP_TOOL_FAILED', 'ACP permission cancelled by the user'))
    }
  }

  private maybeConclude(exec: ToolRunContext): void {
    if (!this.promptEndedNormally) return
    if (this.pendingTools.size > 0) return
    const queue = this.streamQueue
    if (queue !== undefined && queue.hasPendingVisible()) return
    try {
      exec.concludeTurn()
      this.logger.debug?.('ACP: concluded the turn after the final mirrored tool settled')
    } catch (error) {
      this.logger.debug?.(`ACP: concludeTurn rejected: ${errorMessage(error)}`)
    }
  }

  private markPromptSettled(
    endedNormally = false,
    meta?: { readonly stopReason?: string; readonly errorCode?: string },
  ): void {
    if (this.promptSettled) return
    const forceQuotaRefresh = meta?.errorCode === 'ACP_QUOTA_EXCEEDED'
    const shouldRefreshQuota = !this.disposed
      && !this.cancelled
      && (endedNormally || meta?.stopReason === 'max_tokens' || forceQuotaRefresh)
    this.promptSettled = true
    this.promptEndedNormally = endedNormally
    this.activeToolTitles.clear()
    this.fsm.endTurn()
    this.streamQueue?.close()
    this.settlePendingTools(new BridgeError('ACP_TOOL_FAILED', 'ACP prompt settled before the tool returned a result'))
    this.notifyStateChange()
    if (shouldRefreshQuota) {
      queueMicrotask(() => {
        if (!this.disposed) this.onTurnSettled?.({ forceQuotaRefresh })
      })
    }
    if (this.pendingCwdChange !== undefined) {
      const target = this.pendingCwdChange
      this.pendingCwdChange = undefined
      queueMicrotask(() => { void this.syncWorkingDirectory(target) })
      return
    }
    if (this.pendingWorktreeRestore) {
      this.pendingWorktreeRestore = false
      queueMicrotask(() => { void this.handleWorktreeRestored() })
      return
    }
    this.scheduleIdleRecycle()
  }

  private settlePendingTools(error: unknown): void {
    const pending = [...this.pendingTools.values()]
    this.pendingTools.clear()
    for (const entry of pending) entry.reject(error)
  }

  private handleBackgroundEvent(client: StdioAcpClient, event: AcpBackgroundEvent): void {
    if (this.client !== client && event.type !== 'settled') return
    this.jobBridge.syncEvent(event, async (target) => {
      if (this.client !== client || !client.connected) return
      const acpSessionId = this.acpSessionId ?? client.acpSessionId
      if (acpSessionId === undefined || acpSessionId === '') return
      if (target.kind === 'terminal') {
        await client.cancelTerminal({ sessionId: acpSessionId, terminalId: target.id })
      } else if (target.kind === 'tool_call') {
        await client.cancelToolCall({ sessionId: acpSessionId, toolCallId: target.id })
      }
    })
  }

  private applyDialectBackgroundDirectives(directives: readonly DialectBackgroundDirective[]): void {
    for (const directive of directives) {
      switch (directive.action) {
        case 'started': {
          const jobKey = `v1:${directive.taskId}`
          const isDaemon = directive.isDaemon === true
          const canTailLog = directive.logFilePath !== undefined
            && isAllowedTaskLogPath(directive.logFilePath, this.taskLogAllowedRoots)
          const hasTruncatedPreview = directive.initialOutput !== undefined
            && /^<truncated \d+ lines>\r?\n/i.test(directive.initialOutput)
          const initialOutput = canTailLog && hasTruncatedPreview
            ? undefined
            : directive.initialOutput
          this.v1BackgroundTasks.set(directive.taskId, {
            jobKey,
            kind: directive.kind,
            isDaemon,
            ...(directive.logFilePath === undefined ? {} : { logFilePath: directive.logFilePath }),
          })
          this.jobBridge.syncEvent({
            type: 'started',
            key: jobKey,
            kind: directive.kind,
            id: directive.taskId,
            label: directive.label,
            ...(directive.cwd === undefined ? {} : { cwd: directive.cwd }),
            cancellable: true,
            ...(initialOutput === undefined ? {} : { initialOutput }),
          }, () => this.cancelV1BackgroundTask(directive.taskId))
          if (directive.logFilePath !== undefined) {
            this.logTailer.start(
              jobKey,
              directive.logFilePath,
              (chunk) => {
                this.jobBridge.syncEvent({
                  type: 'output',
                  key: jobKey,
                  text: chunk,
                  channel: directive.kind === 'terminal' ? 'stdout' : 'log',
                })
              },
              initialOutput === undefined ? 0 : { dedupePrefix: initialOutput },
            )
          }
          break
        }
        case 'updated': {
          const tracked = this.v1BackgroundTasks.get(directive.taskId)
          if (tracked === undefined) break
          if (directive.label !== undefined || directive.progress !== undefined) {
            this.jobBridge.syncEvent({
              type: 'updated',
              key: tracked.jobKey,
              ...(directive.label === undefined ? {} : { label: directive.label }),
              ...(directive.progress === undefined ? {} : { progress: directive.progress }),
            })
          }
          if (directive.output !== undefined && directive.output !== '') {
            this.jobBridge.syncEvent({
              type: 'output',
              key: tracked.jobKey,
              text: directive.output,
              channel: tracked.kind === 'terminal' ? 'stdout' : 'log',
            })
          }
          break
        }
        case 'settled': {
          const tracked = this.v1BackgroundTasks.get(directive.taskId)
          if (tracked === undefined) break
          this.v1BackgroundTasks.delete(directive.taskId)
          this.logTailer.stop(tracked.jobKey)
          this.jobBridge.syncEvent({
            type: 'settled',
            key: tracked.jobKey,
            status: directive.status,
            ...(directive.detail === undefined ? {} : { detail: directive.detail }),
          })
          break
        }
        case 'reconcile_active': {
          const active = new Set(directive.activeTaskIds)
          for (const [taskId, tracked] of [...this.v1BackgroundTasks.entries()]) {
            if (active.has(taskId)) continue
            this.v1BackgroundTasks.delete(taskId)
            this.logTailer.stop(tracked.jobKey)
            this.jobBridge.syncEvent({
              type: 'settled',
              key: tracked.jobKey,
              status: 'completed',
              detail: 'finished',
            })
          }
          break
        }
      }
    }
  }

  private cancelV1BackgroundTask(taskId: string): Promise<void> | void {
    const tracked = this.v1BackgroundTasks.get(taskId)
    if (tracked === undefined) return
    if (this.promptOpen && !this.cancelled && !this.disposed && this.closingClient === undefined) {
      throw new Error(
        `${this.backend.label} (ACP v1) cannot stop an individual background task mid-turn without cancelling the turn. Stop the turn or ask the agent to cancel it via manage_task.`,
      )
    }
    this.logTailer.stop(tracked.jobKey)
    this.v1BackgroundTasks.delete(taskId)
    // ACP v1 offers no per-task kill RPC: when idle between turns (e.g. a
    // lingering IsDaemon dev server), shutting down the CLI process terminates
    // the entire session's background process tree (settling all live v1 jobs)
    // while preserving the persisted `acpSessionId` for transparent `session/load`.
    return this.shutdownClient()
  }

  private async flushAndSettleV1NonDaemonTasks(signal?: AbortSignal): Promise<void> {
    if (this.v1BackgroundTasks.size === 0 || this.client?.protocolVersion === 2) return
    const nonDaemons = [...this.v1BackgroundTasks.entries()].filter(([, entry]) => !entry.isDaemon)
    if (nonDaemons.length === 0) return
    await Promise.allSettled(
      nonDaemons.map(([, entry]) => this.logTailer.flush(entry.jobKey, signal === undefined ? undefined : { signal })),
    )
    for (const [taskId, entry] of nonDaemons) {
      if (!this.v1BackgroundTasks.has(taskId)) continue
      this.v1BackgroundTasks.delete(taskId)
      this.logTailer.stop(entry.jobKey)
      this.jobBridge.syncEvent({
        type: 'settled',
        key: entry.jobKey,
        status: 'completed',
      })
    }
  }

  private settleAllV1Tasks(status: 'killed' | 'failed', detail: string): void {
    if (this.v1BackgroundTasks.size === 0) return
    for (const [taskId, entry] of [...this.v1BackgroundTasks.entries()]) {
      this.v1BackgroundTasks.delete(taskId)
      this.logTailer.stop(entry.jobKey)
      this.jobBridge.syncEvent({
        type: 'settled',
        key: entry.jobKey,
        status,
        detail,
      })
    }
  }

  /**
   * Recycle the CLI shortly after a cancelled prompt ONLY when the resolved
   * dialect declares the post-cancel wedge quirk (e.g. `codex-acp`).
   */
  private scheduleCancelRecycle(): void {
    this.clearRecycleTimer()
    if (this.disposed || this.jobBridge.hasActiveJobs) return
    const version = this.lastAgentInfo?.version
    if (!shouldRecycleAfterCancel(this.resolvedDialect, version)) return
    const gen = this.fsm.connectionGen
    this.recycleTimer = setTimeout(() => {
      this.recycleTimer = undefined
      if (this.disposed || !this.promptSettled || this.jobBridge.hasActiveJobs || this.fsm.connectionGen !== gen) return
      this.fsm.setNotice('cancel_recycle', `${this.backend.label}: restarted after cancellation for stability; options are preserved.`)
      this.diagnostics?.record({
        backend: this.backend.id,
        sessionId: String(this.sessionId),
        kind: 'recycle',
        message: `Recycled ${this.backend.label} (${version ?? 'unknown'}) after session/cancel`,
      })
      this.logger.debug?.(`ACP: recycling ${this.backend.label} after a cancelled prompt`)
      void this.shutdownClient()
    }, 250)
    this.recycleTimer.unref?.()
  }

  private clearRecycleTimer(): void {
    if (this.recycleTimer !== undefined) {
      clearTimeout(this.recycleTimer)
      this.recycleTimer = undefined
    }
  }

  private scheduleIdleRecycle(): void {
    this.clearIdleTimer()
    if (this.disposed || this.jobBridge.hasActiveJobs) return
    const idleMs = this.backend.idleTimeoutMs
    if (!Number.isFinite(idleMs) || idleMs <= 0) return
    const gen = this.fsm.connectionGen
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      if (this.disposed || !this.promptSettled || this.jobBridge.hasActiveJobs || this.fsm.connectionGen !== gen) return
      // Routine idle process reclamation is lossless and transparent (options and
      // acpSessionId are persisted and restored automatically on next use, while
      // the header pill reflects Idle). Record to diagnostics without raising a
      // persistent composer dock banner.
      this.diagnostics?.record({
        backend: this.backend.id,
        sessionId: String(this.sessionId),
        kind: 'recycle',
        message: `Recycled idle ${this.backend.label} process after ${String(idleMs)}ms`,
      })
      this.logger.debug?.(`ACP: recycling idle ${this.backend.label} process after ${String(idleMs)}ms`)
      void this.shutdownClient()
    }, idleMs)
    this.idleTimer.unref?.()
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
  }

  private requireAcpSessionId(): string {
    if (this.acpSessionId === undefined || this.acpSessionId === '') {
      throw new BridgeError('ACP_NO_SESSION', 'ACP session has not been created yet')
    }
    return this.acpSessionId
  }

  private async persistUsage(): Promise<void> {
    if (this.storage.get(String(this.sessionId)) === undefined && this.acpSessionId === undefined) return
    await this.persistRecord({ lastUsedAt: Date.now() })
  }
}

function toTokenUsage(event: Extract<AcpEvent, { type: 'usage' }>): TokenUsage | undefined {
  const inputTokens = event.inputTokens ?? 0
  const outputTokens = event.outputTokens ?? 0
  if (inputTokens === 0 && outputTokens === 0 && event.totalTokens === undefined) return undefined
  return {
    inputTokens,
    outputTokens,
    ...event.totalTokens === undefined ? {} : { totalTokens: event.totalTokens },
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Cancel a consumer's wait without aborting the shared connection. */
function waitFor<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    void pending.then(
      value => { signal.removeEventListener('abort', abort); resolve(value) },
      error => { signal.removeEventListener('abort', abort); reject(error) },
    )
    if (signal.aborted) abort()
  })
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}
