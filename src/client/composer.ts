import type { SessionInput } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { AcpContextUsage } from '../acp/types'
import { composerNamespace, composerRemoteWith } from '../composer-contract'
import type {
  ComposerActionKind,
  ComposerActionResult,
  ComposerChange,
  ComposerDiagnosticsResult,
  ComposerSessionState,
  ComposerSettings,
} from '../composer-contract'
import { formatProblemTag } from '../shared/error-catalog'
import { createHeaderPill } from './components/header-pill'
import { createStatusDock } from './components/status-dock'
import { installAcpContextProjections } from './host-compat/context-projection-bridge'
import type { ContextPressure, ProjectionsFace } from './host-compat/context-projection-bridge'
import { renderWithErrorBoundary } from './host-compat/error-boundary'
import type { ReactBoundaryRuntime } from './host-compat/error-boundary'
import { mountModelDirectoryBridge } from './host-compat/model-directory-bridge'
import type { CallResult, ModelChoice, ModelDirectory, ModelState, Observable, Selection } from './host-compat/model-directory-bridge'
import { mountPermissionSlotBridge } from './host-compat/permission-slot-bridge'
import type { NativeSlotEntry } from './host-compat/permission-slot-bridge'
import type { DshUiPrimitives } from './host-compat/ui-primitives'
import type { ClientContextLike } from './index'

export type { NativeSlotEntry }

export interface ComposerRemote {
  list(sessionId: string, backend: string, fresh: boolean, signal: AbortSignal): Promise<CallResult<ComposerSettings>>
  select(sessionId: string, backend: string, change: ComposerChange, signal: AbortSignal): Promise<CallResult<ComposerSettings>>
  contextUsage(sessionId: string, backend: string, signal: AbortSignal): Promise<CallResult<AcpContextUsage | null>>
  sessionState?(sessionId: string, backend: string, signal: AbortSignal): Promise<CallResult<ComposerSessionState>>
  subscribeSession?(sessionId: string, backend: string, signal: AbortSignal): AsyncIterable<ComposerSessionState>
  action?(sessionId: string, backend: string, action: ComposerActionKind, signal: AbortSignal): Promise<CallResult<ComposerActionResult>>
  diagnostics?(sessionId: string, backend: string, signal: AbortSignal): Promise<CallResult<ComposerDiagnosticsResult>>
}

/** Reactive handle for `remote.acpComposer` so composer bridges can install before `$mount()` finishes. */
export interface ComposerRemoteSource {
  get(): ComposerRemote | undefined
  subscribe(notify: () => void): () => void
}

export interface MutableComposerRemoteSource extends ComposerRemoteSource {
  set(next: ComposerRemote | undefined): void
}

export function createComposerRemoteSource(initial?: ComposerRemote): MutableComposerRemoteSource {
  let current = initial
  const listeners = new Set<() => void>()
  return {
    get: () => current,
    set(next) {
      if (current === next) return
      current = next
      for (const notify of [...listeners]) {
        try {
          notify()
        } catch {
          /* isolate subscriber failures */
        }
      }
    },
    subscribe(notify) {
      listeners.add(notify)
      return () => { listeners.delete(notify) }
    },
  }
}

interface Binding {
  session: Observable<{ running: boolean }> & { projections: ProjectionsFace }
}

interface ComposerScope {
  get(key: 'conversation'): { input: { for(scope: ComposerScope): SessionInput } } | undefined
  effect(callback: () => () => void, label: string): unknown
}

export interface ComposerContext {
  sessions: {
    scope(sessionId: string): ComposerScope | undefined
    binding(sessionId: string): Binding | undefined
  }
  modelDirectories: { directoryFor(sessionId: string): ModelDirectory }
  remote?: {
    $mount?(contribution: typeof composerRemote): Promise<unknown>
    [composerNamespace]?: ComposerRemote
  }
}

