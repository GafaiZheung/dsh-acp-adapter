/**
 * Compact header session utility control (`conversation.session.header.utilities`).
 *
 * Uses DSH's baseline `@deepseek-ai/dsh-client-ui-primitives` (`Menu`, `Button`,
 * `StateDot`, `Tooltip`, and native icons) so the trigger and translucent menu
 * match DSH's session header chrome in both light and dark themes. Falls back
 * to a token-styled native `<details>` popover in minimal environments without
 * host primitives. Completely hidden on non-ACP sessions.
 */
import type { ComposerActionKind, ComposerSessionState, ComposerSettings } from '../../composer-contract'
import {
  formatQuotaMeterLine,
  formatSessionCost,
  summarizeQuotaAlert,
} from '../../shared/quota-model'
import type { DshMenuEntry, DshStateDotState, DshUiPrimitives } from '../host-compat/ui-primitives'
import type { SlotProps } from '../index'
import type { DockReactLike } from './status-dock'

export interface HeaderStoreLike {
  subscribe(notify: () => void): () => void
  getSnapshot(): {
    readonly route?: { readonly backend: string; readonly label: string }
    readonly settings?: ComposerSettings
    readonly model?: { readonly status?: string; readonly error?: string | null }
    readonly sessionState?: ComposerSessionState
  }
  load(fresh?: boolean): Promise<unknown>
  runAction(action: ComposerActionKind): Promise<unknown>
  copyDiagnostics(): Promise<string>
}

export interface HeaderPillProps extends SlotProps {
  store?: HeaderStoreLike
  tLocale?: (key: string, params?: Record<string, string | number>) => string
}

const noSubscribe = () => () => {}
const emptySnapshot = (): ReturnType<HeaderStoreLike['getSnapshot']> => ({})
const MAX_HEADER_QUOTA_ROWS = 6

function interpolateParams(template: string, params: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/gu, (_m, key: string) => String(params[key] ?? `{${key}}`))
}

function dotStateFor(phase: string, quotaLevel: 'none' | 'ok' | 'warning' | 'exhausted', pillWarning: boolean): DshStateDotState {
  if (phase === 'connecting' || phase === 'handshaked') return 'ongoing'
  if (phase === 'paused') return 'warning'
  if (phase === 'error' || quotaLevel === 'exhausted') return 'error'
  if (pillWarning) return 'warning'
  if (phase === 'session_ready') return 'done'
  return 'idle'
}

function fallbackDotColor(state: DshStateDotState): string {
  switch (state) {
    case 'done': return 'var(--dsw-alias-state-success-primary, #22c55e)'
    case 'ongoing': return 'var(--dsw-alias-state-business-primary, #3b82f6)'
    case 'warning': return 'var(--dsw-alias-state-warn-primary, #f59e0b)'
    case 'error': return 'var(--dsw-alias-state-error-primary, #ef4444)'
    case 'idle': return 'var(--dsw-alias-state-idle-primary, #94a3b8)'
  }
}

