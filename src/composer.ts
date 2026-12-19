import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { z } from 'zod'
import { formatStderrTail, isAcpError, isAbortError } from './acp/errors'
import type { AcpSessionOption } from './acp/interaction'
import { filterStderrNoise } from './backends/registry'
import type { AcpBridgeService } from './bridge'
import { isBridgeError } from './errors'
import { composerNamespace, composerRemoteWith } from './composer-contract'
import type {
  ComposerActionKind,
  ComposerActionResult,
  ComposerChange,
  ComposerDiagnosticsResult,
  ComposerExtraOption,
  ComposerOption,
  ComposerSessionState,
  ComposerSettings,
} from './composer-contract'
import { categorizeErrorCode, isRetryableProblemCode } from './shared/error-catalog'
import type { StructuredProblem } from './shared/error-catalog'
import { inspectLinkedWorktree } from './worktree'

const option: z.ZodType<ComposerOption> = z.object({
  currentValue: z.string(),
  mutable: z.literal(false).optional(),
  options: z.array(z.object({ value: z.string(), name: z.string(), description: z.string().nullish() })),
})
const extraOption: z.ZodType<ComposerExtraOption> = z.object({
  id: z.string(),
  name: z.string(),
  category: z.string().optional(),
  currentValue: z.string(),
  mutable: z.literal(false).optional(),
  options: z.array(z.object({ value: z.string(), name: z.string(), description: z.string().nullish() })),
})
const problemSchema = z.object({
  id: z.string(),
  code: z.string(),
  category: z.enum(['binary_missing', 'auth_required', 'quota_exceeded', 'session_limit', 'paused', 'timeout', 'protocol', 'agent_error']).optional(),
  phase: z.string().optional(),
  rpcCode: z.number().int().optional(),
  message: z.string().optional(),
  hint: z.string().optional(),
  installCommand: z.string().optional(),
  loginCommand: z.string().optional(),
  retryable: z.boolean().optional(),
})
const quotaMeterSchema = z.object({
  meterId: z.string(),
  label: z.string().optional(),
  usedPercent: z.number().optional(),
  used: z.number().optional(),
  limit: z.number().optional(),
  remaining: z.number().optional(),
  unit: z.string().optional(),
  window: z.string().optional(),
  resetsAt: z.string().optional(),
  status: z.string().optional(),
})
const quotaPoolSchema = z.object({
  poolId: z.string(),
  label: z.string().optional(),
  description: z.string().optional(),
  state: z.string().optional(),
  meters: z.array(quotaMeterSchema),
})
const quotaSnapshotSchema = z.object({
  pools: z.array(quotaPoolSchema),
  updatedAt: z.number(),
  source: z.enum(['protocol', 'meta', 'probe']).optional(),
  note: z.string().optional(),
})
const sessionStateSchema: z.ZodType<ComposerSessionState> = z.object({
  sessionId: z.string(),
  backend: z.string(),
  cwd: z.string(),
  connectionPhase: z.string(),
  turnPhase: z.string(),
  activeTools: z.number().int().nonnegative(),
  paused: z.boolean(),
  worktreeMissing: z.literal(true).optional(),
  processId: z.number().int().optional(),
  acpSessionId: z.string().optional(),
  agentInfo: z.object({ name: z.string(), version: z.string() }).optional(),
  notice: z.object({ reason: z.string(), message: z.string(), at: z.number() }).optional(),
  selectedOptions: z.object({
    model: z.string().optional(),
    mode: z.string().optional(),
    thought_level: z.string().optional(),
    configOptions: z.record(z.string(), z.string()).optional(),
  }).optional(),
  availableCommands: z.array(z.object({
    name: z.string(),
    description: z.string().optional(),
    inputHint: z.string().optional(),
  })).optional(),
  activeToolTitles: z.array(z.string()).optional(),
  plan: z.array(z.object({
    content: z.string(),
    status: z.string().optional(),
    priority: z.string().optional(),
  })).optional(),
  contextUsage: z.object({
    used: z.number().int().nonnegative(),
    size: z.number().int().positive(),
  }).nullable().optional(),
  sessionCost: z.object({
    amount: z.number().finite().nonnegative(),
    currency: z.string(),
  }).nullable().optional(),
  quota: quotaSnapshotSchema.nullable().optional(),
})
const schemas = {
  agent: z.string().min(1),
  backend: z.string().min(1),
  fresh: z.boolean(),
  change: z.union([
    z.strictObject({ category: z.enum(['model', 'mode', 'thought_level']), value: z.string().max(4096) }),
    z.strictObject({ category: z.literal('extra'), configId: z.string().min(1).max(256), value: z.string().max(4096) }),
  ]),
  action: z.enum(['restart', 'restart_fresh', 'pause', 'resume', 'dismiss_notice', 'refresh_catalog', 'refresh_quota']),
  settings: z.object({
    model: option.optional(),
    mode: option.optional(),
    thought_level: option.optional(),
    extraOptions: z.array(extraOption).optional(),
    modelStatus: z.enum(['ready', 'loading', 'unavailable', 'error']).optional(),
    modeStatus: z.enum(['ready', 'loading', 'unavailable', 'error']).optional(),
    source: z.enum(['cache', 'discovery', 'session']).optional(),
    paused: z.literal(true).optional(),
    worktreeMissing: z.literal(true).optional(),
    problem: problemSchema.optional(),
  }),
  context: z.object({ used: z.number().int().nonnegative(), size: z.number().int().positive() }).nullable(),
  sessionState: sessionStateSchema,
  actionResult: z.object({
    ok: z.boolean(),
    message: z.string().optional(),
    state: sessionStateSchema,
  }),
  diagnostics: z.object({ report: z.string() }),
}
export const composerRemote = composerRemoteWith((kind, typeSymbol) => ({
  mode: 'strict', typeSymbol, create: () => schemas[kind],
}))