type ReactFace = ReactBoundaryRuntime & {
  useSyncExternalStore<T>(subscribe: Observable<T>['subscribe'], getSnapshot: () => T): T
  useState?<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void]
}

type Route = { backend: string; label: string }
type SettingsState = {
  route?: Route
  settings?: ComposerSettings
  model: ModelState
  sessionState?: ComposerSessionState
}

const INITIAL_MODEL: ModelState = { groups: [], current: null, routable: null, status: 'idle', pending: null, failures: [], error: null }
const INITIAL: SettingsState = { model: INITIAL_MODEL }
const CONTEXT_REFRESH_MS = 1000
const SESSION_POLL_MS = 3000
const DOCK_SLOT = 'conversation.input.dock'
const HEADER_SLOT = 'conversation.session.header.utilities'

export const composerRemote = composerRemoteWith((_kind, typeSymbol) => ({
  // The client uses JSON transport metadata. The Host owns input validation.
  mode: 'strict', typeSymbol, create: () => ({ parse: value => value }),
}))

function readRoute(value: unknown): Route | undefined {
  if (typeof value !== 'object' || value === null || !('backend' in value) || typeof value.backend !== 'string') return
  return { backend: value.backend, label: 'label' in value && typeof value.label === 'string' ? value.label : value.backend }
}

function readModelSelectionRoute(value: unknown, previous?: Route): Route | undefined {
  if (typeof value !== 'object' || value === null || !('next' in value)) return undefined
  const next = (value as { next?: unknown }).next
  if (typeof next !== 'object' || next === null) return undefined
  const provider = 'provider' in next ? (next as { provider?: unknown }).provider : undefined
  const model = 'model' in next ? (next as { model?: unknown }).model : undefined
  if (provider !== 'acp' || typeof model !== 'string' || model === '') return undefined
  return { backend: model, label: previous?.backend === model ? previous.label : model }
}

function failure(error: unknown): CallResult<never> {
  return { ok: false, error: { code: 'acp/composer', message: error instanceof Error ? error.message : String(error) } }
}

function isRemoteSource(value: ComposerRemote | ComposerRemoteSource): value is ComposerRemoteSource {
  return typeof (value as ComposerRemoteSource).get === 'function'
    && typeof (value as ComposerRemoteSource).subscribe === 'function'
}

export class ComposerState {
  private readonly remoteSource: ComposerRemoteSource
  private snapshot: SettingsState = INITIAL
  private pressure?: ContextPressure
  private sessionStateValue?: ComposerSessionState
  private contextInFlight = false
  private readonly listeners = new Set<() => void>()
  private readonly lifetime = new AbortController()
  private routeLifetime = new AbortController()
  private loading?: Promise<CallResult<ComposerSettings>>
  private changing = false
  private routeGeneration = 0
  private requestGeneration = 0
  private streamActive = false
  private lastConnectedRemote?: ComposerRemote
  private readonly onSyncTimers: () => void