export function createHeaderPill(
  React: DockReactLike,
  defaultTranslate?: (key: string, params?: Record<string, string | number>) => string,
  primitives?: DshUiPrimitives,
) {
  const h = React.createElement
  const useNativeMenu = primitives?.Menu !== undefined
    && primitives.Button !== undefined
    && typeof React.useState === 'function'

  return function AcpHeaderPill(props: HeaderPillProps): unknown {
    const store = props.store
    const snap = React.useSyncExternalStore(store?.subscribe ?? noSubscribe, store?.getSnapshot ?? emptySnapshot)
    const openState = useNativeMenu ? React.useState!(false) : undefined
    if (snap.route === undefined || store === undefined) return null

    const t = props.t ?? props.tLocale ?? defaultTranslate
    const tr = (key: string, fallback: string) => t?.(key) ?? fallback
    const trp = (key: string, fallback: string, params: Record<string, string | number>) => {
      const raw = t?.(key, params)
      return raw === undefined || raw === key ? interpolateParams(fallback, params) : interpolateParams(raw, params)
    }

    const session = snap.sessionState
    const paused = snap.settings?.paused === true || session?.paused === true
    const hasError = snap.settings?.problem !== undefined || snap.model?.status === 'error'
    const phase = paused ? 'paused' : hasError ? 'error' : session?.connectionPhase ?? 'detached'

    const quota = session?.quota ?? undefined
    const quotaAlert = summarizeQuotaAlert(quota)
    const costText = formatSessionCost(session?.sessionCost)
    const dotState = dotStateFor(phase, quotaAlert.level, quotaAlert.pillWarning)

    const phaseLabel = phase === 'session_ready' ? tr('acpPhaseReady', 'Ready')
      : phase === 'connecting' || phase === 'handshaked' ? tr('acpPhaseConnecting', 'Connecting')
        : phase === 'paused' ? tr('acpStatusPaused', 'Paused')
          : phase === 'error' ? tr('acpStatusFailed', 'Startup failed')
            : tr('acpPhaseIdle', 'Idle')

    const statusMeta = [
      phaseLabel,
      session?.processId === undefined ? undefined : `PID ${String(session.processId)}`,
      session?.acpSessionId === undefined ? undefined : session.acpSessionId.slice(0, 8),
    ].filter(Boolean).join(' · ')

    const multiPool = (quota?.pools.length ?? 0) > 1
    const quotaLines: string[] = []
    if (quota !== undefined) {
      for (const pool of quota.pools) {
        for (const meter of pool.meters) {
          if (quotaLines.length >= MAX_HEADER_QUOTA_ROWS) break
          quotaLines.push(formatQuotaMeterLine(pool, meter, {
            multiPool,
            formatReset: time => trp('acpQuotaResetsIn', 'resets in {time}', { time }),
          }))
        }
      }
    }
    const quotaNote = quotaLines.length === 0 && quota?.note !== undefined && quota.note.trim() !== ''
      ? quota.note.trim()
      : undefined
    const costLine = costText === undefined
      ? undefined
      : trp('acpSessionCostLabel', 'Session cost: {cost}', { cost: costText })

    const headlineTooltip = quotaAlert.headline !== undefined
      ? (quotaAlert.headline.usedPercent !== undefined
        ? `${quotaAlert.headline.meterLabel}: ${String(quotaAlert.headline.usedPercent)}%`
        : quotaAlert.headline.meterLabel)
      : costText
    const tooltipLabel = [snap.route.label, phaseLabel, headlineTooltip].filter(Boolean).join(' · ')

    const pillQuotaBadge = quotaAlert.pillWarning && quotaAlert.headline?.usedPercent !== undefined
      ? h('span', {
        className: 'acp-header-quota-badge',
        'data-acp-quota-level': quotaAlert.level,
      }, `${String(quotaAlert.headline.usedPercent)}%`)
      : null

    const runMenuAction = (id: string): void => {
      switch (id) {
        case 'resume':
        case 'pause':
        case 'restart':
        case 'restart_fresh':
        case 'refresh_quota':
          void store.runAction(id)
          break
        case 'refresh':
          void store.load(true)
          break
        case 'diagnostics':
          void store.copyDiagnostics()
          break
      }
    }

    if (useNativeMenu && openState !== undefined) {
      const [open, setOpen] = openState
      const Menu = primitives.Menu
      const Button = primitives.Button
      const StateDot = primitives.StateDot
      const Tooltip = primitives.Tooltip
      const ChevronDown = primitives.IconChevronDownOutlineRegular
      const iconOf = (Icon: unknown) => (Icon === undefined ? undefined : h(Icon, { size: 14 }))

      const usageMetaEntries: DshMenuEntry[] = [
        ...quotaLines.map((line, index): DshMenuEntry => ({
          type: 'label',
          id: `quota-${String(index)}`,
          text: line,
        })),
        ...(quotaNote === undefined ? [] : [{ type: 'label' as const, id: 'quota-note', text: quotaNote }]),
        ...(costLine === undefined ? [] : [{ type: 'label' as const, id: 'session-cost', text: costLine }]),
      ]

      const items: DshMenuEntry[] = [
        { type: 'label', id: 'status', text: statusMeta },
        ...usageMetaEntries,
        { type: 'separator', id: 'sep-status' },
        paused
          ? { id: 'resume', label: tr('acpActionResume', 'Resume'), icon: iconOf(primitives.IconPlayOutlineRegular) }
          : { id: 'pause', label: tr('acpActionPause', 'Pause'), icon: iconOf(primitives.IconPauseOutlineRegular) },
        { id: 'restart', label: tr('acpActionRestart', 'Restart CLI'), icon: iconOf(primitives.IconRefreshOutlineRegular) },
        { id: 'restart_fresh', label: tr('acpActionRestartFresh', 'New ACP context'), icon: iconOf(primitives.IconNewChatOutlineRegular) },
        { id: 'refresh', label: tr('acpActionRefresh', 'Refresh options'), icon: iconOf(primitives.IconRefreshOutlineRegular) },
        { id: 'refresh_quota', label: tr('acpActionRefreshQuota', 'Refresh usage'), icon: iconOf(primitives.IconRefreshOutlineRegular) },
        { type: 'separator', id: 'sep-diag' },
        { id: 'diagnostics', label: tr('acpCopyDiagnostics', 'Copy diagnostics'), icon: iconOf(primitives.IconCopyOutlineRegular) },
      ]

      const dot = StateDot !== undefined
        ? h(StateDot, { state: dotState, size: dotState === 'ongoing' ? 12 : 10 })
        : h('span', { className: 'acp-header-dot', style: { background: fallbackDotColor(dotState) }, 'aria-hidden': true })

      const trigger = h(Button, {
        size: 'sm',
        variant: 'ghost',
        className: 'acp-header-trigger',
        'aria-label': tooltipLabel,
        'aria-haspopup': 'menu',
        'aria-expanded': open,
        'data-acp-backend': snap.route.backend,
        'data-acp-phase': phase,
        onClick: () => { setOpen(prev => !prev) },
      },
        dot,
        h('span', { className: 'acp-header-label' }, snap.route.label),
        pillQuotaBadge,
        ChevronDown !== undefined ? h(ChevronDown, { size: 12, className: 'acp-header-chevron', 'aria-hidden': true }) : null,
      )

      const anchor = Tooltip !== undefined
        ? h(Tooltip, { label: tooltipLabel, side: 'bottom', portal: true, disabled: open }, trigger)
        : trigger

      return h(Menu, {
        open,
        onClose: () => { setOpen(false) },
        portal: true,
        autoFocus: true,
        dense: true,
        align: 'end',
        side: 'bottom',
        className: 'acp-header-menu-anchor',
        listClassName: 'acp-header-menu-list',
        items,
        onSelect: (id: string) => {
          setOpen(false)
          runMenuAction(id)
        },
        anchor,
      })
    }

    const closeOnClick = (action: () => void) => (event?: { currentTarget?: { closest?: (sel: string) => { removeAttribute(name: string): void } | null } }) => {
      event?.currentTarget?.closest?.('details')?.removeAttribute('open')
      action()
    }

    return h('details', {
      className: 'acp-header-pill',
      'data-acp-backend': snap.route.backend,
      'data-acp-phase': phase,
    },
      h('summary', { className: 'acp-header-pill-summary', title: tooltipLabel },
        h('span', { className: 'acp-header-dot', style: { background: fallbackDotColor(dotState) }, 'aria-hidden': true }),
        h('span', { className: 'acp-header-label' }, snap.route.label),
        pillQuotaBadge,
      ),
      h('div', { className: 'acp-header-menu', role: 'menu' },
        h('div', { className: 'acp-header-menu-meta' }, statusMeta),
        ...quotaLines.map((line, index) => h('div', { key: `quota-${String(index)}`, className: 'acp-header-menu-meta' }, line)),
        quotaNote === undefined ? null : h('div', { key: 'quota-note', className: 'acp-header-menu-meta' }, quotaNote),
        costLine === undefined ? null : h('div', { key: 'session-cost', className: 'acp-header-menu-meta' }, costLine),
        paused
          ? h('button', { key: 'resume', type: 'button', role: 'menuitem', className: 'acp-header-menu-item', onClick: closeOnClick(() => runMenuAction('resume')) }, tr('acpActionResume', 'Resume'))
          : h('button', { key: 'pause', type: 'button', role: 'menuitem', className: 'acp-header-menu-item', onClick: closeOnClick(() => runMenuAction('pause')) }, tr('acpActionPause', 'Pause')),
        h('button', { key: 'restart', type: 'button', role: 'menuitem', className: 'acp-header-menu-item', onClick: closeOnClick(() => runMenuAction('restart')) }, tr('acpActionRestart', 'Restart CLI')),
        h('button', { key: 'fresh', type: 'button', role: 'menuitem', className: 'acp-header-menu-item', onClick: closeOnClick(() => runMenuAction('restart_fresh')) }, tr('acpActionRestartFresh', 'New ACP context')),
        h('button', { key: 'refresh', type: 'button', role: 'menuitem', className: 'acp-header-menu-item', onClick: closeOnClick(() => runMenuAction('refresh')) }, tr('acpActionRefresh', 'Refresh options')),
        h('button', { key: 'refresh_quota', type: 'button', role: 'menuitem', className: 'acp-header-menu-item', onClick: closeOnClick(() => runMenuAction('refresh_quota')) }, tr('acpActionRefreshQuota', 'Refresh usage')),
        h('button', { key: 'diag', type: 'button', role: 'menuitem', className: 'acp-header-menu-item', onClick: closeOnClick(() => runMenuAction('diagnostics')) }, tr('acpCopyDiagnostics', 'Copy diagnostics')),
      ),
    )
  }
}
