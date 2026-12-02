/**
 * Browser half of `@local/dsh-acp-bridge`.
 *
 * Loaded through the host module table as a lazy-CJS bundle: executing the
 * script only calls `window.__ModuleLoader__.load({ id, factory })`; the factory
 * receives the module-table `require` and returns this module's exports (a
 * cordis client plugin: `{ name, inject, apply }`).
 *
 * React comes from the host baseline (`require('react')`) — this bundle never
 * ships its own copy. The icon reads the `acp` session projection from the
 * session list store and renders a 16px backend badge inside the standard
 * sidebar row slots.
 */
import en from '../../locale/en.json'
import zh from '../../locale/zh.json'
import icons from './assets/provider-icons.json'
import { createToolCard } from './tool-card'
import { composerRemote, registerComposerControls } from './composer'
import { statusRemote, registerStatusControls } from './status'
import type { ComposerContext, NativeSlotEntry } from './composer'
import type { StatusContext } from './status'
import { composerNamespace } from '../composer-contract'
import { statusNamespace } from '../status-contract'

export const PLUGIN_ID = '@local/dsh-acp-bridge'
export const LOCALE_NAMESPACE = 'acpBridge'
export const LEADING_SLOT = 'sidebar.session.row.leading'
export const TRAILING_SLOT = 'sidebar.session.row.trailing'
export const HOVER_SLOT = 'sidebar.session.row.hover'

const TOOL_VIEW_SLOT = 'tool.call.toolview'
const ICON_THEME_STYLES = `
  .acp-provider-icon { width: 16px; height: 16px; flex: none; display: inline-block; color: #536278; }
  .acp-provider-icon > img { width: 100%; height: 100%; object-fit: contain; display: block; }
  .acp-provider-icon > .acp-provider-icon-dark { display: none; }
  body[data-ds-dark-theme] .acp-provider-icon { color: #a0aec4; }
  body[data-ds-dark-theme] .acp-provider-icon > .acp-provider-icon-light { display: none; }
  body[data-ds-dark-theme] .acp-provider-icon > .acp-provider-icon-dark { display: block; }
  .acp-status-dock { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 6px 12px; font-size: 12px; border-radius: 8px; border: 1px solid rgba(127,127,127,0.22); background: rgba(127,127,127,0.08); margin-bottom: 6px; }
  .acp-status-dock[data-acp-dock-tone="error"] { border-color: rgba(239,68,68,0.45); background: rgba(239,68,68,0.08); }
  .acp-status-dock[data-acp-dock-tone="warn"] { border-color: rgba(245,158,11,0.45); background: rgba(245,158,11,0.08); }
  .acp-header-pill { position: relative; display: inline-block; font-size: 12px; }
  .acp-header-pill-summary { list-style: none; display: inline-flex; align-items: center; gap: 6px; padding: 2px 8px; border-radius: 999px; border: 1px solid rgba(127,127,127,0.28); cursor: pointer; user-select: none; }
  .acp-header-pill-summary::-webkit-details-marker { display: none; }
  .acp-header-dot { width: 7px; height: 7px; border-radius: 50%; flex: none; }
  .acp-header-menu { position: absolute; right: 0; top: 100%; margin-top: 4px; z-index: 40; min-width: 190px; display: flex; flex-direction: column; gap: 4px; padding: 8px; border-radius: 8px; border: 1px solid rgba(127,127,127,0.25); background: var(--dsw-alias-bg-elevated, #ffffff); box-shadow: 0 8px 24px rgba(0,0,0,0.12); }
  body[data-ds-dark-theme] .acp-header-menu { background: var(--dsw-alias-bg-elevated, #1e2430); }
`

/** ACP backend identity read from `projectionValues.acp`. */
export interface AcpProjectionValue {
  backend?: string
  label?: string
  icon?: string
}

interface ReactLike {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
  useSyncExternalStore<T>(subscribe: (notify: () => void) => () => void, getSnapshot: () => T): T
}

export interface TranslateSeat {
  (key: string, params?: Record<string, string | number>): string
}

export interface SlotProps extends Record<string, unknown> {
  sessionId: string
  useSessions?: <T>(selector: (state: SessionListStateLike) => T) => T
  t?: TranslateSeat
}

interface SessionListStateLike {
  byId?: Record<string, { projectionValues?: { acp?: AcpProjectionValue | null } }>
}