  constructor(
    private readonly sessionId: string,
    remoteInput: ComposerRemote | ComposerRemoteSource,
    scope: ComposerScope,
    session: Binding['session'],
    owner: AbortSignal,
    private readonly t?: (key: string) => string,
  ) {
    this.remoteSource = isRemoteSource(remoteInput) ? remoteInput : createComposerRemoteSource(remoteInput)
    const projection = session.projections.faceOf('acp')
    const modelSelectionProjection = typeof session.projections.faceOf === 'function'
      ? session.projections.faceOf('modelSelection')
      : undefined
    let running = session.getSnapshot().running
    let contextTimer: ReturnType<typeof setInterval> | undefined
    let stateTimer: ReturnType<typeof setInterval> | undefined
    const syncTimers = () => {
      if (running && this.snapshot.route !== undefined && !this.streamActive && this.remoteSource.get() !== undefined) {
        contextTimer ??= setInterval(() => { void this.refreshContext() }, CONTEXT_REFRESH_MS)
        stateTimer ??= setInterval(() => { void this.refreshSessionState() }, SESSION_POLL_MS)
      } else {
        clearInterval(contextTimer)
        clearInterval(stateTimer)
        contextTimer = undefined
        stateTimer = undefined
      }
    }
    this.onSyncTimers = syncTimers

    const startRouteWork = (route: Route, routeGen: number) => {
      const remote = this.remoteSource.get()
      if (remote === undefined) return
      this.lastConnectedRemote = remote
      syncTimers()
      void this.load()
      if (typeof remote.subscribeSession === 'function') {
        void this.consumeSessionStream(remote, route, routeGen, this.routeLifetime.signal)
      } else {
        void this.refreshSessionState()
      }
    }

    const resolveRoute = (): Route | undefined => {
      const acpRaw = projection.getSnapshot()
      const parsedAcp = readRoute(acpRaw)
      if (parsedAcp !== undefined) return parsedAcp
      // Explicit `null` means Host computed non-ACP for this session.
      if (acpRaw === null) return undefined
      // `acpRaw === undefined`: projection not seeded yet or temporarily cleared by `connection/reset`.
      const modelSelRaw = modelSelectionProjection?.getSnapshot()
      const fromModelSel = readModelSelectionRoute(modelSelRaw, this.snapshot.route)
      if (fromModelSel !== undefined) return fromModelSel
      // When both projections are simultaneously `undefined` (ProjectionValueStore.clear()
      // on connection/reset), retain the active ACP route until the fresh baseline lands.
      if (modelSelRaw === undefined && this.snapshot.route !== undefined) return this.snapshot.route
      return undefined
    }

    const sync = () => {
      if (this.lifetime.signal.aborted) return
      const route = resolveRoute()
      if (route?.backend === this.snapshot.route?.backend) {
        if (route !== undefined && this.snapshot.route !== undefined && route.label !== this.snapshot.route.label) {
          this.publish(route, this.snapshot.settings, this.snapshot.model.status, this.snapshot.model.pending, this.snapshot.model.error)
        }
        return
      }
      const routeGen = ++this.routeGeneration
      ++this.requestGeneration
      this.routeLifetime.abort()
      this.routeLifetime = new AbortController()
      this.loading = undefined
      this.contextInFlight = false
      this.pressure = undefined
      this.sessionStateValue = undefined
      this.streamActive = false
      this.lastConnectedRemote = undefined
      this.publish(route, undefined, route === undefined ? 'idle' : 'loading')
      syncTimers()
      if (route !== undefined) {
        startRouteWork(route, routeGen)
      }
    }

    const onRemoteChange = () => {
      if (this.lifetime.signal.aborted) return
      const remote = this.remoteSource.get()
      syncTimers()
      if (remote === undefined || remote === this.lastConnectedRemote) return
      const route = this.snapshot.route
      if (route === undefined) return
      startRouteWork(route, this.routeGeneration)
    }

    scope.effect(() => {
      const restoreContext = installAcpContextProjections(session.projections, this)
      const unsubscribeRoute = projection.subscribe(sync)
      const unsubscribeModelSelection = modelSelectionProjection !== undefined && modelSelectionProjection !== projection
        ? modelSelectionProjection.subscribe(sync)
        : undefined
      const unsubscribeRemote = this.remoteSource.subscribe(onRemoteChange)
      const unsubscribeSession = session.subscribe(() => {
        const previous = running
        running = session.getSnapshot().running
        syncTimers()
        if (previous && !running && this.snapshot.route !== undefined) {
          void this.load()
          void this.refreshSessionState()
        }
      })
      const dispose = () => {
        if (this.lifetime.signal.aborted) return
        this.lifetime.abort()
        this.routeLifetime.abort()
        owner.removeEventListener('abort', dispose)
        clearInterval(contextTimer)
        clearInterval(stateTimer)
        restoreContext()
        unsubscribeRoute()
        unsubscribeModelSelection?.()
        unsubscribeRemote()
        unsubscribeSession()
        this.pressure = undefined
        this.sessionStateValue = undefined
        if (this.snapshot.route !== undefined) this.publish(undefined, undefined, 'idle')
      }
      owner.addEventListener('abort', dispose, { once: true })
      if (owner.aborted) dispose()
      else sync()
      return dispose
    }, 'acp-bridge: composer state')
  }

