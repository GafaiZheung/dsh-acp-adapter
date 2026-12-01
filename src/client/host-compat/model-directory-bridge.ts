/**
 * Host compatibility adapter for DSH's `modelDirectories.directoryFor` API.
 *
 * Preserves native model selection for non-ACP routes and handles both single
 * and simultaneous model + reasoningEffort updates for ACP sessions.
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

function failure(message: string): CallResult<never> {
  return { ok: false, error: { code: 'acp/composer', message } }
}

/** Wrap one native DSH `ModelDirectory` so ACP routes use `AcpComposer`. */
export function withAcpModels(native: ModelDirectory, state: AcpModelDirectoryTarget): ModelDirectory {
  return {
    store: {
      getSnapshot: () => {
        const snapshot = state.getSnapshot()
        return snapshot.route === undefined ? native.store.getSnapshot() : snapshot.model
      },
      subscribe: notify => {
        const stopNative = native.store.subscribe(notify)
        const stopAcp = state.subscribe(notify)
        return () => {
          stopNative()
          stopAcp()
        }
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
      if (route.backend !== selection.provider) {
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
    },
  }
}

/** Patch `modelDirectories.directoryFor` via an effect and restore on unload. */
export function mountModelDirectoryBridge(
  modelDirectories: { directoryFor(sessionId: string): ModelDirectory },
  effect: ((body: () => () => void, label?: string) => unknown) | undefined,
  stateFor: (sessionId: string) => AcpModelDirectoryTarget | undefined,
  onDispose: () => void,
): void {
  if (typeof modelDirectories?.directoryFor !== 'function') return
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
  const install = () => {
    modelDirectories.directoryFor = directoryFor
    return () => {
      onDispose()
      if (modelDirectories.directoryFor === directoryFor) {
        modelDirectories.directoryFor = originalDirectoryFor
      }
    }
  }
  if (typeof effect === 'function') effect(install, 'acp-bridge: native model directory')
  else install()
}
