/**
 * Host compatibility adapter for DSH's `modelDirectories.directoryFor` API.
 *
 * Bridges DSH's `ModelDirectoryResolver` cleanly across Cordis `createTraceable`
 * proxies, plugin reloads/HMR, and startup races where a `ModelDirectory` was
 * created before this plugin mounted. Native (non-ACP) sessions stay untouched
 * and can never throw or abdicate `conversation.input.model`.
 */
import type { ComposerChange, ComposerSettings } from '../../composer-contract'

export interface Observable<T> {
  getSnapshot(): T
  subscribe(notify: () => void): () => void
}

export type CallResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: string; message: string } }

export interface Selection {
  provider: string
  model: string
  reasoningEffort?: string
}

export interface ModelChoice {
  id: string
  name: string
  reasoning?: {
    efforts: { id: string; name: string; description?: string }[]
    defaultEffort: string
  }
}

export interface ModelState {
  groups: { id: string; name: string; models: ModelChoice[] }[]
  current: Selection | null
  retainedEffort?: string
  routable?: boolean | null
  status: 'idle' | 'loading' | 'selecting' | 'ready' | 'error'
  pending: Selection | null
  failures: []
  error: string | null
}

export interface ModelDirectory {
  store: Observable<ModelState>
  load(): Promise<ModelState>
  select(selection: Selection): Promise<CallResult<void>>
}

export interface AcpModelDirectoryTarget {
  getSnapshot(): {
    readonly route?: { readonly backend: string; readonly label: string }
    readonly settings?: ComposerSettings
    readonly model: ModelState
  }
  subscribe(notify: () => void): () => void
  load(): Promise<unknown>
  select(change: ComposerChange): Promise<CallResult<void>>
}

type DirectoryResolverLike = {
  directoryFor(sessionId: string): ModelDirectory
  live?: { directories?: { values?: Iterable<ModelDirectory> | (() => Iterable<ModelDirectory>) } }
}

interface PatchedDirectoryForMeta {
  readonly originalFn: (sessionId: string) => ModelDirectory
  readonly hadOwn: boolean
  readonly originalOwnDesc?: PropertyDescriptor
}

interface SnapshotStoreLike extends Observable<ModelState> {
  set?(next: ModelState): void
}

interface NativeDirectoryInternals extends ModelDirectory {
  sessionId?: unknown
  store: SnapshotStoreLike
  syncInputs?: () => void
  resetConnected?: () => void
}

interface InPlaceBridgeHandle {
  poke(isAcpNow: boolean): void
  restore(): void
}

interface DirectoryBridgeHost {
  target: AcpModelDirectoryTarget | undefined
  unsubscribeTarget: (() => void) | undefined
  readonly listeners: Set<() => void>
  readonly facade: ModelDirectory
  inPlace?: InPlaceBridgeHandle
  setTarget(next: AcpModelDirectoryTarget | undefined): void
}

const CORDIS_ORIGINAL = Symbol.for('cordis.original')
const BRIDGE_META = Symbol.for('dsh-acp-bridge.model-directory-bridge')
const DIRECTORY_HOST = Symbol.for('dsh-acp-bridge.directory-host')

const fallbackHosts = new WeakMap<ModelDirectory, DirectoryBridgeHost>()
const filteredNativeCache = new WeakMap<ModelState, ModelState>()

/**
 * Ensure native (non-ACP) sessions never display the internal `acp` provider
 * group in DSH's model picker even if a stale catalog snapshot cached it.
 * Referentially stable for `useSyncExternalStore`.
 */
function stripAcpProviderGroup(state: ModelState): ModelState {
  if (!Array.isArray(state?.groups) || !state.groups.some(group => group.id === 'acp')) {
    return state
  }
  const cached = filteredNativeCache.get(state)
  if (cached !== undefined) return cached
  const groups = state.groups.filter(group => group.id !== 'acp')
  const routable = state.current?.provider === 'acp' ? false : state.routable
  const filtered: ModelState = { ...state, groups, routable }
  filteredNativeCache.set(state, filtered)
  return filtered
}

function failure(message: string): CallResult<never> {
  return { ok: false, error: { code: 'acp/composer', message } }
}

/** Unwrap a Cordis `createTraceable` service proxy to its underlying instance. */
function unwrapCordisTarget<T>(value: T): T {
  let current: unknown = value
  for (let depth = 0; depth < 8 && current !== null && (typeof current === 'object' || typeof current === 'function'); depth += 1) {
    const next = (current as Record<symbol, unknown>)[CORDIS_ORIGINAL]
    if (next === undefined || next === current) break
    current = next
  }
  return current as T
}