function settingsOf(options: readonly AcpSessionOption[], source: ComposerSettings['source']): ComposerSettings {
  const settings: ComposerSettings = { source }
  const consumedIds = new Set<string>()
  for (const category of ['model', 'mode', 'thought_level'] as const) {
    const found = options.find(candidate => candidate.category === category)
    if (found !== undefined) {
      consumedIds.add(found.id)
      settings[category] = {
        currentValue: found.currentValue,
        options: [...found.options],
        ...(found.mutable === false ? { mutable: false } : {}),
      }
    }
  }
  const extras: ComposerExtraOption[] = []
  for (const candidate of options) {
    if (consumedIds.has(candidate.id) || candidate.options.length === 0) continue
    extras.push({
      id: candidate.id,
      name: candidate.name,
      ...(candidate.category === undefined ? {} : { category: candidate.category }),
      currentValue: candidate.currentValue,
      options: [...candidate.options],
      ...(candidate.mutable === false ? { mutable: false } : {}),
    })
  }
  if (extras.length > 0) settings.extraOptions = extras
  settings.modelStatus = settings.model !== undefined ? 'ready' : 'unavailable'
  settings.modeStatus = settings.mode !== undefined ? 'ready' : 'unavailable'
  return settings
}

const CATALOG_TTL_MS = 30_000
const DEFAULT_L2_TTL_MS = 24 * 60 * 60 * 1000
const MAX_CATALOGS = 64

export class AcpComposerService extends TypertRemoteService {
  private readonly catalogs = new Map<string, { settings: ComposerSettings; expires: number }>()
  constructor(private readonly context: Context, private readonly bridge: AcpBridgeService) {
    super(context, composerNamespace)
  }

  private assertBackend(agent: Agent, backend: string): void {
    const current = agent.model.current()
    if (current?.provider !== 'acp' || current.model !== backend) {
      throw new Error('The ACP backend for this session has changed')
    }
  }

  private cacheKey(backend: string, cwd: string): { key: string; fingerprint: string } {
    const fingerprint = this.bridge.readinessFingerprint?.(backend) ?? backend
    return { key: JSON.stringify([backend, fingerprint, cwd]), fingerprint }
  }