  getSnapshot = (): SettingsState => this.snapshot
  getContextPressure = (): ContextPressure | undefined => this.pressure

  subscribe = (notify: () => void): (() => void) => {
    this.listeners.add(notify)
    return () => { this.listeners.delete(notify) }
  }

  private waitForRemote(signal: AbortSignal): Promise<ComposerRemote | undefined> {
    const existing = this.remoteSource.get()
    if (existing !== undefined) return Promise.resolve(existing)
    if (signal.aborted) return Promise.resolve(undefined)
    return new Promise(resolve => {
      const finish = (remote: ComposerRemote | undefined) => {
        stop()
        signal.removeEventListener('abort', onAbort)
        resolve(remote)
      }
      const onAbort = () => finish(undefined)
      const stop = this.remoteSource.subscribe(() => {
        const next = this.remoteSource.get()
        if (next !== undefined) finish(next)
      })
      signal.addEventListener('abort', onAbort, { once: true })
      const immediate = this.remoteSource.get()
      if (immediate !== undefined) finish(immediate)
    })
  }

  load(fresh = this.snapshot.model.status === 'error'): Promise<CallResult<ComposerSettings>> {
    if (this.loading !== undefined) return this.loading
    if (this.changing) return Promise.resolve({ ok: true, value: this.snapshot.settings ?? {} })
    const route = this.routeLifetime.signal
    const request = this.request(undefined, fresh).then(result =>
      !fresh && result.ok && result.value.source === 'cache' && !result.value.paused && !result.value.worktreeMissing
        && !route.aborted && !this.lifetime.signal.aborted && !this.changing
        ? this.request(undefined, true) : result,
    )
    this.loading = request
    void request.then(() => { if (this.loading === request) this.loading = undefined })
    return request
  }

  async select(change: ComposerChange): Promise<CallResult<void>> {
    if (this.changing) return failure('An ACP selection is already in progress')
    this.changing = true
    this.loading = undefined
    try {
      const result = await this.request(change)
      return result.ok ? { ok: true, value: undefined } : result
    } finally {
      this.changing = false
      if (!this.streamActive) {
        void this.refreshContext()
        void this.refreshSessionState()
      }
    }
  }

  private async consumeSessionStream(
    remote: ComposerRemote,
    route: Route,
    routeGen: number,
    routeSignal: AbortSignal,
  ): Promise<void> {
    if (typeof remote.subscribeSession !== 'function') return
    const combinedSignal = AbortSignal.any([this.lifetime.signal, routeSignal])
    this.streamActive = true
    this.onSyncTimers()
    try {
      for await (const nextState of remote.subscribeSession(this.sessionId, route.backend, combinedSignal)) {
        if (routeGen !== this.routeGeneration || combinedSignal.aborted) return
        const prevState = this.sessionStateValue
        this.sessionStateValue = nextState
        if (nextState.contextUsage !== undefined) {
          this.pressure = nextState.contextUsage === null
            ? undefined
            : { pressureTokens: nextState.contextUsage.used, contextWindow: nextState.contextUsage.size }
        }
        this.snapshot = { ...this.snapshot, sessionState: nextState }
        this.emit()
        const worktreeRecovered = prevState?.worktreeMissing === true && nextState.worktreeMissing !== true
        const cwdChanged = prevState !== undefined && prevState.cwd !== '' && nextState.cwd !== '' && prevState.cwd !== nextState.cwd
        if (!this.changing && nextState.worktreeMissing !== true && (worktreeRecovered || cwdChanged)) {
          void this.load(true)
        } else if (!this.changing && nextState.connectionPhase === 'session_ready') {
          const settings = this.snapshot.settings
          const selected = nextState.selectedOptions
          const extraDrifted = selected?.configOptions !== undefined
            && Object.entries(selected.configOptions).some(([id, value]) => {
              const live = settings?.extraOptions?.find(opt => opt.id === id)
              return live !== undefined && live.currentValue !== value
            })
          const drifted = settings?.source !== 'session'
            || (selected?.model !== undefined && settings?.model !== undefined && selected.model !== settings.model.currentValue)
            || (selected?.thought_level !== undefined && settings?.thought_level !== undefined && selected.thought_level !== settings.thought_level.currentValue)
            || (selected?.mode !== undefined && settings?.mode !== undefined && selected.mode !== settings.mode.currentValue)
            || extraDrifted
          if (drifted) void this.load()
        }
      }
    } catch {
      /* stream unavailable or closed — fall back to running-only polling */
    } finally {
      if (routeGen === this.routeGeneration) {
        this.streamActive = false
        this.onSyncTimers()
      }
    }
  }