function restoreProperty(
  target: object,
  key: string,
  expected: unknown,
  hadOwn: boolean,
  originalOwnDesc: PropertyDescriptor | undefined,
): void {
  const currentOwn = Object.getOwnPropertyDescriptor(target, key)
  if (currentOwn === undefined || currentOwn.value !== expected) return
  if (hadOwn && originalOwnDesc !== undefined) {
    Object.defineProperty(target, key, originalOwnDesc)
  } else {
    delete (target as Record<string, unknown>)[key]
  }
}

function getHost(native: ModelDirectory): DirectoryBridgeHost | undefined {
  const marked = (native as unknown as Record<symbol, unknown>)[DIRECTORY_HOST]
  if (marked !== undefined) return marked as DirectoryBridgeHost
  return fallbackHosts.get(native)
}

function setHost(native: ModelDirectory, host: DirectoryBridgeHost | undefined): void {
  if (host === undefined) {
    fallbackHosts.delete(native)
    try {
      delete (native as unknown as Record<symbol, unknown>)[DIRECTORY_HOST]
    } catch {
      /* non-configurable or sealed target */
    }
    return
  }
  try {
    Object.defineProperty(native, DIRECTORY_HOST, {
      value: host,
      configurable: true,
      writable: true,
      enumerable: false,
    })
  } catch {
    fallbackHosts.set(native, host)
  }
}

function selectWithAcpState(
  state: AcpModelDirectoryTarget,
  selection: Selection,
): Promise<CallResult<void>> {
  const { route, settings } = state.getSnapshot()
  if (route === undefined || route.backend !== selection.provider) {
    return Promise.resolve(failure('The ACP backend for this session has changed'))
  }
  if (selection.model === settings?.model?.currentValue && selection.reasoningEffort !== undefined) {
    return state.select({ category: 'thought_level', value: selection.reasoningEffort })
  }
  if (settings?.model?.mutable === false) {
    return Promise.resolve(failure('This backend does not support changing the advertised model'))
  }
  return state.select({ category: 'model', value: selection.model }).then(async result => {
    if (!result.ok || selection.reasoningEffort === undefined) return result
    const updatedEffort = state.getSnapshot().settings?.thought_level
    if (
      updatedEffort !== undefined
      && updatedEffort.mutable !== false
      && updatedEffort.currentValue !== selection.reasoningEffort
      && updatedEffort.options.some(choice => choice.value === selection.reasoningEffort)
    ) {
      return state.select({ category: 'thought_level', value: selection.reasoningEffort })
    }
    return result
  })
}

function safeReadAcpSnapshot(target: AcpModelDirectoryTarget | undefined): ReturnType<AcpModelDirectoryTarget['getSnapshot']> | undefined {
  if (target === undefined) return undefined
  try {
    return target.getSnapshot()
  } catch {
    return undefined
  }
}

function createDirectoryHost(native: ModelDirectory): DirectoryBridgeHost {
  const listeners = new Set<() => void>()
  const notifyListeners = () => {
    for (const notify of [...listeners]) {
      try {
        notify()
      } catch {
        /* isolate subscriber failures */
      }
    }
  }

  const host: DirectoryBridgeHost = {
    target: undefined,
    unsubscribeTarget: undefined,
    listeners,
    facade: {
      store: {
        getSnapshot: () => {
          const snapshot = safeReadAcpSnapshot(host.target)
          return snapshot === undefined || snapshot.route === undefined
            ? stripAcpProviderGroup(native.store.getSnapshot())
            : snapshot.model
        },
        subscribe: notify => {
          const stopNative = native.store.subscribe(notify)
          listeners.add(notify)
          return () => {
            stopNative()
            listeners.delete(notify)
          }
        },
      },
      async load() {
        const target = host.target
        const snapshot = safeReadAcpSnapshot(target)
        if (target === undefined || snapshot === undefined || snapshot.route === undefined) {
          return stripAcpProviderGroup(await native.load())
        }
        await target.load()
        return safeReadAcpSnapshot(host.target)?.model ?? stripAcpProviderGroup(native.store.getSnapshot())
      },
      select(selection) {
        const target = host.target
        const snapshot = safeReadAcpSnapshot(target)
        if (target === undefined || snapshot === undefined || snapshot.route === undefined) {
          if (selection.provider === 'acp') {
            return Promise.resolve(failure('Select an ACP Agent preset when creating a new session to use an ACP backend'))
          }
          return native.select(selection)
        }
        return selectWithAcpState(target, selection)
      },
    },
    setTarget(next) {
      if (host.target === next) return
      host.unsubscribeTarget?.()
      host.unsubscribeTarget = undefined
      host.target = next
      if (next !== undefined) {
        host.unsubscribeTarget = next.subscribe(() => {
          const isAcp = safeReadAcpSnapshot(host.target)?.route !== undefined
          host.inPlace?.poke(isAcp)
          notifyListeners()
        })
      }
      const isAcpNow = safeReadAcpSnapshot(host.target)?.route !== undefined
      host.inPlace?.poke(isAcpNow)
      notifyListeners()
    },
  }

  return host
}

