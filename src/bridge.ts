/**
 * `AcpBridgeService` — the Host-side composition root.
 *
 * Owns the provider adapter, the `acp_tool` reflection tool, the `acp` session
 * projection, backend presets, per-session bindings, and the storage mapping.
 * Every lifecycle hook here is deliberately thin; the state machines live in
 * `bindings.ts` / `src/acp/`.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision, SessionStartSource } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type { SessionTitleService, SessionTitleSnapshot } from '@deepseek-ai/dsh-session-title'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval/types'
import type {} from '@deepseek-ai/dsh-workspace'
import { createDshProcessSpawner } from './acp/dsh-spawner'
import { createAcpClient } from './acp/client'
import type { AcpAvailableCommand, AcpLogger, AcpProcessSpawner, AcpProtocolVersion, AcpQuotaSnapshot } from './acp/types'
import { normalizeIconKey } from './acp/presets'
import { BackendCommandRegistrar } from './backend-commands'
import type { ResolvedBackendCommand } from './backend-commands'
import { ExecutableResolver } from './backends/executable-resolver'
import { resolveBackendDialect } from './backends/registry'
import type { PlatformProbeCandidates } from './backends/types'
import { SessionDiagnostics, buildDiagnosticReport } from './bridge/diagnostics'
import type { AcpStepInput, AdapterBridge } from './adapter'
import { AcpLlmAdapter } from './adapter'
import {
  backendMissingWarning,
  formatStatusSnapshot,
  formatUsageReport,
  probeBackend,
  statusView,
} from './backend-guidance'
import type {
  BackendAuthStatus,
  BackendReadiness,
  BackendStatusSnapshot,
  ExecutableProbeLike,
  GuidanceBackend,
} from './backend-guidance'
import type { ApprovalFace, AcpSessionBinding } from './bindings'
import { AcpSessionBinding as Binding } from './bindings'
import { describeEmptyBackends, toBackendSpec } from './config'
import type { ResolvedBackend, ResolvedConfig, SidebarIconPlacement } from './config'
import { BridgeError } from './errors'
import type { JobsRegistryFace } from './jobs'
import { AcpPresetRegistrar } from './presets'
import type { AgentPresetRegistryLike } from './presets'
import { createAcpProjectionDefinition } from './projections'
import type { AcpProjectionState } from './projections'
import type { AcpToolArguments, AcpToolResult } from './tools'
import { createAcpTool } from './tools'
import { AcpCacheStore, AcpSessionStore } from './storage'
import type { StorageDomainFacility } from './storage'
import type { QuestionsFace } from './questions'
import type { AttachmentFace } from './attachments'
import { registerAcpCommands } from './commands'
import { normalizePresetLocale } from './shared/preset-descriptions'
import type { PresetLocale } from './shared/preset-descriptions'
import { parseAgentsWorktreePath } from './shared/file-links'
import { mergeQuotaSnapshots } from './shared/quota-model'
import {
  directoryExists,
  inspectLinkedWorktree,
  isWithinDirectory,
  parseCreatedWorktreeProjection,
  parseForgeWorktreeRecord,
} from './worktree'
import type { SessionWorktreeRecord } from './worktree'

const QUOTA_PROBE_THROTTLE_MS = 60_000

/** Optional DSH `settings` service face (used to inspect active locale preference). */
interface SettingsServiceFace {
  describe?(): ReadonlyArray<{ readonly ns: string; readonly value?: unknown }>
}

/** Working-directory service face. */
interface WorkingDirectoryFace {
  get?(session: Agent['session']): string
  ensure(agent: Agent, signal?: AbortSignal): Promise<string>
}

/** Agent registry face. */
interface AgentRegistryFace {
  list(): Agent[]
  get(id: SessionId): Agent | undefined
}

/** Default-model service face (`dsh-agent-default-model`). */
interface AgentDefaultModelFace {
  currentSelection?(): { provider: string; model: string; reasoningEffort?: string } | undefined
}

/** Session-projection registry face. */
interface SessionProjectionFace {
  register(definition: ReturnType<typeof createAcpProjectionDefinition>): Promise<ProjectionHandle<AcpProjectionState>>
  snapshot?(session: Agent['session'], keys?: readonly string[]): { readonly values?: Record<string, unknown> }
}

/** Subprocess face. */
interface SubprocessFace extends ExecutableProbeLike {
  spawn: Parameters<typeof createDshProcessSpawner>[0]['spawn']
}

/** The bridge service, one per plugin instance. */
export class AcpBridgeService implements AdapterBridge {
  readonly providerName = 'ACP bridge'
  readonly adapter: AcpLlmAdapter
  readonly acpTool: ToolDefinition

  private readonly ctx: Context
  private config: ResolvedConfig
  private readonly logger: AcpLogger
  private backends: readonly ResolvedBackend[]
  private readonly backendById = new Map<string, ResolvedBackend>()
  private readonly backendByPreset = new Map<string, ResolvedBackend>()
  private readonly imageCapabilities = new Map<string, boolean>()
  private readonly promptCapabilities = new Map<string, { image: boolean; embeddedContext: boolean }>()
  private readonly bindings = new Map<string, AcpSessionBinding>()
  private readonly backendCommands = new Map<string, BackendCommandRegistrar>()
  private readonly restrictions = new Map<string, () => void>()
  private readonly attaching = new Map<string, Promise<void>>()
  private readonly interrupting = new Set<string>()
  private readonly scheduledSteering = new Set<string>()
  private readonly steps = new WeakMap<AbortSignal, AcpStepInput & { sessionId: SessionId }>()
  private readonly storage: AcpSessionStore
  private readonly cache: AcpCacheStore
  private readonly diagnostics = new SessionDiagnostics(50)
  private readonly subprocess: SubprocessFace | undefined
  private resolver: ExecutableResolver | undefined
  private spawner: AcpProcessSpawner
  private readonly delegatingSpawner: AcpProcessSpawner
  private agentPresets: AgentPresetRegistryLike | undefined
  private readonly agents: AgentRegistryFace | undefined
  private readonly approval: ApprovalFace | undefined
  private readonly workingDirectory: WorkingDirectoryFace | undefined
  private readonly landingClient = new AbortController()
  private readonly readiness = new Map<string, BackendReadiness>()
  private readonly authStatuses = new Map<string, BackendAuthStatus>()
  private readonly quotaStatuses = new Map<string, AcpQuotaSnapshot>()
  private readonly quotaProbeInFlight = new Map<string, {
    readonly signature: string
    readonly controller: AbortController
    readonly task: Promise<AcpQuotaSnapshot | undefined>
  }>()
  private readonly lastQuotaProbeAt = new Map<string, number>()
  private readonly agentVersions = new Map<string, string>()
  private readonly negotiatedV1Fingerprints = new Map<string, string>()
  private readonly appliedTitles = new Map<string, { title: string; eventSeq: number }>()
  private readonly applyingBackendTitle = new Set<string>()
  private presetRegistrar: AcpPresetRegistrar | undefined
  private presetRegistrationDeferred = false
  private presetSyncTail: Promise<void> = Promise.resolve()
  private reconfigureTail: Promise<void> = Promise.resolve()
  private lastPresetLocale: PresetLocale | undefined
  private projectionHandle: ProjectionHandle<AcpProjectionState> | undefined
  private started = false
  private disposed = false

  constructor(ctx: Context, config: ResolvedConfig) {
    this.ctx = ctx
    this.config = config
    this.backends = config.backends
    this.logger = {
      debug: (message, ...args) => {
        if (this.config.debug) ctx.logger.debug(message, ...args)
      },
      warn: (message, ...args) => ctx.logger.warn(message, ...args),
      error: (message, ...args) => ctx.logger.error(message, ...args),
    }
    for (const backend of config.backends) {
      this.backendById.set(backend.id, backend)
      this.backendByPreset.set(backend.presetId, backend)
    }
    const subprocess = ctx.get('subprocess', false) as SubprocessFace | undefined
    this.subprocess = subprocess
    const storageDomain = ctx.get('storageDomain', false) as StorageDomainFacility | undefined
    if (subprocess === undefined) {
      this.spawner = unavailableSpawner()
    } else {
      this.resolver = new ExecutableResolver({
        probe: subprocess,
        logger: this.logger,
        shellPathProbe: config.shellPathProbe,
      })
      this.spawner = this.resolver.wrapSpawner(
        createDshProcessSpawner(subprocess, {
          systemProxyFallback: () => this.config.systemProxyFallback,
        }),
        command => this.probeCandidatesForCommand(command),
      )
    }
    this.delegatingSpawner = {
      spawn: spec => this.spawner.spawn(spec),
      resolveExecutable: (command, env, signal) => this.spawner.resolveExecutable(command, env, signal),
    }
    this.storage = new AcpSessionStore(storageDomain, this.logger)
    this.cache = new AcpCacheStore(storageDomain, this.logger)
    this.agentPresets = ctx.get('agentPresets', false) as AgentPresetRegistryLike | undefined
    this.agents = ctx.get('agents', false) as AgentRegistryFace | undefined
    this.approval = ctx.get('approval', false) as ApprovalFace | undefined
    this.workingDirectory = ctx.get('workingDirectory', false) as WorkingDirectoryFace | undefined
    this.adapter = new AcpLlmAdapter(this)
    this.acpTool = createAcpTool({
      completeTool: input => this.completeTool(input),
    })
  }