  async refreshSessionState(): Promise<void> {
    const remote = this.remoteSource.get()
    const { route } = this.snapshot
    const routeGen = this.routeGeneration
    if (remote === undefined || route === undefined || this.lifetime.signal.aborted || typeof remote.sessionState !== 'function') return
    try {
      const res = await remote.sessionState(this.sessionId, route.backend, this.routeLifetime.signal)
      if (!res.ok || routeGen !== this.routeGeneration || this.lifetime.signal.aborted) return
      this.sessionStateValue = res.value
      this.snapshot = { ...this.snapshot, sessionState: res.value }
      this.emit()
    } catch {
      /* session state polling is best-effort */
    }
  }

  async runAction(kind: ComposerActionKind): Promise<CallResult<ComposerActionResult>> {
    const remote = this.remoteSource.get()
    const { route } = this.snapshot
    if (remote === undefined || route === undefined || typeof remote.action !== 'function') {
      return failure('The ACP session is unavailable')
    }
    try {
      const res = await remote.action(this.sessionId, route.backend, kind, this.routeLifetime.signal)
      if (!res.ok) return res
      this.sessionStateValue = res.value.state
      this.snapshot = { ...this.snapshot, sessionState: res.value.state }
      this.emit()
      if (kind === 'resume' || kind === 'refresh_catalog' || kind === 'pause') {
        void this.load(kind === 'refresh_catalog')
      }
      return res
    } catch (error) {
      return failure(error)
    }
  }

  async copyDiagnostics(): Promise<string> {
    const remote = this.remoteSource.get()
    const { route } = this.snapshot
    if (remote === undefined || route === undefined || typeof remote.diagnostics !== 'function') return ''
    try {
      const res = await remote.diagnostics(this.sessionId, route.backend, this.routeLifetime.signal)
      if (!res.ok) return ''
      const nav = (globalThis as { navigator?: { clipboard?: { writeText(text: string): Promise<void> } } }).navigator
      if (nav?.clipboard !== undefined) {
        await nav.clipboard.writeText(res.value.report).catch(() => {})
      }
      return res.value.report
    } catch {
      return ''
    }
  }