/**
 * Upgrade a `ModelDirectory` that was instantiated BEFORE this plugin mounted
 * (so `ModelSelect` already cached `native.store`, `native.load`, `native.select`).
 * All native `ModelDirectory` internal reads (`syncInputs`, `resetConnected`)
 * continue seeing the untouched native `SnapshotStore`, and every property is
 * cleanly restored on dispose.
 */
function installInPlaceBridge(nativeDir: NativeDirectoryInternals, host: DirectoryBridgeHost): InPlaceBridgeHandle {
  const store = nativeDir.store
  const hadOwnGetSnapshot = Object.prototype.hasOwnProperty.call(store, 'getSnapshot')
  const origGetSnapshotDesc = hadOwnGetSnapshot ? Object.getOwnPropertyDescriptor(store, 'getSnapshot') : undefined
  const origGetSnapshot = store.getSnapshot

  const hadOwnSubscribe = Object.prototype.hasOwnProperty.call(store, 'subscribe')
  const origSubscribeDesc = hadOwnSubscribe ? Object.getOwnPropertyDescriptor(store, 'subscribe') : undefined
  const origSubscribe = store.subscribe

  const origSet = typeof store.set === 'function' ? store.set : undefined

  const hadOwnLoad = Object.prototype.hasOwnProperty.call(nativeDir, 'load')
  const origLoadDesc = hadOwnLoad ? Object.getOwnPropertyDescriptor(nativeDir, 'load') : undefined
  const origLoad = nativeDir.load

  const hadOwnSelect = Object.prototype.hasOwnProperty.call(nativeDir, 'select')
  const origSelectDesc = hadOwnSelect ? Object.getOwnPropertyDescriptor(nativeDir, 'select') : undefined
  const origSelect = nativeDir.select

  const hadOwnSyncInputs = Object.prototype.hasOwnProperty.call(nativeDir, 'syncInputs')
  const origSyncInputsDesc = hadOwnSyncInputs ? Object.getOwnPropertyDescriptor(nativeDir, 'syncInputs') : undefined
  const origSyncInputs = typeof nativeDir.syncInputs === 'function' ? nativeDir.syncInputs : undefined

  const hadOwnResetConnected = Object.prototype.hasOwnProperty.call(nativeDir, 'resetConnected')
  const origResetConnectedDesc = hadOwnResetConnected ? Object.getOwnPropertyDescriptor(nativeDir, 'resetConnected') : undefined
  const origResetConnected = typeof nativeDir.resetConnected === 'function' ? nativeDir.resetConnected : undefined

  let nativeInternalDepth = 0
  let notifyingNativeStore = false
  let lastServedAcp = false
  let restored = false

  const runNativeInternal = <R>(body: () => R): R => {
    nativeInternalDepth += 1
    try {
      return body()
    } finally {
      nativeInternalDepth -= 1
    }
  }

  const patchedGetSnapshot = (): ModelState => {
    if (nativeInternalDepth > 0 || restored) return origGetSnapshot.call(store)
    const snapshot = safeReadAcpSnapshot(host.target)
    if (snapshot === undefined || snapshot.route === undefined) {
      return stripAcpProviderGroup(origGetSnapshot.call(store))
    }
    lastServedAcp = true
    return snapshot.model
  }

  const patchedSubscribe = (notify: () => void): (() => void) => {
    const stopNative = origSubscribe.call(store, notify)
    host.listeners.add(notify)
    return () => {
      stopNative()
      host.listeners.delete(notify)
    }
  }

  const patchedLoad = async function (this: NativeDirectoryInternals): Promise<ModelState> {
    const target = host.target
    const snapshot = safeReadAcpSnapshot(target)
    if (restored) return origLoad.call(this)
    if (target === undefined || snapshot === undefined || snapshot.route === undefined) {
      return stripAcpProviderGroup(await origLoad.call(this))
    }
    await target.load()
    return safeReadAcpSnapshot(host.target)?.model
      ?? stripAcpProviderGroup(runNativeInternal(() => origGetSnapshot.call(store)))
  }

  const patchedSelect = function (this: NativeDirectoryInternals, selection: Selection): Promise<CallResult<void>> {
    const target = host.target
    const snapshot = safeReadAcpSnapshot(target)
    if (restored) return origSelect.call(this, selection)
    if (target === undefined || snapshot === undefined || snapshot.route === undefined) {
      if (selection.provider === 'acp') {
        return Promise.resolve(failure('Select an ACP Agent preset when creating a new session to use an ACP backend'))
      }
      return origSelect.call(this, selection)
    }
    return selectWithAcpState(target, selection)
  }

  const patchedSyncInputs = origSyncInputs === undefined
    ? undefined
    : function (this: NativeDirectoryInternals): void {
        runNativeInternal(() => { origSyncInputs.call(this) })
      }

  const patchedResetConnected = origResetConnected === undefined
    ? undefined
    : function (this: NativeDirectoryInternals): void {
        runNativeInternal(() => { origResetConnected.call(this) })
      }

  Object.defineProperty(store, 'getSnapshot', { value: patchedGetSnapshot, configurable: true, writable: true, enumerable: hadOwnGetSnapshot ? (origGetSnapshotDesc?.enumerable ?? true) : true })
  Object.defineProperty(store, 'subscribe', { value: patchedSubscribe, configurable: true, writable: true, enumerable: hadOwnSubscribe ? (origSubscribeDesc?.enumerable ?? true) : true })
  Object.defineProperty(nativeDir, 'load', { value: patchedLoad, configurable: true, writable: true, enumerable: hadOwnLoad ? (origLoadDesc?.enumerable ?? true) : false })
  Object.defineProperty(nativeDir, 'select', { value: patchedSelect, configurable: true, writable: true, enumerable: hadOwnSelect ? (origSelectDesc?.enumerable ?? true) : false })
  if (patchedSyncInputs !== undefined) {
    Object.defineProperty(nativeDir, 'syncInputs', { value: patchedSyncInputs, configurable: true, writable: true, enumerable: hadOwnSyncInputs ? (origSyncInputsDesc?.enumerable ?? true) : false })
  }
  if (patchedResetConnected !== undefined) {
    Object.defineProperty(nativeDir, 'resetConnected', { value: patchedResetConnected, configurable: true, writable: true, enumerable: hadOwnResetConnected ? (origResetConnectedDesc?.enumerable ?? true) : false })
  }

  const poke = (isAcpNow: boolean): void => {
    const shouldPoke = isAcpNow || lastServedAcp
    lastServedAcp = isAcpNow
    if (!shouldPoke || notifyingNativeStore || origSet === undefined) return
    notifyingNativeStore = true
    try {
      runNativeInternal(() => {
        const currentNative = origGetSnapshot.call(store)
        if (currentNative !== null && typeof currentNative === 'object') {
          origSet.call(store, { ...currentNative })
        }
      })
    } catch {
      /* best-effort wake for pre-existing React subscribers */
    } finally {
      notifyingNativeStore = false
    }
  }

  const restore = (): void => {
    if (restored) return
    restored = true
    // Wake any pre-existing ACP subscriber back to the pure native snapshot before unpatching.
    poke(false)
    restoreProperty(store, 'getSnapshot', patchedGetSnapshot, hadOwnGetSnapshot, origGetSnapshotDesc)
    restoreProperty(store, 'subscribe', patchedSubscribe, hadOwnSubscribe, origSubscribeDesc)
    restoreProperty(nativeDir, 'load', patchedLoad, hadOwnLoad, origLoadDesc)
    restoreProperty(nativeDir, 'select', patchedSelect, hadOwnSelect, origSelectDesc)
    if (patchedSyncInputs !== undefined) {
      restoreProperty(nativeDir, 'syncInputs', patchedSyncInputs, hadOwnSyncInputs, origSyncInputsDesc)
    }
    if (patchedResetConnected !== undefined) {
      restoreProperty(nativeDir, 'resetConnected', patchedResetConnected, hadOwnResetConnected, origResetConnectedDesc)
    }
    host.inPlace = undefined
    setHost(nativeDir, undefined)
  }

  return { poke, restore }
}

