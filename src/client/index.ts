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
import { composerRemote, createComposerRemoteSource, registerComposerControls } from './composer'
import { statusRemote, registerStatusControls } from './status'
import type { ComposerContext, NativeSlotEntry } from './composer'
import type { StatusContext } from './status'
import { installFileLinkBridge } from './host-compat/file-link-bridge'
import type { FileLinkBridgeContext } from './host-compat/file-link-bridge'
import { resolveHostUiPrimitives } from './host-compat/ui-primitives'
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
  .acp-backend-hover { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; line-height: 16px; color: var(--dsw-alias-hovercard-label-secondary, #cfd3d6); overflow-wrap: anywhere; }
  .acp-backend-hover .acp-provider-icon, body[data-ds-dark-theme] .acp-backend-hover .acp-provider-icon { color: var(--dsw-alias-hovercard-label-secondary, #cfd3d6); }
  .acp-backend-hover .acp-provider-icon > .acp-provider-icon-light { display: none; }
  .acp-backend-hover .acp-provider-icon > .acp-provider-icon-dark { display: block; }
  .acp-header-menu-anchor { display: inline-flex; flex: none; align-items: center; }
  .acp-header-trigger { gap: 6px; padding: 0 8px; color: var(--dsw-alias-label-secondary); font-weight: 500; }
  .acp-header-trigger:hover, .acp-header-trigger[aria-expanded="true"] { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-interactive-bg-hover); }
  .acp-header-label { max-width: 120px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .acp-header-chevron { flex: none; color: var(--dsw-alias-label-tertiary); }
  .acp-header-menu-list { min-width: 210px; }
  .acp-header-menu-list[data-anchor-side] { --dsh-menu-window-top: 12px; }
  .acp-header-pill { position: relative; display: inline-flex; align-items: center; font-size: 12px; }
  .acp-header-pill-summary { list-style: none; display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 8px; border-radius: var(--dsw-radius-sm, 6px); color: var(--dsw-alias-label-secondary, inherit); font-weight: 500; cursor: pointer; user-select: none; }
  .acp-header-pill-summary:hover, .acp-header-pill[open] > .acp-header-pill-summary { color: var(--dsw-alias-label-primary, inherit); background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.1)); }
  .acp-header-pill-summary::-webkit-details-marker { display: none; }
  .acp-header-dot { width: 7px; height: 7px; border-radius: 50%; flex: none; }
  .acp-header-menu { position: absolute; right: 0; top: calc(100% + 4px); z-index: 100; min-width: 200px; display: flex; flex-direction: column; gap: 2px; padding: 4px; border-radius: var(--dsw-radius-lg, 12px); background: var(--dsw-specific-menu, #ffffff); backdrop-filter: var(--dsw-menu-backdrop-filter, none); --dsw-elevation-stroke-color: var(--dsw-alias-border-l1); box-shadow: var(--dsw-elevation-prominent, 0 8px 24px rgba(0,0,0,0.12)); }
  .acp-header-menu-meta { padding: 6px 10px 4px; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary, inherit); }
  .acp-header-menu-item { display: flex; align-items: center; gap: 8px; width: 100%; border: 0; border-radius: var(--dsw-radius-sm, 6px); padding: 6px 10px; background: transparent; color: var(--dsw-alias-label-primary, inherit); font-size: 13px; line-height: 18px; text-align: left; cursor: pointer; }
  .acp-header-menu-item:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.1)); }
  .acp-status-dock { box-sizing: border-box; flex: none; display: flex; align-items: center; gap: 10px; margin: 0 auto; width: calc(100% - var(--dsh-composer-side-clearance, 16px) * 2 - var(--dsh-composer-dock-inset, 8px) * 4); max-width: calc(var(--dsh-composer-card-max-width, 952px) - var(--dsh-composer-dock-inset, 8px) * 4); padding: 8px 12px; border: 0; --dsw-elevation-stroke-color: var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-lg, 12px); background: var(--dsw-specific-menu, rgba(127,127,127,0.08)); backdrop-filter: var(--dsw-menu-backdrop-filter, none); box-shadow: var(--dsw-elevation-panel, 0 1px 4px rgba(0,0,0,0.08)); color: var(--dsw-alias-label-primary, inherit); font-size: 13px; line-height: 18px; }
  .acp-status-dock[data-acp-dock-tone="error"] { --dsw-elevation-stroke-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #ef4444) 40%, var(--dsw-alias-border-l1, transparent)); background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #ef4444) 8%, var(--dsw-specific-menu, transparent)); }
  .acp-status-dock[data-acp-dock-tone="warn"] { --dsw-elevation-stroke-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 40%, var(--dsw-alias-border-l1, transparent)); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 8%, var(--dsw-specific-menu, transparent)); }
  .acp-status-dock[data-acp-dock-tone="error"] .acp-dock-lead { color: var(--dsw-alias-state-error-primary); }
  .acp-status-dock[data-acp-dock-tone="warn"] .acp-dock-lead { color: var(--dsw-alias-state-warn-primary); }
  .acp-dock-lead { display: grid; flex: none; place-items: center; color: var(--dsw-alias-label-tertiary); }
  .acp-dock-copy { flex: 1 1 auto; min-width: 0; }
  .acp-dock-summary { font-weight: 500; overflow-wrap: anywhere; color: var(--dsw-alias-label-primary, inherit); }
  .acp-dock-detail { margin-top: 2px; font-size: 12px; line-height: 16px; color: var(--dsw-alias-label-secondary, inherit); overflow-wrap: anywhere; }
  .acp-dock-actions { display: flex; gap: 6px; flex: none; align-items: center; }
  .acp-dock-action { height: 24px; padding: 0 8px; }
  .acp-dock-btn { height: 24px; padding: 0 8px; border: 0.5px solid var(--dsw-alias-border-l3, rgba(127,127,127,0.35)); border-radius: var(--dsw-radius-sm, 6px); background: transparent; color: var(--dsw-alias-label-primary, inherit); font-size: 12px; cursor: pointer; }
  .acp-dock-btn:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.1)); }
  .acp-status-dock-plan { display: block; padding: 6px 12px; }
  .acp-dock-plan-body { display: flex; flex-direction: column; gap: 8px; }
  .acp-dock-plan-header { display: flex; align-items: center; gap: 10px; width: 100%; padding: 0; border: none; background: transparent; text-align: left; cursor: pointer; color: inherit; font: inherit; }
  .acp-dock-plan-title { flex: none; font-size: 13px; line-height: 24px; font-weight: 500; color: var(--dsw-alias-label-primary); }
  .acp-dock-plan-progress { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-tertiary); }
  .acp-dock-chevron { display: grid; flex: none; place-items: center; color: var(--dsw-alias-label-tertiary); }
  .acp-dock-plan-list { display: flex; flex-direction: column; gap: 8px; margin: 0; padding: 0; list-style: none; max-height: 180px; overflow-y: auto; }
  .acp-dock-plan-item { display: flex; align-items: center; gap: 10px; min-width: 0; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-secondary); }
  .acp-dock-plan-glyph { display: grid; flex: none; place-items: center; width: 16px; height: 16px; }
  .acp-dock-plan-content { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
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
  inject?(services: readonly string[], apply: (ctx: ClientContextLike & ComposerContext & StatusContext & FileLinkBridgeContext) => void): void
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
        className: 'acp-backend-hover',
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          fontSize: 12,
          lineHeight: '16px',
          color: 'var(--dsw-alias-hovercard-label-secondary, #cfd3d6)',
          overflowWrap: 'anywhere',
        },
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
    const primitives = resolveHostUiPrimitives(requireFn)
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

    const composerRemoteSource = createComposerRemoteSource()

    // Hook `modelDirectories` and composer controls synchronously so sessions
    // rendered before `remote.$mount()` settles never latch onto raw native models.
    ctx.inject?.(['sessions', 'modelDirectories'], composer => {
      registerComposerControls(composer, React, LOCALE_NAMESPACE, primitives, composerRemoteSource)
    })

    // Intercept clicks on legacy persisted `file://` links inside ACP chat messages.
    ctx.inject?.(['sessions', 'sidebarRight'], fileLinks => {
      installFileLinkBridge(fileLinks)
    })

    ctx.inject?.(['remote'], child => {
      let childDisposed = false
      if (typeof child.effect === 'function') {
        child.effect(() => () => {
          childDisposed = true
          composerRemoteSource.set(undefined)
        }, 'acp-bridge: remote lifecycle')
      }
      void child.remote.$mount?.({
        package: PLUGIN_ID,
        descriptors: [...composerRemote.descriptors, ...statusRemote.descriptors],
      }).then(() => {
        if (childDisposed) return
        child.inject?.([`remote.${composerNamespace}`], remoteCtx => {
          const remote = remoteCtx.remote?.[composerNamespace]
          composerRemoteSource.set(remote)
          if (typeof remoteCtx.effect === 'function') {
            remoteCtx.effect(() => () => {
              if (composerRemoteSource.get() === remote) composerRemoteSource.set(undefined)
            }, 'acp-bridge: composer remote binding')
          }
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