  private readCachedSettings(key: string): ComposerSettings | undefined {
    const l1 = this.catalogs.get(key)
    if (l1 !== undefined && l1.expires > Date.now()) {
      return l1.settings
    }
    const l2Ttl = this.bridge.catalogCacheTtlMs ?? DEFAULT_L2_TTL_MS
    const l2 = this.bridge.cacheStore?.getCatalog(key, l2Ttl)
    if (l2 === undefined || (l2.model === undefined && l2.mode === undefined)) return undefined
    const restored: ComposerSettings = {
      ...(l2.model === undefined ? {} : { model: l2.model }),
      ...(l2.mode === undefined ? {} : { mode: l2.mode }),
    }
    this.catalogs.delete(key)
    this.catalogs.set(key, { settings: restored, expires: Date.now() + CATALOG_TTL_MS })
    return restored
  }

  private readCachedSettingsForCwd(agent: Agent, backend: string, cwd: string): ComposerSettings | undefined {
    const direct = this.readCachedSettings(this.cacheKey(backend, cwd).key)
    if (direct !== undefined) return direct
    const repoRoot = this.bridge.worktreeRepositoryRoot?.(agent, cwd) ?? inspectLinkedWorktree(cwd)?.repositoryRoot
    if (repoRoot === undefined || repoRoot === cwd) return undefined
    return this.readCachedSettings(this.cacheKey(backend, repoRoot).key)
  }

  async list(agent: Agent, backend: string, fresh: boolean, signal: AbortSignal): Promise<ComposerSettings> {
    this.assertBackend(agent, backend)
    const start = performance.now()
    let resolvedBinding: Awaited<ReturnType<AcpBridgeService['bindingForCommand']>> | undefined
    try {
      signal.throwIfAborted()
      const binding = await this.bridge.bindingForCommand(agent)
      resolvedBinding = binding
      await binding.syncLatestCwd?.(signal)
      signal.throwIfAborted()
      this.assertBackend(agent, backend)
      const cached = this.readCachedSettingsForCwd(agent, backend, binding.cwd)
      if (binding.paused) {
        return { ...(cached ?? {}), source: 'cache', paused: true }
      }
      const missingWorktree = this.bridge.missingWorktreeFor?.(agent, binding.cwd)
      if (missingWorktree !== undefined) {
        // Keep the composer quiet while DSH Forge presents its missing-worktree
        // restoration card instead of spawning a doomed CLI process.
        return {
          ...(cached ?? {}),
          modelStatus: cached?.model !== undefined ? 'ready' : 'unavailable',
          modeStatus: cached?.mode !== undefined ? 'ready' : 'unavailable',
          ...(cached === undefined ? {} : { source: 'cache' }),
          worktreeMissing: true,
        }
      }
      const prewarmQuotaIfNeeded = (): void => {
        if (this.bridge.quotaFor?.(backend) === undefined) {
          void this.bridge.refreshQuota?.(backend, { cwd: binding.cwd })
        }
      }
      const live = binding.confirmedOptions
      if (live !== undefined) {
        prewarmQuotaIfNeeded()
        return settingsOf(live, 'session')
      }
      if (!fresh && cached !== undefined) {
        prewarmQuotaIfNeeded()
        return { ...cached, source: 'cache' }
      }
      const { options, confirmed } = await binding.loadOptions(signal)
      signal.throwIfAborted()
      this.assertBackend(agent, backend)
      prewarmQuotaIfNeeded()
      const settings = settingsOf(options, confirmed ? 'session' : 'discovery')
      const resolvedCache = this.cacheKey(backend, binding.cwd)
      this.cache(resolvedCache.key, backend, resolvedCache.fingerprint, binding.cwd, settings)
      return settings
    } catch (error) {
      if (signal.aborted || isAbortError(error)) throw error
      const failure = isAcpError(error) ? error : undefined
      const bridgeFailure = isBridgeError(error) ? error : undefined
      const code = failure?.code ?? bridgeFailure?.code ?? (error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'ACP_SETTINGS_LOAD_FAILED')
      const id = failure?.diagnosticId ?? randomUUID().slice(0, 8)
      const phase = failure?.phase
      const detail = filterStderrNoise(failure?.stderrTail, resolvedBinding?.dialect)
      this.context.logger.warn(`ACP settings ${id} backend=${backend} phase=${phase ?? 'binding'} code=${code} rpcCode=${failure?.jsonRpcCode ?? '-'} elapsedMs=${Math.round(performance.now() - start)}`)
      if (detail) this.context.logger.debug(`ACP settings ${id} stderr: ${formatStderrTail(detail, 1024, 8)}`)
      const backendConfig = this.bridge.backendForModel?.(backend)
      const hint = failure?.hint ?? bridgeFailure?.hint
      const problem: StructuredProblem = {
        id,
        code,
        category: categorizeErrorCode(code),
        retryable: failure?.recoverable === true || bridgeFailure?.recoverable === true || isRetryableProblemCode(code),
        ...(phase === undefined ? {} : { phase }),
        ...(failure?.jsonRpcCode === undefined ? {} : { rpcCode: failure.jsonRpcCode }),
        message: error instanceof Error ? error.message : String(error),
        ...(hint === undefined ? {} : { hint }),
        ...(code === 'ACP_BINARY_NOT_FOUND' && backendConfig?.installHint !== undefined
          ? { installCommand: backendConfig.installHint }
          : {}),
        ...(code === 'ACP_AUTH_REQUIRED' && backendConfig?.authHint !== undefined
          ? { loginCommand: backendConfig.authHint }
          : {}),
      }
      return { modelStatus: 'error', modeStatus: 'error', problem }
    }
  }