/** Optional configuration forwarded to the client plugin `apply(ctx, config)`. */
export interface ClientPluginConfig {
  sidebarIconPlacement?: 'leading' | 'trailing' | 'auto'
}

/** Minimal slots/locale faces used by a client plugin. */
export interface ClientContextLike {
  slots: {
    inject(name: string, register: () => unknown): unknown
    register(options: Record<string, unknown>, component: (props: SlotProps) => unknown): () => void
    entries?(key: string): readonly NativeSlotEntry[]
    subscribe?(key: string, notify: () => void): () => void
  }
  locale: {
    register(namespace: string, dictionaries: Record<string, Record<string, string>>): () => void
    bind?(namespace: string): TranslateSeat
  }
  effect?(body: () => () => void, label?: string): unknown
  inject?(services: readonly string[], apply: (ctx: ClientContextLike & ComposerContext & StatusContext) => void): void
}

function pickStrings(source: Record<string, unknown>): Record<string, string> {
  const output: Record<string, string> = {}
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === 'string') output[key] = value
  }
  return output
}

/** Locale dictionaries embedded at build time from `locale/*.json`. */
export const DICTIONARIES: Readonly<Record<string, Record<string, string>>> = Object.freeze({
  en: pickStrings(en as Record<string, unknown>),
  zh: pickStrings(zh as Record<string, unknown>),
})

function interpolate(template: string, params: Record<string, string | number> | undefined): string {
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (_match, name: string) => String(params[name] ?? `{${name}}`))
}

/** Read the ACP identity for one row without binding the Session. */
export function readAcpProjection(props: SlotProps): AcpProjectionValue | undefined {
  const info = props.useSessions?.((state: SessionListStateLike) => state.byId?.[props.sessionId]?.projectionValues?.acp)
  return info ?? undefined
}

/** Build the React components bound to the host React instance. */
export function createComponents(React: ReactLike): {
  AcpSessionIcon: (props: SlotProps) => unknown
  AcpBackendHover: (props: SlotProps) => unknown
} {
  function renderBadge(info: AcpProjectionValue, title?: string): unknown {
    const key = info.icon === 'agy' ? 'antigravity' : info.icon
    const sources = key !== undefined && Object.hasOwn(icons, key) ? icons[key as keyof typeof icons] : undefined
    const accessibility = title === undefined ? { 'aria-hidden': true } : { role: 'img', 'aria-label': title }
    if (sources !== undefined) {
      return React.createElement('span', {
        className: 'acp-provider-icon',
        ...accessibility,
        'data-acp-backend': info.backend ?? 'generic',
      },
        React.createElement('img', { src: sources.light, alt: '', width: 16, height: 16, className: 'acp-provider-icon-light' }),
        React.createElement('img', { src: sources.dark, alt: '', width: 16, height: 16, className: 'acp-provider-icon-dark' }),
      )
    }
    return React.createElement(
      'svg',
      {
        viewBox: '0 0 16 16',
        width: 16,
        height: 16,
        className: 'acp-provider-icon',
        focusable: 'false',
        ...accessibility,
        'data-acp-backend': info.backend ?? 'generic',
      },
      React.createElement('path', {
        d: 'M5.4 3.9 2.6 8l2.8 4.1M10.6 3.9 13.4 8l-2.8 4.1M6.4 8h1.2M8.4 8h1.2',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.5,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      }),
      React.createElement('circle', {
        cx: 8, cy: 8, r: 1.35, fill: 'currentColor',
      }),
    )
  }

  function AcpSessionIcon(props: SlotProps): unknown {
    const info = readAcpProjection(props)
    if (info === undefined) return null
    const label = info.label ?? info.backend ?? 'ACP'
    const template = DICTIONARIES['en']?.['acpIconTitle'] ?? 'ACP · {label}'
    const title = typeof props.t === 'function' ? props.t('acpIconTitle', { label }) : interpolate(template, { label })
    return renderBadge(info, title)
  }

  function AcpBackendHover(props: SlotProps): unknown {
    const info = readAcpProjection(props)
    if (info === undefined) return null
    const label = info.label ?? info.backend ?? 'ACP'
    const text = typeof props.t === 'function' ? props.t('acpHoverLabel', { label }) : label
    return React.createElement(
      'span',
      {
        style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, lineHeight: '16px', overflowWrap: 'anywhere' },
      },
      renderBadge(info),
      text,
    )
  }

  return { AcpSessionIcon, AcpBackendHover }
}

