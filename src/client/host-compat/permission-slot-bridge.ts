/**
 * Host compatibility adapter wrapping DSH's `conversation.input.permission` slot.
 *
 * Preserves non-ACP sessions completely untouched while replacing the permission
 * mode dropdown with ACP backend modes (namespaced with `acp-mode:`) on ACP routes.
 */
import type { ClientContextLike, SlotProps } from '../index'
import type { ComposerSettings } from '../../composer-contract'
import { composerNamespace } from '../../composer-contract'
import type { CallResult, ModelState, Observable } from './model-directory-bridge'

export interface NativeSlotEntry {
  component: unknown
  options: { key?: string; priority?: number }
  inject?: (sessionId: string, actions?: unknown) => Record<string, unknown>
  locale?: string
  children?: unknown
  store?: unknown
}

export interface PermissionSnapshot {
  readonly route?: { readonly backend: string }
  readonly settings?: ComposerSettings
  readonly model: ModelState
}

export interface PermissionComposerState {
  subscribe: Observable<PermissionSnapshot>['subscribe']
  getSnapshot(): PermissionSnapshot
  load(fresh?: boolean): Promise<CallResult<ComposerSettings>>
  select(change: { category: 'model' | 'mode' | 'thought_level'; value: string }): Promise<CallResult<void>>
}

type PermissionProps = SlotProps & {
  settings?: PermissionComposerState
  locked?: boolean
  useProjection?(key: string): unknown
  useSession?<T>(read: (snapshot: { running: boolean }) => T): T
  useAccess?(key: string): boolean | undefined
  notify?(message: string): void
}

const PERMISSION = 'conversation.input.permission'
const PERMISSION_PRIORITY = -100
const MODE_PREFIX = 'acp-mode:'
const RETRY_SETTINGS = 'acp-settings:retry'
const DEFAULT_MODE_PREVIEW = 'acp-settings:default-preview'
const readRunning = (snapshot: { running: boolean }) => snapshot.running
const noSubscribe = () => () => {}
const noSettings = (): PermissionSnapshot => ({ model: { groups: [], current: null, status: 'idle', pending: null, failures: [], error: null } })

export function mountPermissionSlotBridge(
  ctx: ClientContextLike & {
    sessions: { scope(sessionId: string): { get(key: 'conversation'): { input: { for(s: unknown): { notify(kind: 'error' | 'info' | 'warning' | 'success', msg: string): void } } } | undefined } | undefined }
  },
  React: {
    createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
    useSyncExternalStore<T>(subscribe: (notify: () => void) => () => void, getSnapshot: () => T): T
  },
  locale: string,
  stateFor: (sessionId: string) => PermissionComposerState | undefined,
): void {
  const { slots } = ctx
  const entries = slots.entries?.bind(slots)
  const subscribe = slots.subscribe?.bind(slots)
  if (entries === undefined || subscribe === undefined) return

  slots.inject(PERMISSION, () => {
    let original: NativeSlotEntry | undefined
    let release: (() => void) | undefined
    const refresh = () => {
      const entry = entries(PERMISSION).find(candidate =>
        candidate.locale === 'permission.access'
        && candidate.options.priority !== PERMISSION_PRIORITY
        && candidate.children === undefined
        && candidate.store === undefined)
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
        if (snapshot.route === undefined || store === undefined) {
          return React.createElement(entry?.component, { ...props, key: 'native' })
        }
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
        // Namespaced ID keeps ACP mode IDs distinct from DSH host sandbox presets.
        const currentValue = mode === undefined || cached
          ? fallback
          : preview ? DEFAULT_MODE_PREVIEW : MODE_PREFIX + mode.currentValue
        const options = mode === undefined || cached
          ? [{ value: fallback, name: fallback, description: snapshot.model.error ?? undefined }]
          : mode.options.map(option => ({
              value: MODE_PREFIX + option.value,
              name: option.name,
              description: option.description ?? undefined,
            }))
        if (preview) {
          const name = mode.options.find(option => option.value === mode.currentValue)?.name ?? mode.currentValue
          options.unshift({
            value: DEFAULT_MODE_PREVIEW,
            name: `${name} · ${t?.('acpComposerBackendDefault') ?? 'Backend default'}`,
            description: undefined,
          })
        }
        if (failed) {
          options.push({ value: RETRY_SETTINGS, name: t?.('acpComposerRetry') ?? 'Retry', description: undefined })
        }
        const catalog = { value: { options } }
        const useProjection = (key: string) => (key === 'permissions' ? { currentValue } : props.useProjection?.(key))
        return React.createElement(entry?.component, {
          ...props,
          key: snapshot.route.backend,
          locked: props.locked === true || running || !allowed || (!failed && (mode === undefined || cached || mode.options.length < 2)),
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
        name: PERMISSION,
        priority: PERMISSION_PRIORITY,
        locale: entry.locale,
        inject: (sessionId: string, actions?: unknown) => {
          let input: { notify(kind: 'error' | 'info' | 'warning' | 'success', msg: string): void } | undefined
          try {
            const scope = ctx.sessions?.scope?.(sessionId)
            input = scope?.get('conversation')?.input.for(scope)
          } catch {
            input = undefined
          }
          let settings: PermissionComposerState | undefined
          try {
            settings = stateFor(sessionId)
          } catch {
            settings = undefined
          }
          return {
            ...entry.inject?.(sessionId, actions),
            settings,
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