  private cache(key: string, backend: string, fingerprint: string, cwd: string, settings: ComposerSettings): void {
    const { model, mode } = settings
    if (model === undefined && mode === undefined) {
      this.catalogs.delete(key)
      return
    }
    // Reasoning options and selections remain strictly session-scoped so siblings never leak.
    const cacheable: ComposerSettings = {
      ...(model === undefined ? {} : { model }),
      ...(mode === undefined ? {} : { mode }),
    }
    this.catalogs.delete(key)
    this.catalogs.set(key, { settings: cacheable, expires: Date.now() + CATALOG_TTL_MS })
    if (this.catalogs.size > MAX_CATALOGS) {
      const oldest = this.catalogs.keys().next().value
      if (oldest !== undefined) this.catalogs.delete(oldest)
    }
    const ttl = this.bridge.catalogCacheTtlMs ?? DEFAULT_L2_TTL_MS
    if (ttl > 0 && this.bridge.cacheStore !== undefined) {
      const caps = this.bridge.promptCapabilitiesFor?.(backend)
      void this.bridge.cacheStore.putCatalog({
        key,
        backend,
        executableFingerprint: fingerprint,
        cwd,
        ...(model === undefined ? {} : { model }),
        ...(mode === undefined ? {} : { mode }),
        ...(caps === undefined ? {} : { promptCapabilities: caps }),
        updatedAt: Date.now(),
      })
    }
  }

  contextUsage(agent: Agent, backend: string, signal: AbortSignal) {
    signal.throwIfAborted()
    this.assertBackend(agent, backend)
    return this.bridge.bindingFor?.(agent.session.id)?.contextUsage ?? null
  }