/** Register the locale dictionaries and both sidebar slots. */
export function createApply(requireFn: (id: string) => unknown): (ctx: ClientContextLike, config?: ClientPluginConfig) => void {
  return function apply(ctx: ClientContextLike, config?: ClientPluginConfig): void {
    const React = requireFn('react') as ReactLike
    const { AcpSessionIcon, AcpBackendHover } = createComponents(React)
    const registerLocale = (): (() => void) => ctx.locale.register(LOCALE_NAMESPACE, DICTIONARIES)
    if (typeof ctx.effect === 'function') ctx.effect(registerLocale, 'acp-bridge: locale')
    else registerLocale()
    if (typeof document !== 'undefined') {
      const installStyles = (): (() => void) => {
        const style = document.createElement('style')
        style.textContent = ICON_THEME_STYLES
        document.head.append(style)
        return () => style.remove()
      }
      if (typeof ctx.effect === 'function') ctx.effect(installStyles, 'acp-bridge: icon themes')
      else installStyles()
    }

    let currentRowSlot: string | undefined
    let disposeRowSlot: (() => void) | undefined
    let disposed = false
    const mountRowIcon = (placement?: string): void => {
      if (disposed) return
      const targetSlot = placement === 'leading' ? LEADING_SLOT : TRAILING_SLOT
      if (currentRowSlot === targetSlot) return
      disposeRowSlot?.()
      disposeRowSlot = undefined
      currentRowSlot = targetSlot
      const handle = ctx.slots.inject(targetSlot, () => ctx.slots.register({
        name: targetSlot,
        id: 'acp-backend-icon',
        order: 20,
        locale: LOCALE_NAMESPACE,
      }, AcpSessionIcon))
      disposeRowSlot = typeof handle === 'function' ? (handle as () => void) : undefined
    }
    mountRowIcon(config?.sidebarIconPlacement)
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => {
        disposed = true
        disposeRowSlot?.()
        disposeRowSlot = undefined
      }, 'acp-bridge: row icon slot')
    }

    ctx.slots.inject(HOVER_SLOT, () => ctx.slots.register({
      name: HOVER_SLOT,
      id: 'acp-backend-hover',
      order: 20,
      locale: LOCALE_NAMESPACE,
    }, AcpBackendHover))

    ctx.slots.inject(TOOL_VIEW_SLOT, () => ctx.slots.register({
      name: TOOL_VIEW_SLOT,
      key: 'acp_tool',
      locale: LOCALE_NAMESPACE,
    }, createToolCard(React, ctx)))

    ctx.inject?.(['remote'], child => {
      void child.remote.$mount({
        package: PLUGIN_ID,
        descriptors: [...composerRemote.descriptors, ...statusRemote.descriptors],
      }).then(() => {
        child.inject?.(['sessions', 'conversation', 'modelDirectories', `remote.${composerNamespace}`], composer => {
          registerComposerControls(composer, React, LOCALE_NAMESPACE)
        })
        child.inject?.([`remote.${statusNamespace}`], status => {
          registerStatusControls(status, React, LOCALE_NAMESPACE, snapshot => {
            if (snapshot.sidebarIconPlacement !== undefined) {
              mountRowIcon(snapshot.sidebarIconPlacement)
            }
          })
        })
      }).catch(error => {
        console.error('ACP: could not mount the composer and backend status remotes', error)
      })
    })
  }
}

/** Module exports returned to the Cordis client loader. */
export interface ClientPluginModule extends Record<string, unknown> {
  name: string
  inject: readonly string[]
  apply(ctx: ClientContextLike, config?: ClientPluginConfig): void
}

/** Build the client plugin module for a given host `require`. */
export function createClientModule(requireFn: (id: string) => unknown): ClientPluginModule {
  return {
    name: PLUGIN_ID,
    inject: ['slots', 'locale'],
    apply: createApply(requireFn),
  }
}

interface ModuleLoaderLike {
  load(registration: { id: string; factory: (requireFn: (id: string) => unknown) => Record<string, unknown> }): void
}

/** Submit this bundle's factory to the host module loader. */
export function registerClientModule(loader: ModuleLoaderLike): void {
  loader.load({
    id: PLUGIN_ID,
    factory: requireFn => createClientModule(requireFn),
  })
}

const globalLoader = (globalThis as { window?: { __ModuleLoader__?: ModuleLoaderLike } }).window?.__ModuleLoader__
if (globalLoader !== undefined) registerClientModule(globalLoader)