  /** Diagnostics: how many bindings currently hold a live CLI process. */
  get liveClientCount(): number {
    let count = 0
    for (const binding of this.bindings.values()) if (binding.hasLiveClient) count += 1
    return count
  }

  /** Diagnostics: known backends. */
  get knownBackends(): readonly ResolvedBackend[] {
    return this.backends
  }

  get cacheStore(): AcpCacheStore {
    return this.cache
  }

  get catalogCacheTtlMs(): number {
    return this.config.catalogCacheTtlMs
  }

  get sidebarIconPlacement(): SidebarIconPlacement {
    return this.config.sidebarIconPlacement
  }

  /** Effective agent-scoped backend slash command mappings for one session. */
  resolvedBackendCommands(sessionId: SessionId): readonly ResolvedBackendCommand[] {
    return this.backendCommands.get(String(sessionId))?.resolvedCommands ?? []
  }

  get diagnosticsLog(): SessionDiagnostics {
    return this.diagnostics
  }

  readinessFingerprint(backendId: string): string {
    return this.readiness.get(backendId)?.fingerprint ?? this.backendById.get(backendId)?.command ?? backendId
  }

  promptCapabilitiesFor(backendId: string): { image: boolean; embeddedContext: boolean } | undefined {
    return this.promptCapabilities.get(backendId) ?? this.cache.getPromptCapabilities(backendId)
  }

  diagnosticsReport(sessionId?: string): string {
    const backends = this.backends.map(backend => {
      const r = this.readiness.get(backend.id)
      const auth = this.authStatuses.get(backend.id)
      return {
        id: backend.id,
        label: backend.label,
        command: backend.command,
        ...(r?.resolvedPath === undefined ? {} : { resolvedPath: r.resolvedPath }),
        ...(r?.source === undefined ? {} : { source: r.source }),
        ...(r?.fingerprint === undefined ? {} : { fingerprint: r.fingerprint }),
        available: r?.status === 'ready',
        ...(auth === undefined ? {} : { authenticated: auth.state === 'authenticated' || auth.state === 'not_required' }),
        ...(r?.error === undefined ? {} : { summary: r.error }),
      }
    })
    const sessions = [...this.bindings.values()]
      .filter(b => sessionId === undefined || String(b.sessionId) === sessionId)
      .map(binding => {
        const snap = binding.sessionSnapshot()
        return {
          sessionId: snap.sessionId,
          backend: snap.backend,
          cwd: snap.cwd,
          ...(snap.processId === undefined ? {} : { processId: snap.processId }),
          ...(snap.acpSessionId === undefined ? {} : { acpSessionId: snap.acpSessionId }),
          fsm: snap.fsm,
          selectedOptions: snap.selectedOptions,
        }
      })
    return buildDiagnosticReport({
      backends,
      sessions,
      entries: this.diagnostics.recent(sessionId, 50),
    })
  }

  private probeCandidatesForCommand(command: string): PlatformProbeCandidates | undefined {
    return this.backends.find(backend => backend.command === command)?.probeCandidates
  }

  /** Executable readiness for one backend, when it has been probed. */
  readinessFor(backendId: string): BackendReadiness | undefined {
    return this.readiness.get(backendId)
  }