  async select(agent: Agent, backend: string, change: ComposerChange, signal: AbortSignal): Promise<ComposerSettings> {
    this.assertBackend(agent, backend)
    if (agent.status === 'running') throw new Error('Stop or wait for the current ACP turn before changing settings')
    return agent.runMaintenance(async maintenanceSignal => {
      this.assertBackend(agent, backend)
      const binding = await this.bridge.bindingForCommand(agent)
      if (binding.promptOpen) throw new Error('Stop or wait for the current ACP turn before changing settings')
      const lifetime = AbortSignal.any([signal, maintenanceSignal])
      if (change.category === 'extra') {
        if (typeof (binding as { selectConfigOption?: unknown }).selectConfigOption === 'function') {
          await binding.selectConfigOption(change.configId, change.value, lifetime)
          this.assertBackend(agent, backend)
          const updated = binding.confirmedOptions
          if (updated !== undefined) return settingsOf(updated, 'session')
        }
        const client = await binding.ensureClient(lifetime)
        this.assertBackend(agent, backend)
        await client.selectOptionById(change.configId, change.value, lifetime)
        return settingsOf(client.options, 'session')
      }
      if (typeof (binding as { selectOption?: unknown }).selectOption === 'function') {
        await binding.selectOption(change.category, change.value, lifetime)
        this.assertBackend(agent, backend)
        const updated = binding.confirmedOptions
        if (updated !== undefined) return settingsOf(updated, 'session')
      }
      const client = await binding.ensureClient(lifetime)
      this.assertBackend(agent, backend)
      const option = client.options.find(candidate => candidate.category === change.category)
      if (option === undefined || option.mutable === false) {
        throw new Error(
          binding.dialect?.describeUnavailableOption?.(change.category, client.options)
            ?? `This backend does not advertise an ACP ${change.category} selector`,
        )
      }
      await client.selectOption(option, change.value, lifetime)
      return settingsOf(client.options, 'session')
    })
  }

  sessionState(agent: Agent, backend: string, signal: AbortSignal): ComposerSessionState {
    signal.throwIfAborted()
    this.assertBackend(agent, backend)
    return this.snapshotOf(agent, backend)
  }

  async *subscribeSession(
    agent: Agent,
    backend: string,
    signal: AbortSignal,
  ): AsyncGenerator<ComposerSessionState> {
    signal.throwIfAborted()
    this.assertBackend(agent, backend)
    let wake: (() => void) | undefined
    let dirty = false
    let attachedUnsubscribe: (() => void) | undefined
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    const attach = (): boolean => {
      if (attachedUnsubscribe !== undefined) return false
      const binding = this.bridge.bindingFor?.(agent.session.id)
      if (binding !== undefined && typeof (binding as { onStateChange?: unknown }).onStateChange === 'function') {
        attachedUnsubscribe = binding.onStateChange(() => {
          dirty = true
          const fn = wake
          wake = undefined
          fn?.()
        })
        return true
      }
      return false
    }
    try {
      attach()
      yield this.snapshotOf(agent, backend)
      while (!signal.aborted) {
        const newlyAttached = attach()
        if (!dirty && !newlyAttached) {
          await new Promise<void>(resolve => {
            const finish = () => {
              clearTimeout(retryTimer)
              retryTimer = undefined
              signal.removeEventListener('abort', onAbort)
              if (wake === finish) wake = undefined
              resolve()
            }
            const onAbort = () => finish()
            wake = finish
            signal.addEventListener('abort', onAbort, { once: true })
            if (attachedUnsubscribe === undefined) {
              retryTimer = setTimeout(finish, 250)
              retryTimer.unref?.()
            }
          })
        }
        if (signal.aborted) return
        const shouldYield = dirty || attach()
        dirty = false
        if (!shouldYield) continue
        const current = agent.model.current()
        if (current?.provider !== 'acp' || current.model !== backend) return
        yield this.snapshotOf(agent, backend)
      }
    } finally {
      clearTimeout(retryTimer)
      attachedUnsubscribe?.()
    }
  }

