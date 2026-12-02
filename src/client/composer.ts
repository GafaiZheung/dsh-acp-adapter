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

interface ComposerRemote {
  list(sessionId: string, backend: string, fresh: boolean, signal: AbortSignal): Promise<CallResult<ComposerSettings>>
  select(sessionId: string, backend: string, change: ComposerChange, signal: AbortSignal): Promise<CallResult<ComposerSettings>>
  contextUsage(sessionId: string, backend: string, signal: AbortSignal): Promise<CallResult<AcpContextUsage | null>>
  sessionState?(sessionId: string, backend: string, signal: AbortSignal): Promise<CallResult<ComposerSessionState>>
  subscribeSession?(sessionId: string, backend: string, signal: AbortSignal): AsyncIterable<ComposerSessionState>
  action?(sessionId: string, backend: string, action: ComposerActionKind, signal: AbortSignal): Promise<CallResult<ComposerActionResult>>
  diagnostics?(sessionId: string, backend: string, signal: AbortSignal): Promise<CallResult<ComposerDiagnosticsResult>>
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
  remote: {
    $mount(contribution: typeof composerRemote): Promise<unknown>
    [composerNamespace]: ComposerRemote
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

const INITIAL_MODEL: ModelState = { groups: [], current: null, status: 'idle', pending: null, failures: [], error: null }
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

function failure(error: unknown): CallResult<never> {
  return { ok: false, error: { code: 'acp/composer', message: error instanceof Error ? error.message : String(error) } }
}

export class ComposerState {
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
  private readonly onSyncTimers: () => void

  constructor(
    private readonly sessionId: string,
    private readonly remote: ComposerRemote,
    scope: ComposerScope,
    session: Binding['session'],
    owner: AbortSignal,
    private readonly t?: (key: string) => string,
  ) {
    const projection = session.projections.faceOf('acp')
    let running = session.getSnapshot().running
    let contextTimer: ReturnType<typeof setInterval> | undefined
    let stateTimer: ReturnType<typeof setInterval> | undefined
    const syncTimers = () => {
      if (running && this.snapshot.route !== undefined && !this.streamActive) {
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
    const sync = () => {
      const route = readRoute(projection.getSnapshot())
      if (route?.backend === this.snapshot.route?.backend) return
      const routeGen = ++this.routeGeneration
      ++this.requestGeneration
      this.routeLifetime.abort()
      this.routeLifetime = new AbortController()
      this.loading = undefined
      this.contextInFlight = false
      this.pressure = undefined
      this.sessionStateValue = undefined
      this.streamActive = false
      this.publish(route, undefined, route === undefined ? 'idle' : 'loading')
      syncTimers()
      if (route !== undefined) {
        void this.load()
        if (typeof this.remote.subscribeSession === 'function') {
          void this.consumeSessionStream(route, routeGen, this.routeLifetime.signal)
        } else {
          void this.refreshSessionState()
        }
      }
    }
    scope.effect(() => {
      const restoreContext = installAcpContextProjections(session.projections, this)
      const unsubscribeRoute = projection.subscribe(sync)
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
        owner.removeEventListener('abort', dispose)
        clearInterval(contextTimer)
        clearInterval(stateTimer)
        restoreContext()
        unsubscribeRoute()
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

  load(fresh = this.snapshot.model.status === 'error'): Promise<CallResult<ComposerSettings>> {
    if (this.loading !== undefined) return this.loading
    if (this.changing) return Promise.resolve({ ok: true, value: this.snapshot.settings ?? {} })
    const route = this.routeLifetime.signal
    const request = this.request(undefined, fresh).then(result =>
      !fresh && result.ok && result.value.source === 'cache' && !result.value.paused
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

  private async consumeSessionStream(route: Route, routeGen: number, routeSignal: AbortSignal): Promise<void> {
    if (typeof this.remote.subscribeSession !== 'function') return
    const combinedSignal = AbortSignal.any([this.lifetime.signal, routeSignal])
    this.streamActive = true
    this.onSyncTimers()
    try {
      for await (const nextState of this.remote.subscribeSession(this.sessionId, route.backend, combinedSignal)) {
        if (routeGen !== this.routeGeneration || combinedSignal.aborted) return
        this.sessionStateValue = nextState
        if (nextState.contextUsage !== undefined) {
          this.pressure = nextState.contextUsage === null
            ? undefined
            : { pressureTokens: nextState.contextUsage.used, contextWindow: nextState.contextUsage.size }
        }
        this.snapshot = { ...this.snapshot, sessionState: nextState }
        this.emit()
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
    const { route } = this.snapshot
    const routeGen = this.routeGeneration
    if (route === undefined || this.lifetime.signal.aborted || typeof this.remote.sessionState !== 'function') return
    try {
      const res = await this.remote.sessionState(this.sessionId, route.backend, this.routeLifetime.signal)
      if (!res.ok || routeGen !== this.routeGeneration || this.lifetime.signal.aborted) return
      this.sessionStateValue = res.value
      this.snapshot = { ...this.snapshot, sessionState: res.value }
      this.emit()
    } catch {
      /* session state polling is best-effort */
    }
  }

  async runAction(kind: ComposerActionKind): Promise<CallResult<ComposerActionResult>> {
    const { route } = this.snapshot
    if (route === undefined || typeof this.remote.action !== 'function') {
      return failure('The ACP session is unavailable')
    }
    try {
      const res = await this.remote.action(this.sessionId, route.backend, kind, this.routeLifetime.signal)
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
    const { route } = this.snapshot
    if (route === undefined || typeof this.remote.diagnostics !== 'function') return ''
    try {
      const res = await this.remote.diagnostics(this.sessionId, route.backend, this.routeLifetime.signal)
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
    let result: CallResult<ComposerSettings>
    let erroredProblem: ComposerSettings['problem']
    try {
      result = change === undefined
        ? await this.remote.list(this.sessionId, route.backend, fresh, signal)
        : await this.remote.select(this.sessionId, route.backend, change, signal)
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
      if (settings?.model?.currentValue !== result.value.model?.currentValue) this.pressure = undefined
      this.publish(route, result.value, 'ready')
      if (change === undefined && result.value.source !== 'cache') void this.refreshContext()
    } else {
      const withProblem = erroredProblem === undefined ? settings : { ...settings, problem: erroredProblem }
      this.publish(route, withProblem, 'error', null, result.error.message)
    }
    return result
  }

  private async refreshContext(): Promise<void> {
    const { route } = this.snapshot
    const routeGen = this.routeGeneration
    if (route === undefined || this.changing || this.lifetime.signal.aborted || this.contextInFlight) return
    this.contextInFlight = true
    const signal = AbortSignal.any([this.lifetime.signal, this.routeLifetime.signal])
    try {
      const result = await this.remote.contextUsage(this.sessionId, route.backend, signal)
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
    for (const notify of this.listeners) notify()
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
    this.snapshot = {
      route,
      settings,
      ...(this.sessionStateValue === undefined ? {} : { sessionState: this.sessionStateValue }),
      model: {
        status, pending, error, failures: [],
        groups: route === undefined || model === undefined ? [] : [{
          id: route.backend, name: route.label,
          models: model.options.map(choice => ({
            id: choice.value,
            name: settings?.source === 'discovery' && choice.value === model.currentValue
              ? `${choice.name} · ${this.t?.('acpComposerBackendDefault') ?? 'Backend default'}` : choice.name,
            ...(choice.value === model.currentValue && reasoning !== undefined ? { reasoning } : {}),
          })),
        }],
        current: route === undefined || model === undefined || settings?.source === 'cache' ? null : {
          provider: route.backend, model: model.currentValue,
          ...(reasoning === undefined ? {} : { reasoningEffort: effort?.currentValue }),
        },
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
): void {
  const remote = ctx.remote[composerNamespace]
  const states = new WeakMap<Binding, ComposerState>()
  const lifetime = new AbortController()
  const stateFor = (id: string) => {
    const binding = ctx.sessions?.binding?.(id)
    const scope = ctx.sessions?.scope?.(id)
    if (binding === undefined || scope === undefined) return
    let state = states.get(binding)
    if (state === undefined) {
      state = new ComposerState(id, remote, scope, binding.session, lifetime.signal, ctx.locale.bind?.(locale))
      states.set(binding, state)
    }
    return state
  }

  const registerEffect = typeof ctx.effect === 'function'
    ? (body: () => () => void, label?: string) => ctx.effect!(body, label)
    : undefined
  mountModelDirectoryBridge(ctx.modelDirectories, registerEffect, stateFor, () => lifetime.abort())
  mountPermissionSlotBridge(ctx, React, locale, stateFor)

  const boundTranslate = ctx.locale.bind?.(locale)
  const StatusDock = createStatusDock(React, boundTranslate, primitives)
  const HeaderPill = createHeaderPill(React, boundTranslate, primitives)
  const h = React.createElement

  ctx.slots.inject(DOCK_SLOT, () => ctx.slots.register({
    name: DOCK_SLOT,
    id: 'acp-status-dock',
    order: 20,
    locale,
    inject: (sessionId: string) => ({ store: stateFor(sessionId), tLocale: ctx.locale.bind?.(locale) }),
  }, props => renderWithErrorBoundary(React, StatusDock, props, () => h('span', null), props.sessionId)))

  ctx.slots.inject(HEADER_SLOT, () => ctx.slots.register({
    name: HEADER_SLOT,
    id: 'acp-header-pill',
    order: 20,
    locale,
    inject: (sessionId: string) => ({ store: stateFor(sessionId), tLocale: ctx.locale.bind?.(locale) }),
  }, props => renderWithErrorBoundary(React, HeaderPill, props, () => h('span', null), props.sessionId)))
}