  /** Re-resolve every enabled backend executable (no CLI handshake). */
  async refreshReadiness(): Promise<void> {
    this.resolver?.invalidate()
    this.negotiatedV1Fingerprints.clear()
    const probe = this.ctx.get('subprocess', false) as ExecutableProbeLike | undefined
    const results = await Promise.all(this.backends.map(async (backend) => {
      if (this.resolver === undefined || probe === undefined) {
        const readiness = await probeBackend(probe, backend, { env: backend.env })
        return [backend.id, readiness] as const
      }
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(new Error('probe timed out')), 5_000)
      timer.unref?.()
      try {
        const info = await this.resolver.resolve(backend.command, {
          env: backend.env,
          candidates: backend.probeCandidates,
          signal: controller.signal,
          forceRefresh: true,
        })
        return [backend.id, {
          status: 'ready' as const,
          resolvedPath: info.resolvedPath,
          source: info.source,
          fingerprint: info.fingerprint,
          checkedAt: info.checkedAt,
        }] as const
      } catch (error) {
        return [backend.id, {
          status: (controller.signal.aborted ? 'error' : 'missing') as 'error' | 'missing',
          error: message(error),
          checkedAt: Date.now(),
        }] as const
      } finally {
        clearTimeout(timer)
      }
    }))
    for (const [id, readiness] of results) {
      const prevFingerprint = this.readiness.get(id)?.fingerprint
      this.readiness.set(id, readiness)
      if ((prevFingerprint !== undefined && prevFingerprint !== readiness.fingerprint) || readiness.status === 'missing') {
        this.invalidateBackendQuota(id, true)
      }
      if (prevFingerprint !== undefined && prevFingerprint !== readiness.fingerprint) {
        void this.cache.invalidateBackend(id)
      }
      const backend = this.backendById.get(id)
      if (backend === undefined) continue
      if (readiness.status === 'ready') {
        this.logger.debug?.(`acp-bridge: backend ${id} resolved to ${readiness.resolvedPath ?? backend.command}${readiness.source === undefined ? '' : ` (${readiness.source})`}`)
      } else {
        this.logger.warn(backendMissingWarning(backend, readiness))
      }
    }
  }

  /** Current status snapshot consumed by `/acp-status` and the Settings row. */
  statusSnapshot(): BackendStatusSnapshot {
    const checkedAt = Math.max(0, ...[...this.readiness.values()].map(item => item.checkedAt))
    return {
      checkedAt,
      sidebarIconPlacement: this.config.sidebarIconPlacement,
      backends: this.backends.map(backend => statusView(
        backend as GuidanceBackend,
        this.readiness.get(backend.id),
        this.authStatuses.get(backend.id),
        this.agentVersions.get(backend.id),
        this.quotaStatuses.get(backend.id),
      )),
    }
  }

  /** Human-readable `/acp-status` output. */
  formatStatus(): string {
    return formatStatusSnapshot(this.statusSnapshot())
  }

  /** Cached account quota snapshot for one backend, when known. */
  quotaFor(backendId: string): AcpQuotaSnapshot | undefined {
    return this.quotaStatuses.get(backendId)
  }

  private notifyBackendQuotaUpdated(backendId: string): void {
    for (const binding of this.bindings.values()) {
      if (binding.backend.id === backendId) {
        binding.notifyQuotaUpdated()
      }
    }
  }

  private invalidateBackendQuota(backendId: string, notifyBindings: boolean): void {
    this.agentVersions.delete(backendId)
    const hadQuota = this.quotaStatuses.delete(backendId)
    this.lastQuotaProbeAt.delete(backendId)
    const inFlight = this.quotaProbeInFlight.get(backendId)
    if (inFlight !== undefined) {
      this.quotaProbeInFlight.delete(backendId)
      inFlight.controller.abort(new Error('backend quota invalidated'))
    }
    if (notifyBindings && hadQuota) {
      this.notifyBackendQuotaUpdated(backendId)
    }
  }

  /** Merge and broadcast an account quota snapshot for `backendId`. */
  recordQuotaStatus(backendId: string, snapshot: AcpQuotaSnapshot): AcpQuotaSnapshot {
    const previous = this.quotaStatuses.get(backendId)
    const merged = mergeQuotaSnapshots(previous, snapshot)
    if (merged === previous) return merged
    this.quotaStatuses.set(backendId, merged)
    this.notifyBackendQuotaUpdated(backendId)
    return merged
  }

  /**
   * Refresh plan quota for one backend via live ACP `quota/status` when
   * advertised, falling back to the dialect's bounded `probeQuota` hook.
   */
  async refreshQuota(
    backendId: string,
    options?: { readonly force?: boolean; readonly cwd?: string; readonly signal?: AbortSignal },
  ): Promise<AcpQuotaSnapshot | undefined> {
    if (this.disposed) return undefined
    const backend = this.backendById.get(backendId)
    if (backend === undefined) return undefined
    if (this.landingClient.signal.aborted || options?.signal?.aborted) {
      return this.quotaStatuses.get(backendId)
    }

    const existing = this.quotaStatuses.get(backendId)
    const lastProbe = this.lastQuotaProbeAt.get(backendId) ?? 0
    if (options?.force !== true && Date.now() - lastProbe < QUOTA_PROBE_THROTTLE_MS) {
      return existing
    }

    const effectiveSignal = options?.signal === undefined
      ? this.landingClient.signal
      : AbortSignal.any([this.landingClient.signal, options.signal])

    for (const binding of this.bindings.values()) {
      if (binding.backend.id === backendId && binding.supportsQuotaStatus) {
        const liveQuota = await binding.refreshClientQuota(effectiveSignal)
        if (!effectiveSignal.aborted) {
          this.lastQuotaProbeAt.set(backendId, Date.now())
        }
        if (liveQuota !== undefined) {
          return this.quotaStatuses.get(backendId) === liveQuota
            ? liveQuota
            : this.recordQuotaStatus(backendId, liveQuota)
        }
        break
      }
    }

    if (existing?.source === 'protocol') {
      return existing
    }
    const readiness = this.readiness.get(backendId)
    if (readiness?.status === 'missing') {
      return existing
    }
    const dialect = resolveBackendDialect({
      backendId: backend.id,
      explicitDialect: backend.dialect,
    })
    if (dialect.probeQuota === undefined) {
      return existing
    }

    const expectedSignature = backendQuotaSignature(backend)
    let entry = this.quotaProbeInFlight.get(backendId)
    if (entry !== undefined && entry.signature !== expectedSignature) {
      this.quotaProbeInFlight.delete(backendId)
      entry.controller.abort(new Error('backend configuration changed'))
      entry = undefined
    }
    if (entry === undefined) {
      const probeController = new AbortController()
      const probeSignal = AbortSignal.any([this.landingClient.signal, probeController.signal])
      const knownVersion = this.agentVersions.get(backendId)
        ?? [...this.bindings.values()].find(b => b.backend.id === backendId && b.agentInfo?.version !== undefined)?.agentInfo?.version
      const isCurrentBackend = (): boolean => {
        if (probeSignal.aborted || this.disposed) return false
        const current = this.backendById.get(backendId)
        return current !== undefined && backendQuotaSignature(current) === expectedSignature
      }
      const task = (async (): Promise<AcpQuotaSnapshot | undefined> => {
        try {
          const probed = await dialect.probeQuota!({
            backendId: backend.id,
            command: backend.command,
            ...(readiness?.resolvedPath === undefined ? {} : { resolvedPath: readiness.resolvedPath }),
            ...(knownVersion === undefined ? {} : { version: knownVersion }),
            env: backend.env,
            cwd: options?.cwd !== undefined && options.cwd.trim() !== '' && directoryExists(options.cwd)
              ? options.cwd
              : process.cwd(),
            spawner: this.delegatingSpawner,
            signal: probeSignal,
            logger: this.logger,
          })
          if (isCurrentBackend()) {
            this.lastQuotaProbeAt.set(backendId, Date.now())
            if (probed !== undefined) {
              return this.recordQuotaStatus(backendId, probed)
            }
          }
          return this.quotaStatuses.get(backendId)
        } catch (error) {
          if (isCurrentBackend()) {
            this.lastQuotaProbeAt.set(backendId, Date.now())
          }
          this.logger.debug?.(`acp-bridge: quota probe failed for ${backendId}: ${message(error)}`)
          return this.quotaStatuses.get(backendId)
        } finally {
          if (this.quotaProbeInFlight.get(backendId)?.controller === probeController) {
            this.quotaProbeInFlight.delete(backendId)
          }
        }
      })()
      entry = { signature: expectedSignature, controller: probeController, task }
      this.quotaProbeInFlight.set(backendId, entry)
    }
    return awaitWithAbort(entry.task, options?.signal, () => this.quotaStatuses.get(backendId))
  }

  /** Format `/acp-usage` for the active ACP session or selected backends. */
  async formatUsage(options?: {
    readonly agent?: Agent
    readonly rawInput?: string
    readonly signal?: AbortSignal
  }): Promise<string> {
    const arg = (options?.rawInput ?? '').trim()
    if (arg === 'help') {
      return [
        '`/acp-usage` — show plan quota, rolling windows, and session cost for the current ACP session (or all backends)',
        '`/acp-usage refresh` — force-refresh quota metrics',
        '`/acp-usage all` — show quota across every enabled backend',
        '`/acp-usage <backend>` — check and show quota for one backend',
      ].join('\n')
    }
    const force = arg === 'refresh'
    const current = options?.agent?.model.current()
    const activeBackendId = current?.provider === 'acp' ? current.model : undefined
    const activeBackend = activeBackendId === undefined ? undefined : this.backendForModel(activeBackendId)

    if ((arg === '' || arg === 'refresh') && activeBackend !== undefined && options?.agent !== undefined) {
      const binding = this.bindingFor(options.agent.session.id)
      const needsRefresh = force || this.quotaStatuses.get(activeBackend.id) === undefined
      if (needsRefresh) {
        await this.refreshQuota(activeBackend.id, {
          force: true,
          ...(binding === undefined ? {} : { cwd: binding.cwd }),
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        })
      }
      const snap = binding?.sessionSnapshot()
      const quota = snap?.quota ?? this.quotaStatuses.get(activeBackend.id)
      return formatUsageReport({
        backends: [],
        activeSession: {
          backendId: activeBackend.id,
          backendLabel: activeBackend.label,
          ...(snap?.contextUsage === undefined ? {} : { contextUsage: snap.contextUsage }),
          ...(snap?.sessionCost === undefined ? {} : { sessionCost: snap.sessionCost }),
          ...(quota === undefined ? {} : { quota }),
        },
      })
    }

    const filterId = arg === '' || arg === 'all' || arg === 'refresh' ? undefined : this.backendForModel(arg)?.id ?? arg
    const selected = filterId === undefined
      ? this.backends
      : this.backends.filter(b => b.id === filterId)
    if (filterId !== undefined && selected.length === 0) {
      throw new Error(`Unknown ACP backend "${arg}". Known backends: ${this.backends.map(b => b.id).join(', ') || '(none)'}`)
    }
    await Promise.all(selected.map(b => this.refreshQuota(b.id, {
      force: force || filterId !== undefined || this.quotaStatuses.get(b.id) === undefined,
      ...(options?.signal === undefined ? {} : { signal: options.signal }),
    })))
    const snapshot = this.statusSnapshot()
    const views = filterId === undefined
      ? snapshot.backends
      : snapshot.backends.filter(b => b.id === filterId)
    return formatUsageReport({ backends: views })
  }

  /**
   * Start each selected backend (initialize only) to verify the install and,
   * when advertised, read its authentication status. This explicitly spawns
   * CLIs, so it is only reachable from `/acp-status check` and the Settings
   * "Check" button.
   */
  async checkBackends(backendId: string | undefined, signal: AbortSignal): Promise<void> {
    const selected = backendId === undefined || backendId === '' || backendId === 'all'
      ? this.backends
      : this.backends.filter(backend => backend.id === backendId)
    for (const backend of selected) {
      signal.throwIfAborted()
      const controller = new AbortController()
      const checkBudgetMs = Math.max(
        backend.startupTimeoutMs ?? 20_000,
        backend.sessionSetupTimeoutMs ?? 20_000,
      ) + 25_000
      const timer = setTimeout(
        () => controller.abort(new Error('backend check timed out')),
        checkBudgetMs,
      )
      timer.unref?.()
      const lifetime = AbortSignal.any([signal, controller.signal])
      const previous = this.readiness.get(backend.id)
      const tryV2 = this.config.experimentalAcpV2 && !this.prefersV1ForBackend(backend)
      const client = createAcpClient({
        backend: toBackendSpec(backend, { experimentalAcpV2: tryV2 }),
        experimentalAcpV2: tryV2,
        cwd: process.cwd(),
        spawner: this.spawner,
        logger: this.logger,
      })
      let shouldProbeQuotaAfterClose = false
      try {
        try {
          const handshake = await client.initialize(lifetime)
          this.recordNegotiatedProtocol(backend, client.protocolVersion)
          this.readiness.set(backend.id, {
            status: 'ready',
            ...previous?.resolvedPath === undefined ? {} : { resolvedPath: previous.resolvedPath },
            ...previous?.source === undefined ? {} : { source: previous.source },
            ...previous?.fingerprint === undefined ? {} : { fingerprint: previous.fingerprint },
            checkedAt: Date.now(),
          })
          if (handshake.promptCapabilities !== undefined) {
            this.promptCapabilities.set(backend.id, handshake.promptCapabilities)
            this.imageCapabilities.set(backend.id, handshake.promptCapabilities.image)
          }
          if (handshake.agentInfo?.version !== undefined && handshake.agentInfo.version.trim() !== '') {
            this.agentVersions.set(backend.id, handshake.agentInfo.version.trim())
          }
          let auth = handshake.authStatus ?? client.authStatus
          // Codex reports `unknown` first and pushes `_auth/status_update` right
          // after the initialize response. Give that push a short window before
          // closing the probe connection; it is advisory and bounded.
          if (auth?.state === 'unknown' && lifetime.aborted === false) {
            const deadline = Date.now() + 750
            while (client.authStatus?.state === 'unknown' && Date.now() < deadline && !lifetime.aborted) {
              await new Promise(resolve => setTimeout(resolve, 50))
            }
            auth = client.authStatus ?? auth
          }
          if (auth !== undefined) {
            this.authStatuses.set(backend.id, { ...auth, checkedAt: Date.now(), source: 'probe' })
          }
          let quota = handshake.quotaStatus ?? client.quotaStatus
          if (handshake.capabilities.quota === true && quota === undefined && lifetime.aborted === false) {
            const deadline = Date.now() + 500
            while (client.quotaStatus === undefined && Date.now() < deadline && !lifetime.aborted) {
              await new Promise(resolve => setTimeout(resolve, 50))
            }
            quota = client.quotaStatus
          }
          if (quota !== undefined) {
            this.recordQuotaStatus(backend.id, quota)
          } else if (auth?.state !== 'unauthenticated' && lifetime.aborted === false) {
            shouldProbeQuotaAfterClose = true
          }
        } catch (error) {
          this.readiness.set(backend.id, {
            status: 'error',
            ...previous?.resolvedPath === undefined ? {} : { resolvedPath: previous.resolvedPath },
            ...previous?.source === undefined ? {} : { source: previous.source },
            ...previous?.fingerprint === undefined ? {} : { fingerprint: previous.fingerprint },
            error: message(error),
            checkedAt: Date.now(),
          })
        } finally {
          await client.close().catch(() => {})
        }
        if (shouldProbeQuotaAfterClose && !lifetime.aborted) {
          await this.refreshQuota(backend.id, { force: true, signal: lifetime })
        }
      } finally {
        clearTimeout(timer)
      }
    }
  }

  /** Register the projection + presets and bind already-live ACP agents (no spawn). */
  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    await this.storage.open()
    await this.cache.open()
    for (const backend of this.backends) {
      const caps = this.cache.getPromptCapabilities(backend.id)
      if (caps !== undefined) {
        this.promptCapabilities.set(backend.id, caps)
        this.imageCapabilities.set(backend.id, caps.image)
      }
    }
    if (this.backends.length === 0) this.logger.warn(`acp-bridge: ${describeEmptyBackends()}`)
    await this.refreshReadiness()

    const projections = this.ctx.get('sessionProjections', false) as SessionProjectionFace | undefined
    if (projections === undefined) {
      this.logger.warn('acp-bridge: sessionProjections service is unavailable; the sidebar ACP icon cannot be derived')
    } else {
      try {
        this.projectionHandle = await projections.register(createAcpProjectionDefinition({
          backendForPreset: presetId => this.projectionForPreset(presetId),
          backendForModel: model => this.projectionForBackend(this.backendForModel(model)),
        }))
      } catch (error) {
        this.logger.warn(`acp-bridge: failed to register the acp session projection: ${message(error)}`)
      }
    }

    if (this.config.registerPresets) {
      if (this.agentPresets !== undefined) {
        await this.registerPresetsNow()
      } else {
        // The preset registry may mount after this plugin (composition order is
        // not guaranteed); register as soon as the optional service appears.
        this.deferPresetRegistration()
      }
    } else {
      this.logger.debug('acp-bridge: registerPresets=false; ACP presets are not registered')
    }
    this.ctx.inject?.(['commands'], (child: Context) => registerAcpCommands(child, this))
  }

  /** Resolve the active DSH locale (`zh` or `en`) for Host-registered preset copy. */
  resolveActiveLocale(): PresetLocale {
    try {
      const settings = this.ctx.get('settings', false) as SettingsServiceFace | undefined
      const descriptors = settings?.describe?.()
      const localeView = Array.isArray(descriptors)
        ? descriptors.find(entry => entry.ns === 'locale')
        : undefined
      const pref = (localeView?.value as { preference?: unknown } | undefined)?.preference
      if (typeof pref === 'string' && pref.trim() !== '') {
        return normalizePresetLocale(pref)
      }
    } catch {
      // Optional settings service unavailable during early boot or minimal tests.
    }
    const envLocale = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG
    if (envLocale !== undefined && envLocale.trim() !== '' && !/^(?:c|posix)(?:\.|$)/i.test(envLocale.trim())) {
      return normalizePresetLocale(envLocale)
    }
    try {
      return normalizePresetLocale(Intl.DateTimeFormat().resolvedOptions().locale)
    } catch {
      return 'en'
    }
  }

  /** Apply a live volatile configuration update without restarting the plugin. */
  reconfigure(nextConfig: ResolvedConfig): Promise<void> {
    const run = this.reconfigureTail.catch(() => {}).then(async () => {
      if (this.disposed) return
      const previous = this.config
      const prevById = new Map(previous.backends.map(b => [b.id, b]))
      const prevBackendsKey = backendFingerprint(previous.backends)
      const nextBackendsKey = backendFingerprint(nextConfig.backends)
      const shellPathChanged = previous.shellPathProbe !== nextConfig.shellPathProbe
      if (previous.experimentalAcpV2 !== nextConfig.experimentalAcpV2) {
        this.negotiatedV1Fingerprints.clear()
      }

      this.config = nextConfig
      this.backends = nextConfig.backends
      this.backendById.clear()
      this.backendByPreset.clear()
      for (const backend of nextConfig.backends) {
        this.backendById.set(backend.id, backend)
        this.backendByPreset.set(backend.presetId, backend)
      }

      if (shellPathChanged && this.subprocess !== undefined) {
        this.resolver = new ExecutableResolver({
          probe: this.subprocess,
          logger: this.logger,
          shellPathProbe: nextConfig.shellPathProbe,
        })
        this.spawner = this.resolver.wrapSpawner(
          createDshProcessSpawner(this.subprocess, {
            systemProxyFallback: () => this.config.systemProxyFallback,
          }),
          command => this.probeCandidatesForCommand(command),
        )
      }

      for (const [sessionId, binding] of [...this.bindings.entries()]) {
        if (!this.backendById.has(binding.backend.id) && !binding.promptOpen) {
          await this.detach(sessionId as SessionId)
        }
      }

      if (this.started && (prevBackendsKey !== nextBackendsKey || shellPathChanged)) {
        for (const id of [...this.readiness.keys()]) {
          if (!this.backendById.has(id)) this.readiness.delete(id)
        }
        for (const id of new Set([
          ...this.agentVersions.keys(),
          ...this.quotaStatuses.keys(),
          ...this.lastQuotaProbeAt.keys(),
          ...this.quotaProbeInFlight.keys(),
        ])) {
          if (!this.backendById.has(id)) {
            this.invalidateBackendQuota(id, false)
          }
        }
        for (const id of [...this.authStatuses.keys()]) {
          if (!this.backendById.has(id)) this.authStatuses.delete(id)
        }
        for (const nextBackend of nextConfig.backends) {
          const prevBackend = prevById.get(nextBackend.id)
          if (prevBackend !== undefined && backendQuotaSignature(prevBackend) !== backendQuotaSignature(nextBackend)) {
            this.invalidateBackendQuota(nextBackend.id, true)
          }
        }
        await this.refreshReadiness()
      }

      if (previous.registerBackendCommands !== nextConfig.registerBackendCommands) {
        for (const registrar of this.backendCommands.values()) {
          registrar.setEnabled(nextConfig.registerBackendCommands)
        }
      }

      if (this.started && (
        prevBackendsKey !== nextBackendsKey
        || previous.registerPresets !== nextConfig.registerPresets
        || shellPathChanged
      )) {
        await this.syncPresets()
      }
    })
    this.reconfigureTail = run
    return run
  }

  /** Re-register preset descriptions when DSH's `locale` setting changes. */
  async refreshPresetLocale(): Promise<void> {
    if (this.disposed || !this.started || !this.config.registerPresets) return
    const nextLocale = this.resolveActiveLocale()
    if (nextLocale === this.lastPresetLocale) return
    await this.syncPresets()
  }

  /** Synchronize registered presets with the current backend list, readiness, and locale. */
  private syncPresets(): Promise<void> {
    const run = this.presetSyncTail.catch(() => {}).then(async () => {
      if (this.disposed) return
      if (!this.config.registerPresets) {
        const previous = this.presetRegistrar
        this.presetRegistrar = undefined
        if (previous !== undefined) await previous.dispose()
        return
      }
      if (this.agentPresets === undefined) {
        this.deferPresetRegistration()
        return
      }
      const previous = this.presetRegistrar
      this.presetRegistrar = undefined
      if (previous !== undefined) await previous.dispose()
      if (this.disposed) return
      const locale = this.resolveActiveLocale()
      const registrar = new AcpPresetRegistrar({
        registry: this.agentPresets,
        readiness: this.readiness,
        backends: this.backends,
        logger: this.logger,
        locale,
      })
      this.presetRegistrar = registrar
      this.lastPresetLocale = locale
      await registrar.register()
    })
    this.presetSyncTail = run
    return run
  }

  /** Register one identity preset per enabled backend (idempotent). */
  private async registerPresetsNow(): Promise<void> {
    await this.syncPresets()
  }

  /** Wait for the optional `agentPresets` service, then register presets. */
  private deferPresetRegistration(): void {
    if (this.presetRegistrationDeferred) return
    this.presetRegistrationDeferred = true
    try {
      this.ctx.inject(['agentPresets'], (child: Context) => {
        const registry = child.get('agentPresets', false) as AgentPresetRegistryLike | undefined
        if (registry === undefined || this.disposed) return
        this.agentPresets = registry
        void this.registerPresetsNow().catch((error) => {
          this.logger.warn(`acp-bridge: deferred preset registration failed: ${message(error)}`)
        })
      })
    } catch (error) {
      this.logger.warn(`acp-bridge: cannot wait for the agentPresets service: ${message(error)}`)
    }
  }

  // ------------------------------------------------------------- AdapterBridge

  listBackends(): readonly ResolvedBackend[] {
    return this.backends
  }

  backendForModel(model: string): ResolvedBackend | undefined {
    return this.backendById.get(model)
  }

  bindingFor(sessionId: SessionId): AcpSessionBinding | undefined {
    return this.bindings.get(String(sessionId))
  }

  agentForSession(sessionId: SessionId): Agent | undefined {
    return this.agents?.get(sessionId)
  }

  attachmentStore(): AttachmentFace | undefined {
    return this.ctx.get('attachments', false) as AttachmentFace | undefined
  }

  supportsImages(model: string): boolean | undefined {
    return this.imageCapabilities.get(model)
  }

  async bindingForCommand(agent: Agent): Promise<AcpSessionBinding> {
    const model = agent.model.current()
    const backend = model?.provider === 'acp' ? this.backendForModel(model.model) : undefined
    const binding = backend === undefined ? undefined : await this.ensureAttached(agent.session.id, backend)
    if (binding === undefined) throw new BridgeError('ACP_NO_BINDING', 'Select an ACP backend for this session first')
    return binding
  }

  stepInput(sessionId: SessionId, signal: AbortSignal): AcpStepInput | undefined {
    const input = this.steps.get(signal)
    return input?.sessionId === sessionId ? input : undefined
  }

  async beforeStep(
    agent: Agent,
    position: { turn: number; step: number; signal: AbortSignal; modelSelection: { provider: string } },
    messages: readonly UserMessage[],
    next: () => Promise<PreStepDecision>,
  ): Promise<PreStepDecision> {
    const { turn, step, signal, modelSelection } = position
    const id = String(agent.session.id)
    if (modelSelection.provider !== 'acp') return next()
    const admittedInput = messages.filter(message => isAdmittedPromptSource(message.source.kind))
    const userInput = admittedInput.filter(message => message.source.kind === 'user')
    if (this.storage.get(id)?.paused === true || this.interrupting.has(id)) {
      if (admittedInput.length > 0) agent.inbox.splice(step === 1 ? 'next-turn' : 'next-step', 0, 0, admittedInput)
      return { kind: 'reject' }
    }
    if (step === 1 && messages.length > 0 && admittedInput.length === 0) {
      // Drop non-user/non-schedule system wakes (e.g. global `dsh-tool-jobs`
      // completion notices in `dsh-base`) without re-queuing or throwing ACP_EMPTY_PROMPT.
      return { kind: 'reject' }
    }
    if (step > 1 && userInput.length > 0) {
      // The driver can claim input just before the deferred inbox observer runs.
      agent.cancel({ kind: 'user' }, { keepInbox: true })
      this.prioritizeFollowups(agent, userInput)
      return { kind: 'reject' }
    }
    const decision = await next()
    if (decision.kind === 'reject') return decision
    const accepted = new Set(decision.messages.map(message => message.id))
    const inputs = admittedInput.filter(message => accepted.has(message.id))
    this.steps.set(signal, { sessionId: agent.session.id, turn, step, messages: inputs })
    return { ...decision, messages: inputs }
  }

  /** DSH's native steering actions insert user messages into the next-step inbox. */
  onInboxInserted(agent: Agent, inserted: UserMessage): void {
    const id = String(agent.session.id)
    if (agent.model.current()?.provider !== 'acp') return
    if ((inserted.source.kind as string) === 'tool-jobs') {
      // In `dsh-base` compositions where `dsh-tool-jobs` is global, drop its
      // synthetic completion notices before they wake an ACP session.
      try {
        agent.inbox.remove(inserted.id)
      } catch {
        /* already claimed */
      }
      return
    }
    if (inserted.source.kind !== 'user' || agent.status !== 'running'
      || this.scheduledSteering.has(id) || !agent.inbox.nextStep.some(item => item.id === inserted.id)) return
    this.scheduledSteering.add(id)
    queueMicrotask(() => {
      this.scheduledSteering.delete(id)
      if (this.disposed || this.agentForSession(agent.session.id) !== agent || agent.status !== 'running'
        || agent.model.current()?.provider !== 'acp' || this.storage.get(id)?.paused === true || this.interrupting.has(id)) return
      const steering = agent.inbox.nextStep.filter(item => item.source.kind === 'user')
      if (steering.length === 0) return
      try {
        const admitted = steering.filter(item => agent.inbox.remove(item.id))
        if (admitted.length === 0) return
        // Waking with followup after abort reserves the next turn in the native driver.
        agent.cancel({ kind: 'user' }, { keepInbox: true })
        this.prioritizeFollowups(agent, admitted)
      } catch (error) {
        this.logger.warn(`ACP: could not interrupt via the inbox: ${message(error)}`)
      }
    })
  }

  private prioritizeFollowups(agent: Agent, messages: readonly UserMessage[]): void {
    const queued = [...agent.inbox.nextTurn]
    for (const message of messages) agent.followup(message)
    if (queued.length > 0) agent.inbox.splice('next-turn', 0, queued.length + messages.length, [...messages, ...queued])
  }

  async interrupt(agent: Agent, binding: AcpSessionBinding, message: UserMessage, signal: AbortSignal): Promise<void> {
    const id = String(agent.session.id)
    if (binding.paused) throw new BridgeError('ACP_PAUSED', 'Resume the ACP session before sending')
    if (this.interrupting.has(id)) throw new BridgeError('ACP_STEERING_UNSUPPORTED', 'An interrupt is already being sent')
    signal.throwIfAborted()
    this.interrupting.add(id)
    try {
      agent.cancel({ kind: 'user' }, { keepInbox: true })
      await binding.cancel()
      await agent.whenIdle()
      signal.throwIfAborted()
      if (binding.paused || this.bindingFor(agent.session.id) !== binding || agent.model.current()?.model !== binding.backend.id) {
        throw new BridgeError('ACP_NO_BINDING', 'The ACP session changed before the interrupt could be sent')
      }
      await agent.runMaintenance(() => {
        this.prioritizeFollowups(agent, [message])
        this.interrupting.delete(id)
        return Promise.resolve()
      })
    } finally {
      this.interrupting.delete(id)
    }
  }

  /**
   * Attach on demand when a prompt or slash command races ahead of async preset
   * attachment, or when resuming a historical ACP session. Brand-new sessions
   * created from non-ACP presets (DSH default or third-party presets) are never
   * lazily attached.
   */
  async ensureAttached(sessionId: SessionId, backend: ResolvedBackend): Promise<AcpSessionBinding | undefined> {
    if (this.disposed) return undefined
    const existing = this.bindings.get(String(sessionId))
    if (existing?.backend.id === backend.id) return existing
    const agent = this.agentForSession(sessionId)
    if (agent === undefined || agent.session.header.origin === 'subagent') return undefined
    if (this.presetBackendForAgent(agent) === undefined && !this.hasPersistedAcpSession(agent)) return undefined
    try {
      await this.attachAgent(agent, backend, false)
    } catch (error) {
      this.logger.warn(`acp-bridge: lazy attach for ${String(sessionId)} failed: ${message(error)}`)
      return undefined
    }
    const binding = this.bindings.get(String(sessionId))
    return binding?.backend.id === backend.id ? binding : undefined
  }

  // ---------------------------------------------------------------- lifecycle

  /** Serial `agent/created` listener: route the model and attach without spawning. */
  onAgentCreated(payload: { agent: Agent; source?: SessionStartSource }): void {
    if (this.disposed) return
    const agent = payload.agent
    if (agent.session.header.origin === 'subagent') return
    const backend = this.backendForAgent(agent, payload.source === 'resume')
    if (backend === undefined) return
    void this.attachAgent(agent, backend).catch((error) => {
      this.logger.warn(`acp-bridge: could not attach session ${String(agent.session.id)}: ${message(error)}`)
    })
  }

  onModelSelected(sessionId: SessionId): void {
    queueMicrotask(() => {
      const agent = this.agentForSession(sessionId)
      if (this.disposed || agent === undefined) return
      const selection = agent.model.current()
      if (selection?.provider === 'acp') return
      const binding = this.bindingFor(sessionId)
      if (!binding?.promptOpen) void this.detach(sessionId)
      else void agent.whenIdle().then(() => {
        if (agent.model.current()?.provider !== 'acp' && this.bindingFor(sessionId) === binding) return this.detach(sessionId)
      }).catch(error => this.logger.warn(`ACP: ${message(error)}`))
    })
  }

  /**
   * `agent-preset/selected` listener: switch routing or detach when leaving ACP.
   *
   * The registry emits this event from inside its `session/event` observer, i.e.
   * while the session log is publishing an append. `agent.model.select()` and
   * binding detach both append/mutate, so the real work is deferred one
   * microtask past that publication to avoid "session append cannot reenter".
   */
  onPresetSelected(sessionId: SessionId, presetId: string): void {
    if (this.disposed) return
    queueMicrotask(() => {
      if (this.disposed) return
      void this.applyPresetSelection(sessionId, presetId).catch((error) => {
        this.logger.warn(`acp-bridge: preset selection for ${String(sessionId)} failed: ${message(error)}`)
      })
    })
  }

  private async applyPresetSelection(sessionId: SessionId, presetId: string): Promise<void> {
    const agent = this.agents?.get(sessionId)
    if (agent === undefined || agent.session.header.origin === 'subagent') return
    const backend = this.backendByPreset.get(presetId)
    if (backend !== undefined) {
      const existing = this.bindings.get(String(sessionId))
      if (existing !== undefined && existing.backend.id !== backend.id) await this.detach(sessionId)
      await this.attachAgent(agent, backend)
      return
    }
    // Leaving ACP: close the process, keep the log, and never leave the
    // selection on acp/<old-backend> (otherwise the next turn still routes here).
    await this.detach(sessionId)
    const fallback = (this.ctx.get('agentDefaultModel', false) as AgentDefaultModelFace | undefined)?.currentSelection?.()
    if (fallback !== undefined && fallback.provider !== 'acp') {
      try {
        agent.model.select(fallback as unknown as Parameters<typeof agent.model.select>[0])
      } catch (error) {
        this.logger.warn(`acp-bridge: could not restore the default model selection: ${message(error)}`)
      }
    } else {
      this.logger.warn('acp-bridge: session left ACP but no non-ACP default model is available; reselect a model before prompting')
    }
  }

  /** `agent/disposed` listener: close the process but keep the storage mapping. */
  onAgentDisposed(payload: { agent: Agent }): void {
    void this.detach(payload.agent.session.id)
  }

  /** `session/disposed` listener: detach without deleting recovery metadata. */
  onSessionDisposed(session: { id: SessionId }): void {
    this.appliedTitles.delete(String(session.id))
    void this.detach(session.id)
  }

  /**
   * Archive closes the CLI immediately (archived sessions must not hold
   * processes); the binding and storage mapping stay for unarchive.
   */
  async onSessionArchived(request: { sessionId: SessionId }): Promise<void> {
    const binding = this.bindings.get(String(request.sessionId))
    if (binding === undefined) return
    if (binding.promptOpen) {
      this.agentForSession(request.sessionId)?.cancel({ kind: 'user' }, { keepInbox: true })
    }
    await binding.shutdownClient()
  }

  /** Re-attach already-live ACP sessions after a plugin reload (no spawning). */
  hydrateLiveAgents(): void {
    if (this.disposed) return
    const agents = this.agents?.list() ?? []
    for (const agent of agents) {
      if (agent.session.header.origin === 'subagent') continue
      const backend = this.backendForAgent(agent, true)
      if (backend === undefined) continue
      void this.attachAgent(agent, backend).catch((error) => {
        this.logger.warn(`acp-bridge: could not hydrate session ${String(agent.session.id)}: ${message(error)}`)
      })
    }
  }

  /** `acp_tool.execute()` delegation for the adapter-created mirror call. */
  async completeTool(input: {
    agent: Agent
    callId: string
    args: AcpToolArguments
    exec: Parameters<AcpSessionBinding['completeTool']>[0]['exec']
  }): Promise<AcpToolResult> {
    const binding = this.bindings.get(String(input.agent.session.id))
    if (binding === undefined) {
      throw new BridgeError(
        'ACP_NO_BINDING',
        'This session has no ACP binding; the mirrored acp_tool call cannot be settled',
      )
    }
    return binding.completeTool(input)
  }

  /** Idempotent teardown for plugin unload/HMR. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.landingClient.abort(new Error('acp-bridge disposed'))
    const bindings = [...this.bindings.values()]
    this.bindings.clear()
    for (const registrar of this.backendCommands.values()) registrar.dispose()
    this.backendCommands.clear()
    for (const release of this.restrictions.values()) release()
    this.restrictions.clear()
    await Promise.allSettled(bindings.map(binding => binding.dispose()))
    await this.presetRegistrar?.dispose()
    this.presetRegistrar = undefined
    if (this.projectionHandle !== undefined) {
      try {
        await this.projectionHandle.dispose()
      } catch (error) {
        this.logger.warn(`acp-bridge: failed to dispose the acp projection: ${message(error)}`)
      }
      this.projectionHandle = undefined
    }
    await this.storage.close()
    await this.cache.close()
  }

  // ----------------------------------------------------------------- internals

  private presetBackendForAgent(agent: Agent): ResolvedBackend | undefined {
    const preset = this.agentPresets?.presetForSession?.(agent.session)
      ?? agent.session.header.agentPreset
      ?? null
    if (preset === null || preset === '') return undefined
    return this.backendByPreset.get(preset)
  }

  private hasPersistedAcpSession(agent: Agent): boolean {
    if (this.storage.get(String(agent.session.id)) !== undefined) return true
    try {
      return agent.session.deriveMessages().some(
        msg => msg.role === 'assistant' || msg.role === 'tool',
      )
    } catch {
      return false
    }
  }

  private backendForAgent(agent: Agent, isResume = false): ResolvedBackend | undefined {
    const presetBackend = this.presetBackendForAgent(agent)
    const model = agent.model.current()
    if (presetBackend !== undefined) {
      if (isResume && model !== undefined && model.provider !== 'acp') return undefined
      return model?.provider === 'acp'
        ? this.backendForModel(model.model) ?? presetBackend
        : presetBackend
    }
    // Non-ACP presets (DSH default or third-party presets) cannot enter ACP on a
    // brand-new session; only allow resumed historical sessions that previously
    // ran on `acp/*` to continue working.
    if (isResume && model?.provider === 'acp') {
      return this.backendForModel(model.model)
    }
    return undefined
  }

  private async attachAgent(agent: Agent, backend: ResolvedBackend, selectRoute = true): Promise<void> {
    const id = String(agent.session.id)
    for (let pending = this.attaching.get(id); pending !== undefined; pending = this.attaching.get(id)) {
      await pending.catch(() => {})
    }
    const task = this.createBinding(agent, backend, selectRoute)
    this.attaching.set(id, task)
    try {
      await task
    } finally {
      if (this.attaching.get(id) === task) this.attaching.delete(id)
    }
  }

  private async createBinding(agent: Agent, backend: ResolvedBackend, selectRoute: boolean): Promise<void> {
    if (this.disposed) return
    const sessionId = agent.session.id
    const id = String(sessionId)
    const current = agent.model.current()
    if (selectRoute && (current?.provider !== 'acp' || current.model !== backend.id)) {
      agent.model.select({ provider: 'acp', model: backend.id })
    }
    const existing = this.bindings.get(id)
    if (existing !== undefined) {
      if (existing.backend.id === backend.id && existing.agent === agent) return
      await this.detach(sessionId)
    }
    if (this.disposed || this.agentForSession(sessionId) !== agent) return
    // Apply tool and working-directory prompt restrictions synchronously before
    // any async cwd resolution so an immediate first turn never builds a
    // `request/header` exposing host tools.
    this.restrictions.get(id)?.()
    this.restrictions.delete(id)
    const releases: (() => void)[] = []
    try {
      const release = agent.ctx.tools.restrict({ allow: ['acp_tool'] })
      if (typeof release === 'function') releases.push(release)
    } catch (error) {
      this.logger.debug(`acp-bridge: tools.restrict skipped for ${id}: ${message(error)}`)
    }
    try {
      const systemPrompt = agent.ctx.get('systemPrompt', false)
      if (systemPrompt !== undefined) {
        // Prompt refresh re-adds required providers after assembly;
        // scope an empty working-directory presentation to ACP sessions.
        releases.push(systemPrompt.context({
          name: 'working-directory:current', order: systemPrompt.getContextOrder('WORKING_DIRECTORY'),
          text: '', interpolate: false,
        }))
      }
    } catch (error) {
      this.logger.debug(`acp-bridge: working directory context presentation could not be scoped: ${message(error)}`)
    }
    let agentJobs: JobsRegistryFace | undefined
    try {
      const jobs = agent.ctx.get('jobs', false) as JobsRegistryFace | undefined
      if (jobs !== undefined && typeof jobs.attachController === 'function' && typeof jobs.start === 'function') {
        agentJobs = jobs
        releases.push(jobs.attachController('acp-bridge'))
      }
    } catch (error) {
      this.logger.debug(`acp-bridge: jobs controller attach skipped for ${id}: ${message(error)}`)
    }
    const releaseAll = () => { for (const release of releases) release() }
    this.restrictions.set(id, releaseAll)
    let cwd: string
    try {
      cwd = await this.resolveCwd(agent)
    } catch (error) {
      if (this.restrictions.get(id) === releaseAll) {
        releaseAll()
        this.restrictions.delete(id)
      }
      throw error
    }
    if (this.disposed || this.agentForSession(sessionId) !== agent || this.restrictions.get(id) !== releaseAll) {
      if (this.restrictions.get(id) === releaseAll) {
        releaseAll()
        this.restrictions.delete(id)
      }
      return
    }
    const dialect = resolveBackendDialect({
      backendId: backend.id,
      explicitDialect: backend.dialect,
    })
    const initialCommands = this.initialCommandsFor(backend, cwd, agent)
    this.backendCommands.get(id)?.dispose()
    this.backendCommands.delete(id)
    const commandRegistrar = new BackendCommandRegistrar({
      agent,
      backendId: backend.id,
      backendLabel: backend.label,
      ...(dialect.slashPrefix === undefined ? {} : { slashPrefix: dialect.slashPrefix }),
      enabled: this.config.registerBackendCommands,
      logger: this.logger,
      getBinding: () => this.bindings.get(id),
      supportsImages: () => this.imageCapabilities.get(backend.id),
    })
    this.backendCommands.set(id, commandRegistrar)
    releases.push(() => {
      if (this.backendCommands.get(id) === commandRegistrar) this.backendCommands.delete(id)
      commandRegistrar.dispose()
    })

    const binding = new Binding({
      sessionId,
      agent,
      backend,
      cwd,
      spawner: this.delegatingSpawner,
      storage: this.storage,
      cacheStore: this.cache,
      diagnostics: this.diagnostics,
      approval: this.approval,
      questions: this.ctx.get('userQuestions', false) as QuestionsFace | undefined,
      ...(agentJobs === undefined ? {} : { jobs: agentJobs }),
      experimentalAcpV2: () => this.config.experimentalAcpV2,
      preferV1ForBackend: () => this.prefersV1ForBackend(backend),
      onProtocolNegotiated: version => this.recordNegotiatedProtocol(backend, version),
      logger: this.logger,
      liveClientCount: () => this.liveClientCount,
      maxConcurrentSessions: () => this.config.maxConcurrentSessions,
      onClientStateChange: () => {},
      onImageCapability: supported => { this.imageCapabilities.set(backend.id, supported) },
      onPromptCapabilities: caps => {
        this.promptCapabilities.set(backend.id, caps)
        this.imageCapabilities.set(backend.id, caps.image)
      },
      initialAvailableCommands: initialCommands,
      onAvailableCommands: commands => {
        this.persistBackendCommands(backend.id, binding.cwd, commands)
        commandRegistrar.sync(commands)
      },
      onSessionTitle: title => { this.applyBackendTitle(agent, title) },
      onAuthStatus: status => {
        this.authStatuses.set(backend.id, { ...status, checkedAt: Date.now(), source: 'update' })
        if (status.state === 'unauthenticated') {
          this.logger.warn(`acp-bridge: backend ${backend.id} reports unauthenticated; ${backend.authHint ?? 'sign in with the backend CLI'}`)
        }
      },
      onAgentInfo: info => {
        if (info.version.trim() !== '') {
          this.agentVersions.set(backend.id, info.version)
        }
      },
      onQuotaStatus: status => {
        this.recordQuotaStatus(backend.id, status)
      },
      getQuotaStatus: () => this.quotaStatuses.get(backend.id),
      onTurnSettled: ({ forceQuotaRefresh }) => {
        void this.refreshQuota(backend.id, { force: forceQuotaRefresh, cwd: binding.cwd })
      },
      resolveCurrentCwd: signal => this.resolveCurrentCwdForBinding(agent, signal),
      missingWorktree: currentCwd => this.missingWorktreeFor(agent, currentCwd),
    })
    this.bindings.set(String(sessionId), binding)
    commandRegistrar.sync(initialCommands)
    this.logger.debug(`acp-bridge: attached ${String(sessionId)} to backend ${backend.id} (cwd ${cwd}); CLI starts lazily`)
  }

  /**
   * `working-directory/change` listener: rebind the session's ACP CLI when DSH
   * enters a new Git worktree, leaves a worktree back to the repository root,
   * or changes working directory via `working_directory`.
   */
  onWorkingDirectoryChanged(sessionId: SessionId, nextCwd: string): void {
    if (this.disposed || nextCwd.trim() === '') return
    queueMicrotask(() => {
      if (this.disposed) return
      const binding = this.bindings.get(String(sessionId))
      if (binding === undefined) return
      void binding.syncWorkingDirectory(nextCwd).then(() => {
        if (this.disposed || binding.hasLiveClient) return
        const registrar = this.backendCommands.get(String(sessionId))
        if (registrar === undefined) return
        const refreshed = this.initialCommandsFor(binding.backend, binding.cwd, binding.agent)
        binding.seedAvailableCommands(refreshed)
        registrar.sync(refreshed)
      }).catch((error) => {
        this.logger.warn(`acp-bridge: could not sync working directory for ${String(sessionId)}: ${message(error)}`)
      })
    })
  }

  /**
   * Optional observer for `plugin:client-ui-forge/worktree` records: when a
   * deleted worktree is restored at the same path, recycle any live CLI
   * process so it opens the recreated directory inode while preserving session
   * resume metadata and options.
   */
  onForgeWorktreeEvent(sessionId: SessionId, data: unknown): void {
    if (this.disposed) return
    const parsed = parseForgeWorktreeRecord(data)
    if (parsed?.action !== 'restored') return
    queueMicrotask(() => {
      if (this.disposed) return
      const binding = this.bindings.get(String(sessionId))
      if (binding === undefined) return
      void binding.handleWorktreeRestored().catch((error) => {
        this.logger.debug?.(`acp-bridge: could not recycle CLI after worktree restoration for ${String(sessionId)}: ${message(error)}`)
      })
    })
  }

  /** Read the Session's current DSH working directory without filesystem I/O (diagnostics). */
  currentWorkingDirectory(agent: Agent): string | undefined {
    const wd = this.workingDirectory ?? (this.ctx.get('workingDirectory', false) as WorkingDirectoryFace | undefined)
    const fromService = wd?.get?.(agent.session)
    if (fromService !== undefined && fromService !== '') return fromService
    const headerCwd = agent.session.header.cwd
    return headerCwd !== undefined && headerCwd !== '' ? headerCwd : undefined
  }

  /**
   * Resolve the recorded DSH / Forge worktree containing `cwd` (read-only).
   * Prefers `sessionProjections.snapshot(session, ['forgeWorktree', 'worktree'])`
   * and falls back to the standard `<repo>/.agents/worktrees/<name>` path when
   * DSH's worktree/Forge service is mounted.
   */
  sessionWorktreeFor(agent: Agent, cwd: string): SessionWorktreeRecord | undefined {
    if (cwd.trim() === '') return undefined
    const projections = this.ctx.get('sessionProjections', false) as SessionProjectionFace | undefined
    if (typeof projections?.snapshot === 'function') {
      try {
        const snap = projections.snapshot(agent.session, ['forgeWorktree', 'worktree'])
        const fromProjection = parseCreatedWorktreeProjection(snap?.values, cwd)
        if (fromProjection !== undefined) return fromProjection
      } catch {
        /* ignore projection read failures in partial host environments */
      }
    }
    const hasWorktreeService = this.ctx.get('forgePanel', false) !== undefined
      || this.ctx.get('worktrees', false) !== undefined
    if (hasWorktreeService) {
      const parsed = parseAgentsWorktreePath(cwd)
      if (parsed !== undefined && parsed.repositoryRoot !== cwd) {
        const headerCwd = agent.session.header.cwd
        if (
          headerCwd === undefined
          || headerCwd === ''
          || isWithinDirectory(parsed.repositoryRoot, headerCwd)
          || isWithinDirectory(headerCwd, parsed.repositoryRoot)
        ) {
          return {
            path: parsed.worktreeRoot,
            branch: parsed.worktreeName,
            repositoryRoot: parsed.repositoryRoot,
          }
        }
      }
    }
    return undefined
  }

  /**
   * Return the session's recorded DSH/Forge worktree metadata when `cwd` lies
   * inside that worktree and its root directory is currently missing on disk.
   */
  missingWorktreeFor(agent: Agent, cwd = this.currentWorkingDirectory(agent)): SessionWorktreeRecord | undefined {
    if (cwd === undefined || cwd.trim() === '') return undefined
    const recorded = this.sessionWorktreeFor(agent, cwd)
    if (recorded === undefined) return undefined
    return directoryExists(recorded.path) ? undefined : recorded
  }

  /**
   * Best-effort parent repository root for a worktree session, including when
   * the worktree directory is absent on disk (so warm catalog caches still hit).
   */
  worktreeRepositoryRoot(agent: Agent, cwd: string): string | undefined {
    const linked = inspectLinkedWorktree(cwd)?.repositoryRoot
    if (linked !== undefined && linked !== cwd) return linked
    const recorded = this.sessionWorktreeFor(agent, cwd)?.repositoryRoot
    if (recorded !== undefined && recorded !== cwd) return recorded
    const parsed = parseAgentsWorktreePath(cwd)?.repositoryRoot
    if (parsed !== undefined && parsed !== cwd) return parsed
    const headerCwd = agent.session.header.cwd
    return headerCwd !== undefined && headerCwd !== '' && headerCwd !== cwd ? headerCwd : undefined
  }

  /**
   * `working-directory/access` waterfall guard: when an ACP session's recorded
   * DSH worktree directory was deleted (manually or by archive cleanup), avoid
   * letting `workingDirectory.ensure()` (`path === null`) silently revert the
   * session to `header.cwd`. Preserving the recorded worktree path allows DSH
   * Forge to present its "Restore worktree / Continue in project" card instead
   * of prematurely resetting the ACP context. Explicit directory changes
   * (`path !== null`, including Forge's `continueInProject`) always pass through.
   */
  onWorkingDirectoryAccess(
    request: { readonly agent: Agent; readonly path: string | null; readonly signal: AbortSignal },
    next: () => Promise<string>,
  ): Promise<string> {
    if (this.disposed || request.path !== null || !this.isAcpAgent(request.agent)) {
      return next()
    }
    const currentCwd = this.currentWorkingDirectory(request.agent)
    if (currentCwd === undefined) return next()
    const missing = this.missingWorktreeFor(request.agent, currentCwd)
    if (missing === undefined) return next()
    this.logger.debug?.(
      `acp-bridge: preserving missing worktree cwd ${currentCwd} for ${String(request.agent.session.id)} so DSH Forge can offer restoration`,
    )
    return Promise.resolve(currentCwd)
  }

  private isAcpAgent(agent: Agent): boolean {
    if (this.bindings.has(String(agent.session.id))) return true
    if (agent.model.current()?.provider === 'acp') return true
    return this.presetBackendForAgent(agent) !== undefined
  }

  /**
   * A user renamed a DSH session: forward the explicit title to the live ACP
   * session when the backend advertises `session/set_title`. Titles produced by
   * this bridge are filtered by `applyingBackendTitle` and the recorded event
   * sequence.
   */
  onSessionTitleEvent(
    session: { id: SessionId },
    event: {
      seq: number
      data: { title: string; source: { kind: string }; messageSeqs: readonly unknown[] }
    },
  ): void {
    if (event.data.source.kind !== 'user' || event.data.messageSeqs.length !== 0) return
    const id = String(session.id)
    if (this.applyingBackendTitle.has(id)) return
    if (this.appliedTitles.get(id)?.eventSeq === event.seq) return
    const binding = this.bindings.get(id)
    if (binding === undefined) return
    void binding.syncTitle(event.data.title).catch((error) => {
      this.logger.debug?.(`acp-bridge: could not sync the DSH title to ${binding.backend.id}: ${message(error)}`)
    })
  }

  private async detach(sessionId: SessionId): Promise<void> {
    this.backendCommands.get(String(sessionId))?.dispose()
    this.backendCommands.delete(String(sessionId))
    this.restrictions.get(String(sessionId))?.()
    this.restrictions.delete(String(sessionId))
    this.appliedTitles.delete(String(sessionId))
    const binding = this.bindings.get(String(sessionId))
    if (binding === undefined) return
    this.bindings.delete(String(sessionId))
    await binding.dispose()
  }

  private cachedCommandsForCwd(backendId: string, cwd: string, agent?: Agent): readonly AcpAvailableCommand[] | undefined {
    const ttl = this.config.catalogCacheTtlMs
    if (ttl <= 0) return undefined
    const fingerprint = this.readinessFingerprint(backendId)
    const direct = this.cache.getCatalog(JSON.stringify([backendId, fingerprint, cwd]), ttl)?.commands
    if (direct !== undefined && direct.length > 0) return direct
    const repoRoot = agent !== undefined
      ? this.worktreeRepositoryRoot(agent, cwd)
      : (inspectLinkedWorktree(cwd)?.repositoryRoot ?? parseAgentsWorktreePath(cwd)?.repositoryRoot)
    if (repoRoot === undefined || repoRoot === cwd) return undefined
    const inherited = this.cache.getCatalog(JSON.stringify([backendId, fingerprint, repoRoot]), ttl)?.commands
    return inherited !== undefined && inherited.length > 0 ? inherited : undefined
  }

  private initialCommandsFor(backend: ResolvedBackend, cwd: string, agent?: Agent): readonly AcpAvailableCommand[] {
    const cached = this.cachedCommandsForCwd(backend.id, cwd, agent)
    if (cached !== undefined) return cached
    const dialect = resolveBackendDialect({
      backendId: backend.id,
      explicitDialect: backend.dialect,
    })
    return dialect.staticCommands ?? []
  }

  private persistBackendCommands(backendId: string, cwd: string, commands: readonly AcpAvailableCommand[]): void {
    if (this.config.catalogCacheTtlMs <= 0) return
    const fingerprint = this.readinessFingerprint(backendId)
    void this.cache.updateCatalogCommands({
      key: JSON.stringify([backendId, fingerprint, cwd]),
      backend: backendId,
      executableFingerprint: fingerprint,
      cwd,
      commands,
    })
  }

  private titleService(): SessionTitleService | undefined {
    return this.ctx.get('sessionTitle', false) as SessionTitleService | undefined
  }

  /**
   * Adopt a title pushed by the ACP backend. `sessionTitle.rename()` is the
   * public DSH API that normalizes, pins, and appends the durable title event.
   * A user rename is detected by its newer event sequence and must win.
   */
  /** Apply one backend-pushed title; public for title-policy tests and adapters. */
  applyBackendTitle(agent: Agent, title: string): void {
    const normalized = title.trim()
    if (normalized === '') return
    const service = this.titleService()
    if (service === undefined) {
      this.logger.debug?.('acp-bridge: sessionTitle service is unavailable; backend title ignored')
      return
    }
    const session = agent.session
    const id = String(session.id)
    const current = service.get(session)
    if (current?.title === normalized) {
      this.appliedTitles.set(id, { title: current.title, eventSeq: current.eventSeq })
      return
    }
    const previous = this.appliedTitles.get(id)
    if (current?.source.kind === 'user' && (previous === undefined || current.eventSeq !== previous.eventSeq)) {
      this.logger.debug?.(`acp-bridge: keeping the user title for ${id}; backend title "${normalized}" ignored`)
      return
    }
    this.applyingBackendTitle.add(id)
    try {
      const snapshot: SessionTitleSnapshot = service.rename(session, normalized)
      this.appliedTitles.set(id, { title: snapshot.title, eventSeq: snapshot.eventSeq })
      this.logger.debug?.(`acp-bridge: applied backend title for ${id}: ${snapshot.title}`)
    } catch (error) {
      this.logger.debug?.(`acp-bridge: could not apply backend title for ${id}: ${message(error)}`)
    } finally {
      this.applyingBackendTitle.delete(id)
    }
  }

  private async resolveCwd(agent: Agent): Promise<string> {
    const wd = this.workingDirectory ?? (this.ctx.get('workingDirectory', false) as WorkingDirectoryFace | undefined)
    // Prefer read-only `workingDirectory.get()` so opening/resuming a session
    // whose worktree directory was deleted never triggers `ensure()` to silently
    // revert the session back to `header.cwd` before DSH Forge offers restoration.
    if (typeof wd?.get === 'function') {
      const fromService = wd.get(agent.session)
      if (fromService !== undefined && fromService !== '') return fromService
    } else if (wd !== undefined && typeof wd.ensure === 'function') {
      try {
        const cwd = await wd.ensure(agent, this.landingClient.signal)
        if (cwd !== undefined && cwd !== '') return cwd
      } catch (error) {
        this.logger.debug(`acp-bridge: workingDirectory.ensure failed, using session header cwd: ${message(error)}`)
      }
    }
    const headerCwd = agent.session.header.cwd
    if (headerCwd !== undefined && headerCwd !== '') return headerCwd
    return process.cwd()
  }

  private async resolveCurrentCwdForBinding(agent: Agent, signal?: AbortSignal): Promise<string | undefined> {
    const wd = this.workingDirectory ?? (this.ctx.get('workingDirectory', false) as WorkingDirectoryFace | undefined)
    if (typeof wd?.get === 'function') {
      const fromService = wd.get(agent.session)
      if (fromService !== undefined && fromService !== '') return fromService
    } else if (wd !== undefined && typeof wd.ensure === 'function') {
      const effectiveSignal = signal === undefined
        ? this.landingClient.signal
        : AbortSignal.any([this.landingClient.signal, signal])
      try {
        const ensured = await wd.ensure(agent, effectiveSignal)
        if (ensured !== undefined && ensured !== '') return ensured
      } catch (error) {
        if (signal?.aborted) throw error
        this.logger.debug(`acp-bridge: workingDirectory.ensure failed during cwd sync: ${message(error)}`)
      }
    }
    const headerCwd = agent.session.header.cwd
    return headerCwd !== undefined && headerCwd !== '' ? headerCwd : undefined
  }

  private protocolCacheKey(backend: ResolvedBackend): string {
    const readiness = this.readiness.get(backend.id)
    return readiness?.fingerprint ?? readiness?.resolvedPath ?? backend.command
  }

  private prefersV1ForBackend(backend: ResolvedBackend): boolean {
    const cached = this.negotiatedV1Fingerprints.get(backend.id)
    return cached !== undefined && cached === this.protocolCacheKey(backend)
  }

  private recordNegotiatedProtocol(backend: ResolvedBackend, version: AcpProtocolVersion): void {
    if (version === 1) {
      this.negotiatedV1Fingerprints.set(backend.id, this.protocolCacheKey(backend))
    } else {
      this.negotiatedV1Fingerprints.delete(backend.id)
    }
  }

  private projectionForPreset(presetId: string): { backend: string; label: string; icon: string } | undefined {
    return this.projectionForBackend(this.backendByPreset.get(presetId))
  }

  private projectionForBackend(backend: ResolvedBackend | undefined): { backend: string; label: string; icon: string } | undefined {
    if (backend === undefined) return undefined
    return { backend: backend.id, label: backend.label, icon: normalizeIconKey(backend.icon, backend.id) }
  }
}