  async action(
    agent: Agent,
    backend: string,
    action: ComposerActionKind,
    signal: AbortSignal,
  ): Promise<ComposerActionResult> {
    signal.throwIfAborted()
    this.assertBackend(agent, backend)
    const binding = await this.bridge.bindingForCommand(agent)
    switch (action) {
      case 'restart':
        if (binding.promptOpen) {
          agent.cancel({ kind: 'user' }, { keepInbox: true })
        }
        await binding.restart(false)
        return { ok: true, message: `${binding.backend.label} restarted`, state: this.snapshotOf(agent, backend) }
      case 'restart_fresh':
        if (binding.promptOpen) {
          agent.cancel({ kind: 'user' }, { keepInbox: true })
        }
        await binding.restart(true)
        return { ok: true, message: `${binding.backend.label} restarted with fresh context`, state: this.snapshotOf(agent, backend) }
      case 'pause':
        await binding.setPaused(true)
        if (binding.promptOpen) {
          agent.cancel({ kind: 'user' }, { keepInbox: true })
          await binding.cancel()
        } else {
          await binding.shutdownClient()
        }
        return { ok: true, message: 'ACP session paused', state: this.snapshotOf(agent, backend) }
      case 'resume':
        if (binding.paused) {
          await agent.whenIdle()
          signal.throwIfAborted()
          await agent.runMaintenance(async () => {
            await binding.setPaused(false)
          })
        }
        return { ok: true, message: 'ACP session resumed', state: this.snapshotOf(agent, backend) }
      case 'dismiss_notice':
        binding.dismissNotice()
        return { ok: true, state: this.snapshotOf(agent, backend) }
      case 'refresh_catalog': {
        const { key } = this.cacheKey(backend, binding.cwd)
        this.catalogs.delete(key)
        await this.bridge.cacheStore?.deleteCatalog(key)
        return { ok: true, state: this.snapshotOf(agent, backend) }
      }
      case 'refresh_quota': {
        await this.bridge.refreshQuota?.(backend, { force: true, cwd: binding.cwd, signal })
        return { ok: true, state: this.snapshotOf(agent, backend) }
      }
    }
  }

  diagnostics(agent: Agent, backend: string, signal: AbortSignal): ComposerDiagnosticsResult {
    signal.throwIfAborted()
    this.assertBackend(agent, backend)
    return { report: this.bridge.diagnosticsReport?.(String(agent.session.id)) ?? '' }
  }

  private snapshotOf(agent: Agent, backend: string): ComposerSessionState {
    const binding = this.bridge.bindingFor?.(agent.session.id)
    if (binding !== undefined && typeof binding.sessionSnapshot === 'function') {
      const snap = binding.sessionSnapshot()
      const worktreeMissing = this.bridge.missingWorktreeFor?.(agent, snap.cwd) !== undefined
      return {
        sessionId: snap.sessionId,
        backend: snap.backend,
        cwd: snap.cwd,
        connectionPhase: snap.fsm.connectionPhase,
        turnPhase: snap.fsm.turnPhase,
        activeTools: snap.fsm.activeTools,
        paused: snap.paused,
        ...(worktreeMissing ? { worktreeMissing: true } : {}),
        ...(snap.processId === undefined ? {} : { processId: snap.processId }),
        ...(snap.acpSessionId === undefined ? {} : { acpSessionId: snap.acpSessionId }),
        ...(snap.agentInfo === undefined ? {} : { agentInfo: snap.agentInfo }),
        ...(snap.fsm.notice === undefined ? {} : { notice: snap.fsm.notice }),
        selectedOptions: snap.selectedOptions,
        availableCommands: snap.availableCommands,
        ...(snap.activeToolTitles === undefined ? {} : { activeToolTitles: [...snap.activeToolTitles] }),
        ...(snap.plan === undefined ? {} : { plan: [...snap.plan] }),
        ...(snap.contextUsage === undefined ? {} : { contextUsage: snap.contextUsage }),
        ...(snap.sessionCost === undefined ? {} : { sessionCost: snap.sessionCost }),
        ...(snap.quota === undefined ? {} : { quota: snap.quota }),
      }
    }
    const cachedQuota = this.bridge.quotaFor?.(backend)
    return {
      sessionId: String(agent.session.id),
      backend,
      cwd: '',
      connectionPhase: 'detached',
      turnPhase: 'idle',
      activeTools: 0,
      paused: false,
      ...(cachedQuota === undefined ? {} : { quota: cachedQuota }),
    }
  }
}