  private async request(change?: ComposerChange, fresh = false): Promise<CallResult<ComposerSettings>> {
    const { route, settings } = this.snapshot
    if (route === undefined || this.lifetime.signal.aborted) return failure('The ACP backend for this session has changed')
    const routeGen = this.routeGeneration
    const reqGen = ++this.requestGeneration
    const signal = AbortSignal.any([this.lifetime.signal, this.routeLifetime.signal])
    const pending = change?.category === 'model' ? { provider: route.backend, model: change.value }
      : change?.category === 'thought_level' && settings?.model !== undefined
        ? { provider: route.backend, model: settings.model.currentValue, reasoningEffort: change.value }
        : null
    this.publish(route, settings, change !== undefined ? 'selecting' : 'loading', pending)
    const remote = await this.waitForRemote(signal)
    if (remote === undefined || routeGen !== this.routeGeneration || reqGen !== this.requestGeneration || signal.aborted) {
      return failure('The ACP backend for this session has changed')
    }
    let result: CallResult<ComposerSettings>
    let erroredProblem: ComposerSettings['problem']
    try {
      result = change === undefined
        ? await remote.list(this.sessionId, route.backend, fresh, signal)
        : await remote.select(this.sessionId, route.backend, change, signal)
    } catch (error) {
      result = failure(error)
    }
    if (routeGen !== this.routeGeneration || reqGen !== this.requestGeneration || signal.aborted) {
      return failure('The ACP backend for this session has changed')
    }
    if (result.ok && result.value.problem !== undefined) {
      erroredProblem = result.value.problem
      const { code } = erroredProblem
      if (code === 'ACP_PAUSED') {
        const paused: ComposerSettings = { ...settings, source: 'cache', paused: true }
        this.publish(route, paused, 'ready')
        return { ok: true, value: paused }
      }
      const label = code === 'ACP_AUTH_REQUIRED'
        ? this.t?.('acpComposerAuthRequired') ?? 'Sign in to the ACP backend, then retry'
        : this.t?.('acpComposerSettingsError') ?? 'Could not load ACP model and permission settings'
      const detail = erroredProblem.message?.trim()
      const hint = erroredProblem.hint?.trim()
      const tag = formatProblemTag(erroredProblem)
      const parts = [label, detail, hint, tag ? `(${tag})` : undefined].filter(Boolean)
      result = failure(parts.join('\n'))
    }
    if (result.ok) {
      const nextSettings: ComposerSettings = change === undefined
        && result.value.source === 'session'
        && result.value.model === undefined
        && settings?.source === 'session'
        && settings.model !== undefined
        ? { ...result.value, model: settings.model, modelStatus: settings.modelStatus ?? 'ready' }
        : result.value
      if (settings?.model?.currentValue !== nextSettings.model?.currentValue) this.pressure = undefined
      this.publish(route, nextSettings, 'ready')
      if (change === undefined && nextSettings.source !== 'cache') void this.refreshContext()
    } else {
      const withProblem = erroredProblem === undefined ? settings : { ...settings, problem: erroredProblem }
      this.publish(route, withProblem, 'error', null, result.error.message)
    }
    return result
  }

  private async refreshContext(): Promise<void> {
    const remote = this.remoteSource.get()
    const { route } = this.snapshot
    const routeGen = this.routeGeneration
    if (remote === undefined || route === undefined || this.changing || this.lifetime.signal.aborted || this.contextInFlight) return
    this.contextInFlight = true
    const signal = AbortSignal.any([this.lifetime.signal, this.routeLifetime.signal])
    try {
      const result = await remote.contextUsage(this.sessionId, route.backend, signal)
      if (!result.ok || routeGen !== this.routeGeneration || this.lifetime.signal.aborted) return
      const usage = result.value
      if (usage === null) {
        if (this.pressure === undefined) return
        this.pressure = undefined
      } else {
        if (this.pressure?.pressureTokens === usage.used && this.pressure.contextWindow === usage.size) return
        this.pressure = { pressureTokens: usage.used, contextWindow: usage.size }
      }
      this.emit()
    } catch {
      // A session can be temporarily disconnected or closing.
    } finally {
      if (routeGen === this.routeGeneration) this.contextInFlight = false
    }
  }

  private emit(): void {
    for (const notify of [...this.listeners]) {
      try {
        notify()
      } catch {
        /* isolate subscriber failures */
      }
    }
  }

