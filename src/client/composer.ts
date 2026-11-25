import type { SessionInput } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { AcpContextUsage } from '../acp/types'
import { composerNamespace, composerRemoteWith } from '../composer-contract'
import type { ComposerChange, ComposerSettings } from '../composer-contract'
import type { ClientContextLike, SlotProps } from './index'

interface Observable<T> {
  getSnapshot(): T
  subscribe(notify: () => void): () => void
}

type CallResult<T> = { ok: true; value: T } | { ok: false; error: { code: string; message: string } }
type Selection = { provider: string; model: string; reasoningEffort?: string }
type ContextPressure = { pressureTokens: number; contextWindow: number }
type ModelChoice = {
  id: string
  name: string
  reasoning?: { efforts: { id: string; name: string; description?: string }[]; defaultEffort: string }
}
type ModelState = {
  groups: { id: string; name: string; models: ModelChoice[] }[]
  current: Selection | null
  status: 'idle' | 'loading' | 'selecting' | 'ready' | 'error'
  pending: Selection | null
  failures: []
  error: string | null
}
type ModelDirectory = {
  store: Observable<ModelState>
  load(): Promise<ModelState>
  select(selection: Selection): Promise<CallResult<void>>
}

interface ComposerRemote {
  list(sessionId: string, backend: string, fresh: boolean, signal: AbortSignal): Promise<CallResult<ComposerSettings>>
  select(sessionId: string, backend: string, change: ComposerChange, signal: AbortSignal): Promise<CallResult<ComposerSettings>>
  contextUsage(sessionId: string, backend: string, signal: AbortSignal): Promise<CallResult<AcpContextUsage | null>>
}

interface Projections {
  faceOf(key: string): Observable<unknown>
}