/** Wrap one native DSH `ModelDirectory` so ACP routes use `AcpComposer`. */
export function withAcpModels(native: ModelDirectory, state: AcpModelDirectoryTarget): ModelDirectory {
  const host = createDirectoryHost(native)
  host.setTarget(state)
  return host.facade
}

/**
 * Patch `modelDirectories.directoryFor` on the unwrapped Cordis service instance,
 * upgrade any already-live `ModelDirectory` instances, and restore cleanly on unload.
 */
export function mountModelDirectoryBridge(
  modelDirectories: DirectoryResolverLike,
  effect: ((body: () => () => void, label?: string) => unknown) | undefined,
  stateFor: (sessionId: string) => AcpModelDirectoryTarget | undefined,
  onDispose: () => void,
): void {
  if (typeof modelDirectories?.directoryFor !== 'function') return
  const raw = unwrapCordisTarget(modelDirectories)
  const hadOwn = Object.prototype.hasOwnProperty.call(raw, 'directoryFor')
  const ownDesc = hadOwn ? Object.getOwnPropertyDescriptor(raw, 'directoryFor') : undefined
  const candidate = hadOwn ? ownDesc?.value : raw.directoryFor
  if (typeof candidate !== 'function') return

  const priorMeta = (candidate as unknown as Record<symbol, unknown>)[BRIDGE_META] as PatchedDirectoryForMeta | undefined
  const originalFn = priorMeta?.originalFn ?? (candidate as (sessionId: string) => ModelDirectory)
  const restoreHadOwn = priorMeta?.hadOwn ?? hadOwn
  const restoreOwnDesc = priorMeta !== undefined ? priorMeta.originalOwnDesc : ownDesc

  let disposed = false
  const ownedHosts = new Set<DirectoryBridgeHost>()
  const ownedInPlace = new Set<InPlaceBridgeHandle>()

  const bindDirectory = (native: ModelDirectory, sessionId: string, preExisting: boolean): ModelDirectory => {
    let state: AcpModelDirectoryTarget | undefined
    try {
      state = stateFor(sessionId)
    } catch {
      return native
    }
    if (state === undefined) return native

    let host = getHost(native)
    if (host === undefined) {
      host = createDirectoryHost(native)
      setHost(native, host)
      if (preExisting) {
        const handle = installInPlaceBridge(native as NativeDirectoryInternals, host)
        host.inPlace = handle
        ownedInPlace.add(handle)
      }
    }
    host.setTarget(state)
    ownedHosts.add(host)
    return host.inPlace !== undefined ? native : host.facade
  }

  // Regular `function` (not arrow!) so `this` preserves the caller's Cordis
  // context (`ui-model-selection`) rather than capturing our plugin's fiber.
  const patchedDirectoryFor = function (this: unknown, sessionId: string): ModelDirectory {
    const native = originalFn.call(this, sessionId)
    if (disposed || native === undefined || native === null) return native
    try {
      return bindDirectory(native, sessionId, false)
    } catch {
      return native
    }
  }
  Object.defineProperty(patchedDirectoryFor, BRIDGE_META, {
    value: {
      originalFn,
      hadOwn: restoreHadOwn,
      originalOwnDesc: restoreOwnDesc,
    } satisfies PatchedDirectoryForMeta,
    configurable: false,
    enumerable: false,
    writable: false,
  })

  const adoptExistingDirectories = (): void => {
    const directories = raw.live?.directories
    const rawValues = directories?.values
    const values = typeof rawValues === 'function' ? rawValues.call(directories) : rawValues
    if (values === undefined || typeof values[Symbol.iterator] !== 'function') return
    for (const native of values) {
      if (disposed || native === undefined || native === null) continue
      const sessionId = (native as NativeDirectoryInternals).sessionId
      if (typeof sessionId !== 'string' || sessionId === '') continue
      try {
        bindDirectory(native, sessionId, true)
      } catch {
        /* never fail mount on an individual directory */
      }
    }
  }

  const install = () => {
    disposed = false
    Object.defineProperty(raw, 'directoryFor', {
      value: patchedDirectoryFor,
      configurable: true,
      writable: true,
      enumerable: restoreHadOwn ? (restoreOwnDesc?.enumerable ?? true) : false,
    })
    adoptExistingDirectories()
    return () => {
      disposed = true
      for (const host of ownedHosts) {
        try {
          host.setTarget(undefined)
        } catch {
          /* ignore */
        }
      }
      ownedHosts.clear()
      for (const handle of ownedInPlace) {
        try {
          handle.restore()
        } catch {
          /* ignore */
        }
      }
      ownedInPlace.clear()
      restoreProperty(raw, 'directoryFor', patchedDirectoryFor, restoreHadOwn, restoreOwnDesc)
      onDispose()
    }
  }

  if (typeof effect === 'function') effect(install, 'acp-bridge: native model directory')
  else install()
}