/** Spawner used when the host has no subprocess service: fails with a clear error. */
function unavailableSpawner(): AcpProcessSpawner {
  const fail = async (): Promise<never> => {
    throw new BridgeError('ACP_DISPOSED', 'The host subprocess service is unavailable; ACP CLIs cannot be started')
  }
  return {
    resolveExecutable: fail,
    spawn: () => {
      throw new BridgeError('ACP_DISPOSED', 'The host subprocess service is unavailable; ACP CLIs cannot be started')
    },
  }
}

function awaitWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onAbortValue: () => T,
): Promise<T> {
  if (signal === undefined) return promise
  if (signal.aborted) return Promise.resolve(onAbortValue())
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup()
      resolve(onAbortValue())
    }
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        cleanup()
        resolve(value)
      },
      error => {
        cleanup()
        reject(error)
      },
    )
  })
}

function isAdmittedPromptSource(kind: string): boolean {
  return kind === 'user' || kind === 'schedule'
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function backendFingerprint(backends: readonly ResolvedBackend[]): string {
  return JSON.stringify(backends.map(b => [b.id, b.label, b.command, b.args, b.env, b.dialect, b.icon, b.presetId, b.idleTimeoutMs, b.promptTimeoutMs, b.resume]))
}

function backendQuotaSignature(backend: ResolvedBackend): string {
  return JSON.stringify([backend.command, backend.args, backend.env, backend.dialect])
}

export type { ApprovalOutcome }