interface Binding {
  session: Observable<{ running: boolean }> & { projections: Projections }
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

export interface NativeSlotEntry {
  component: unknown
  options: { key?: string; priority?: number }
  inject?: (sessionId: string, actions?: unknown) => Record<string, unknown>
  locale?: string
  children?: unknown
  store?: unknown
}

type PermissionProps = SlotProps & {
  settings?: ComposerState
  locked?: boolean
  useProjection?(key: string): unknown
  useSession?<T>(read: (snapshot: { running: boolean }) => T): T
  useAccess?(key: string): boolean | undefined
  notify?(message: string): void
}

type ReactFace = {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
  useSyncExternalStore<T>(subscribe: Observable<T>['subscribe'], getSnapshot: () => T): T
}

type Route = { backend: string; label: string }
type SettingsState = {
  route?: Route
  settings?: ComposerSettings
  model: ModelState
}

const INITIAL_MODEL: ModelState = { groups: [], current: null, status: 'idle', pending: null, failures: [], error: null }
const INITIAL: SettingsState = { model: INITIAL_MODEL }
const PERMISSION = 'conversation.input.permission'
const PERMISSION_PRIORITY = -100
const MODE_PREFIX = 'acp-mode:'
const RETRY_SETTINGS = 'acp-settings:retry'
const DEFAULT_MODE_PREVIEW = 'acp-settings:default-preview'
const CONTEXT_REFRESH_MS = 1000
const readRunning = (snapshot: { running: boolean }) => snapshot.running
const composerRemote = composerRemoteWith((_kind, typeSymbol) => ({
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

class ComposerState {
  private snapshot = INITIAL
  private pressure?: ContextPressure
  private contextRequest?: number
  private readonly listeners = new Set<() => void>()
  private readonly lifetime = new AbortController()
  private routeLifetime = new AbortController()
  private loading?: Promise<CallResult<ComposerSettings>>
  private changing = false
  private generation = 0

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
    let timer: ReturnType<typeof setInterval> | undefined
    const syncTimer = () => {
      if (running && this.snapshot.route !== undefined) {
        timer ??= setInterval(() => { void this.refreshContext() }, CONTEXT_REFRESH_MS)
      } else {
        clearInterval(timer)
        timer = undefined
      }
    }
    const sync = () => {
      const route = readRoute(projection.getSnapshot())
      if (route?.backend === this.snapshot.route?.backend) return
      ++this.generation
      this.routeLifetime.abort()
      this.routeLifetime = new AbortController()
      this.loading = undefined
      this.pressure = undefined
      this.publish(route, undefined, route === undefined ? 'idle' : 'loading')
      syncTimer()
      if (route !== undefined) void this.load()
    }
    scope.effect(() => {
      const restoreContext = installAcpContextProjections(session.projections, this)
      const unsubscribeRoute = projection.subscribe(sync)
      const unsubscribeSession = session.subscribe(() => {
        const previous = running
        running = session.getSnapshot().running
        syncTimer()
        if (previous && !running && this.snapshot.route !== undefined) void this.load()
      })
      const dispose = () => {
        if (this.lifetime.signal.aborted) return
        this.lifetime.abort()
        owner.removeEventListener('abort', dispose)
        clearInterval(timer)
        restoreContext()
        unsubscribeRoute()
        unsubscribeSession()
        this.pressure = undefined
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
      void this.refreshContext()
    }
  }

  private async request(change?: ComposerChange, fresh = false): Promise<CallResult<ComposerSettings>> {
    const { route, settings } = this.snapshot
    if (route === undefined || this.lifetime.signal.aborted) return failure('The ACP backend for this session has changed')
    const generation = ++this.generation
    const signal = AbortSignal.any([this.lifetime.signal, this.routeLifetime.signal])
    const pending = change?.category === 'model' ? { provider: route.backend, model: change.value }
      : change?.category === 'thought_level' && settings?.model !== undefined
        ? { provider: route.backend, model: settings.model.currentValue, reasoningEffort: change.value }
        : null
    this.publish(route, settings, change !== undefined ? 'selecting' : 'loading', pending)
    let result: CallResult<ComposerSettings>
    try {
      result = change === undefined
        ? await this.remote.list(this.sessionId, route.backend, fresh, signal)
        : await this.remote.select(this.sessionId, route.backend, change, signal)
    } catch (error) {
      result = failure(error)
    }
    if (generation !== this.generation || signal.aborted) return failure('The ACP backend for this session has changed')
    if (result.ok && result.value.problem !== undefined) {
      const { id, code, phase, rpcCode } = result.value.problem
      if (code === 'ACP_PAUSED') {
        const paused = { ...settings, source: 'cache' as const, paused: true as const }
        this.publish(route, paused, 'ready')
        return { ok: true, value: paused }
      }
      const label = code === 'ACP_AUTH_REQUIRED'
        ? this.t?.('acpComposerAuthRequired') ?? 'Sign in to this ACP backend, then retry'
        : this.t?.('acpComposerSettingsError') ?? 'Could not load ACP model and permission settings'
      result = failure(`${label} (${[phase, rpcCode ?? code, id].filter(Boolean).join(' · ')})`)
    }
    if (result.ok) {
      if (settings?.model?.currentValue !== result.value.model?.currentValue) this.pressure = undefined
      this.publish(route, result.value, 'ready')
      if (change === undefined && result.value.source !== 'cache') void this.refreshContext()
    } else {
      this.publish(route, settings, 'error', null, result.error.message)
    }
    return result
  }

  private async refreshContext(): Promise<void> {
    const { route } = this.snapshot
    const generation = this.generation
    if (route === undefined || this.changing || this.lifetime.signal.aborted || this.contextRequest === generation) return
    this.contextRequest = generation
    try {
      const result = await this.remote.contextUsage(this.sessionId, route.backend, this.lifetime.signal)
      if (!result.ok || generation !== this.generation || this.lifetime.signal.aborted) return
      const usage = result.value
      if (usage === null) {
        if (this.pressure === undefined) return
        this.pressure = undefined
      } else {
        if (this.pressure?.pressureTokens === usage.used && this.pressure.contextWindow === usage.size) return
        this.pressure = { pressureTokens: usage.used, contextWindow: usage.size }
      }
      for (const notify of this.listeners) notify()
    } catch {
      // A session can be temporarily disconnected or be closing.
    } finally {
      if (this.contextRequest === generation) this.contextRequest = undefined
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
    this.snapshot = {
      route, settings,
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
    for (const notify of this.listeners) notify()
  }
}

function installAcpContextProjections(projections: Projections, state: ComposerState): () => void {
  const original = projections.faceOf
  const withAcp = (key: 'contextPressure' | 'contextBreakdown', read: () => unknown): Observable<unknown> => {
    const native = original.call(projections, key)
    return {
      getSnapshot: () => state.getSnapshot().route === undefined ? native.getSnapshot() : read(),
      subscribe: notify => {
        const stopNative = native.subscribe(notify)
        const stopAcp = state.subscribe(notify)
        return () => { stopNative(); stopAcp() }
      },
    }
  }
  const pressure = withAcp('contextPressure', state.getContextPressure)
  const breakdown = withAcp('contextBreakdown', () => undefined)
  const faceOf = (key: string) => key === 'contextPressure' ? pressure : key === 'contextBreakdown' ? breakdown : original.call(projections, key)
  projections.faceOf = faceOf
  return () => { if (projections.faceOf === faceOf) projections.faceOf = original }
}

function withAcpModels(native: ModelDirectory, state: ComposerState): ModelDirectory {
  return {
    store: {
      getSnapshot: () => {
        const snapshot = state.getSnapshot()
        return snapshot.route === undefined ? native.store.getSnapshot() : snapshot.model
      },
      subscribe: notify => {
        const stopNative = native.store.subscribe(notify)
        const stopAcp = state.subscribe(notify)
        return () => { stopNative(); stopAcp() }
      },
    },
    async load() {
      if (state.getSnapshot().route === undefined) return native.load()
      await state.load()
      return state.getSnapshot().model
    },
    select(selection) {
      const { route, settings } = state.getSnapshot()
      if (route === undefined) return native.select(selection)
      if (route.backend !== selection.provider) return Promise.resolve(failure('The ACP backend for this session has changed'))
      if (selection.model === settings?.model?.currentValue && selection.reasoningEffort !== undefined) {
        return state.select({ category: 'thought_level', value: selection.reasoningEffort })
      }
      if (settings?.model?.mutable === false) return Promise.resolve(failure('This backend does not support changing the advertised model'))
      return state.select({ category: 'model', value: selection.model })
    },
  }
}

const noSubscribe = () => () => {}
const noSettings = () => INITIAL

export async function registerComposerControls(ctx: ClientContextLike & ComposerContext, React: ReactFace, locale: string): Promise<void> {
  await ctx.remote.$mount(composerRemote)
  ctx.inject?.([`remote.${composerNamespace}`], child => {
    attachComposerControls(child, child.remote[composerNamespace], React, locale)
  })
}

function attachComposerControls(ctx: ClientContextLike & ComposerContext, remote: ComposerRemote, React: ReactFace, locale: string): void {
  const states = new WeakMap<Binding, ComposerState>()
  const lifetime = new AbortController()
  const stateFor = (id: string) => {
    const binding = ctx.sessions.binding(id)
    const scope = ctx.sessions.scope(id)
    if (binding === undefined || scope === undefined) return
    let state = states.get(binding)
    if (state === undefined) {
      state = new ComposerState(id, remote, scope, binding.session, lifetime.signal, ctx.locale.bind?.(locale))
      states.set(binding, state)
    }
    return state
  }
  const { modelDirectories, slots } = ctx
  const originalDirectoryFor = modelDirectories.directoryFor
  const directories = new WeakMap<ModelDirectory, ModelDirectory>()
  const directoryFor = (sessionId: string) => {
    const native = originalDirectoryFor.call(modelDirectories, sessionId)
    const previous = directories.get(native)
    if (previous !== undefined) return previous
    const state = stateFor(sessionId)
    if (state === undefined) return native
    const directory = withAcpModels(native, state)
    directories.set(native, directory)
    return directory
  }
  // Keep the native ModelSelect and its child slots. The original resolver
  // still supplies the session directory for every non-ACP route.
  ctx.effect?.(() => {
    modelDirectories.directoryFor = directoryFor
    return () => {
      lifetime.abort()
      if (modelDirectories.directoryFor === directoryFor) modelDirectories.directoryFor = originalDirectoryFor
    }
  }, 'acp-bridge: native model directory')

  const entries = slots.entries?.bind(slots)
  const subscribe = slots.subscribe?.bind(slots)
  if (entries === undefined || subscribe === undefined) return
  slots.inject(PERMISSION, () => {
    let original: NativeSlotEntry | undefined
    let release: (() => void) | undefined
    const refresh = () => {
      const entry = entries(PERMISSION).find(candidate => candidate.locale === 'permission.access'
        && candidate.options.priority !== PERMISSION_PRIORITY && candidate.children === undefined && candidate.store === undefined)
      if (entry === original) return
      original = entry
      release?.()
      release = undefined
      if (entry === undefined) return

      function PermissionSeat(props: PermissionProps): unknown {
        const store = props.settings
        const snapshot = React.useSyncExternalStore(store?.subscribe ?? noSubscribe, store?.getSnapshot ?? noSettings)
        const running = props.useSession?.(readRunning) === true
        const allowed = props.useAccess?.(`${composerNamespace}/select`) !== false
        if (snapshot.route === undefined || store === undefined) return React.createElement(entry?.component, { ...props, key: 'native' })
        const mode = snapshot.settings?.mode
        const cached = snapshot.settings?.source === 'cache'
        const preview = snapshot.settings?.source === 'discovery' && mode !== undefined
        const failed = snapshot.model.status === 'error' && (mode === undefined || cached)
        const t = ctx.locale.bind?.(locale)
        let fallback = t?.('acpComposerPermissionsUnavailable') ?? 'ACP permission modes unavailable'
        if (snapshot.settings?.paused) {
          fallback = t?.('acpComposerPaused') ?? 'ACP session paused'
        } else if (failed) {
          fallback = t?.('acpComposerPermissionsError') ?? 'Could not load ACP permission modes'
        } else if (snapshot.model.status === 'loading' || cached) {
          fallback = t?.('acpComposerLoadingPermissions') ?? 'Loading permission modes…'
        }
        // A namespaced ID keeps ACP mode IDs distinct from the host's sandbox presets.
        const currentValue = mode === undefined || cached ? fallback : preview ? DEFAULT_MODE_PREVIEW : MODE_PREFIX + mode.currentValue
        const options = mode === undefined || cached ? [{ value: fallback, name: fallback, description: snapshot.model.error ?? undefined }]
          : mode.options.map(option => ({
          value: MODE_PREFIX + option.value, name: option.name, description: option.description ?? undefined,
          }))
        if (preview) {
          const name = mode.options.find(option => option.value === mode.currentValue)?.name ?? mode.currentValue
          options.unshift({ value: DEFAULT_MODE_PREVIEW, name: `${name} · ${t?.('acpComposerBackendDefault') ?? 'Backend default'}`, description: undefined })
        }
        if (failed) options.push({ value: RETRY_SETTINGS, name: t?.('acpComposerRetry') ?? 'Retry', description: undefined })
        const catalog = { value: { options } }
        const useProjection = (key: string) => key === 'permissions' ? { currentValue } : props.useProjection?.(key)
        return React.createElement(entry?.component, {
          ...props,
          key: snapshot.route.backend,
          locked: props.locked === true || running || !allowed || !failed && (mode === undefined || cached || mode.options.length < 2),
          useProjection,
          usePermissionCatalog: (read: (state: typeof catalog) => unknown) => read(catalog),
          select: async (id: string) => {
            if (id === RETRY_SETTINGS) {
              const result = await store.load(true)
              if (!result.ok) props.notify?.(result.error.message)
              return result.ok
            }
            if (!id.startsWith(MODE_PREFIX)) return false
            const result = await store.select({ category: 'mode', value: id.slice(MODE_PREFIX.length) })
            if (!result.ok) props.notify?.(result.error.message)
            return result.ok
          },
        })
      }
      release = slots.register({
        name: PERMISSION, priority: PERMISSION_PRIORITY, locale: entry.locale,
        inject: (sessionId: string, actions?: unknown) => {
          const scope = ctx.sessions.scope(sessionId)
          const input = scope?.get('conversation')?.input.for(scope)
          return {
            ...entry.inject?.(sessionId, actions),
            settings: stateFor(sessionId),
            notify: (message: string) => input?.notify('error', message),
          }
        },
      }, PermissionSeat)
    }
    const unsubscribe = subscribe(PERMISSION, refresh)
    refresh()
    return () => {
      unsubscribe()
      release?.()
    }
  })
}