  private publish(
    route: Route | undefined, settings: ComposerSettings | undefined, status: ModelState['status'],
    pending: Selection | null = null, error: string | null = null,
  ): void {
    const model = settings?.model
    const effort = settings?.thought_level
    const levels = effort?.options ?? []
    const reasoning: ModelChoice['reasoning'] = levels.length === 0 || effort === undefined ? undefined : {
      efforts: levels.map(level => ({ id: level.value, name: level.name, description: level.description ?? undefined })),
      // A present default suppresses DSH's synthetic "provider default" row.
      // The explicitly reported value drives the selected row.
      defaultEffort: effort.currentValue,
    }
    const current: Selection | null = route === undefined || model === undefined || settings?.source === 'cache' ? null : {
      provider: route.backend, model: model.currentValue,
      ...(reasoning === undefined ? {} : { reasoningEffort: effort?.currentValue }),
    }
    const routable: boolean | null = current === null || model === undefined
      ? null
      : model.options.some(choice => choice.value === current.model)
    this.snapshot = {
      route,
      settings,
      ...(this.sessionStateValue === undefined ? {} : { sessionState: this.sessionStateValue }),
      model: {
        status, pending, error, failures: [],
        routable,
        groups: route === undefined || model === undefined ? [] : [{
          id: route.backend, name: route.label,
          models: model.options.map(choice => ({
            id: choice.value,
            name: settings?.source === 'discovery' && choice.value === model.currentValue
              ? `${choice.name} · ${this.t?.('acpComposerBackendDefault') ?? 'Backend default'}` : choice.name,
            ...(choice.value === model.currentValue && reasoning !== undefined ? { reasoning } : {}),
          })),
        }],
        current,
      },
    }
    this.emit()
  }
}

export function registerComposerControls(
  ctx: ClientContextLike & ComposerContext,
  React: ReactFace,
  locale: string,
  primitives?: DshUiPrimitives,
  remoteSource?: ComposerRemoteSource,
): void {
  const source = remoteSource ?? createComposerRemoteSource(ctx.remote?.[composerNamespace])
  const states = new WeakMap<Binding, ComposerState>()
  const lifetime = new AbortController()
  const safeTranslate = () => {
    try {
      return ctx.locale?.bind?.(locale)
    } catch {
      return undefined
    }
  }
  const stateFor = (id: string): ComposerState | undefined => {
    if (lifetime.signal.aborted) return undefined
    let binding: Binding | undefined
    let scope: ComposerScope | undefined
    try {
      binding = ctx.sessions?.binding?.(id)
      scope = ctx.sessions?.scope?.(id)
    } catch {
      return undefined
    }
    if (binding === undefined || scope === undefined) return undefined
    let state = states.get(binding)
    if (state === undefined) {
      state = new ComposerState(id, source, scope, binding.session, lifetime.signal, safeTranslate())
      states.set(binding, state)
    }
    return state
  }

  const registerEffect = typeof ctx.effect === 'function'
    ? (body: () => () => void, label?: string) => ctx.effect!(body, label)
    : undefined
  mountModelDirectoryBridge(ctx.modelDirectories, registerEffect, stateFor, () => lifetime.abort())
  mountPermissionSlotBridge(ctx, React, locale, stateFor)

  const boundTranslate = safeTranslate()
  const StatusDock = createStatusDock(React, boundTranslate, primitives)
  const HeaderPill = createHeaderPill(React, boundTranslate, primitives)
  const h = React.createElement

  ctx.slots.inject(DOCK_SLOT, () => ctx.slots.register({
    name: DOCK_SLOT,
    id: 'acp-status-dock',
    order: 20,
    locale,
    inject: (sessionId: string) => ({ store: stateFor(sessionId), tLocale: safeTranslate() }),
  }, props => renderWithErrorBoundary(React, StatusDock, props, () => h('span', null), props.sessionId)))

  ctx.slots.inject(HEADER_SLOT, () => ctx.slots.register({
    name: HEADER_SLOT,
    id: 'acp-header-pill',
    order: 20,
    locale,
    inject: (sessionId: string) => ({ store: stateFor(sessionId), tLocale: safeTranslate() }),
  }, props => renderWithErrorBoundary(React, HeaderPill, props, () => h('span', null), props.sessionId)))
}
