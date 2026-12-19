/**
 * Compact header session utility control (`conversation.session.header.utilities`).
 *
 * Uses DSH's baseline `@deepseek-ai/dsh-client-ui-primitives` (`Menu`, `Button`,
 * `StateDot`, `Tooltip`, and native icons) so the trigger and translucent menu
 * match DSH's session header chrome in both light and dark themes. When account
 * quota or session cost is available, renders the structured Usage section
 * (grouped pools, `% left` + circular progress rings, reset countdown) inside
 * DSH's native `Menu` surface above native `Button` action rows. Falls back to
 * a token-styled native `<details>` popover in minimal environments without
 * host primitives. Completely hidden on non-ACP sessions.
 */
import type { ComposerActionKind, ComposerChange, ComposerSessionState, ComposerSettings } from '../../composer-contract'
import {
  QUOTA_PILL_WARN_PERCENT,
  formatSessionCost,
  summarizeQuotaAlert,
} from '../../shared/quota-model'
import type { DshMenuEntry, DshStateDotState, DshUiPrimitives } from '../host-compat/ui-primitives'
import type { SlotProps } from '../index'
import { formatCompactQuotaMeterLabel, renderQuotaPanel, renderQuotaRing, useQuotaResetRefresh } from './quota-panel'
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
  select?(change: ComposerChange): Promise<unknown>
  runAction(action: ComposerActionKind): Promise<unknown>
  copyDiagnostics(): Promise<string>
}

export interface HeaderPillProps extends SlotProps {
  store?: HeaderStoreLike
  tLocale?: (key: string, params?: Record<string, string | number>) => string
}

const noSubscribe = () => () => {}
const emptySnapshot = (): ReturnType<HeaderStoreLike['getSnapshot']> => ({})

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

interface PillUiState {
  readonly open: boolean
  readonly tick?: number
}

export function createHeaderPill(
  React: DockReactLike,
  defaultTranslate?: (key: string, params?: Record<string, string | number>) => string,
  primitives?: DshUiPrimitives,
) {
  const h = React.createElement
  const hasUseState = typeof React.useState === 'function'
  const useNativeMenu = primitives?.Menu !== undefined
    && primitives.Button !== undefined
    && hasUseState

  return function AcpHeaderPill(props: HeaderPillProps): unknown {
    const store = props.store
    const snap = React.useSyncExternalStore(store?.subscribe ?? noSubscribe, store?.getSnapshot ?? emptySnapshot)
    const uiState = hasUseState ? React.useState!<PillUiState>({ open: false }) : undefined
    const setUiState = uiState?.[1]
    useQuotaResetRefresh(
      React,
      snap.sessionState?.quota,
      setUiState === undefined ? undefined : () => { setUiState(prev => ({ ...prev, tick: (prev.tick ?? 0) + 1 })) },
    )
    if (snap.route === undefined || store === undefined) return null

    const t = props.t ?? props.tLocale ?? defaultTranslate
    const tr = (key: string, fallback: string) => {
      const raw = t?.(key)
      return raw === undefined || raw === key ? fallback : raw
    }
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

    const headlineLeftPercent = quotaAlert.headline?.remainingPercent
      ?? (quotaAlert.highestPercent !== undefined && quotaAlert.highestPercent >= QUOTA_PILL_WARN_PERCENT
        ? Math.max(0, Math.min(100, 100 - quotaAlert.highestPercent))
        : undefined)
    const headlineMeterLabel = quotaAlert.headline === undefined
      ? undefined
      : formatCompactQuotaMeterLabel(quotaAlert.headline, t)
    const headlineTooltip = headlineMeterLabel !== undefined
      ? (quotaAlert.headline?.remainingPercent !== undefined
        ? `${headlineMeterLabel}: ${trp('acpQuotaPercentLeft', '{percent}% left', { percent: quotaAlert.headline.remainingPercent })}`
        : headlineMeterLabel)
      : costText
    const tooltipLabel = [snap.route.label, phaseLabel, headlineTooltip].filter(Boolean).join(' · ')

    const pillBadgeText = headlineLeftPercent !== undefined
      ? trp('acpPillQuotaLeft', '{percent}% left', { percent: headlineLeftPercent })
      : quotaAlert.level === 'exhausted'
        ? tr('acpQuotaStatusExhausted', 'Limit reached')
        : quotaAlert.level === 'warning'
          ? tr('acpQuotaStatusNearLimit', 'Near limit')
          : undefined
    const pillRingPercent = headlineLeftPercent ?? (quotaAlert.level === 'exhausted' ? 0 : 15)
    const pillQuotaBadge = quotaAlert.pillWarning && pillBadgeText !== undefined
      ? h('span', {
        className: 'acp-header-quota-badge',
        'data-acp-quota-level': quotaAlert.level,
      },
        renderQuotaRing(React, {
          remainingPercent: pillRingPercent,
          tone: quotaAlert.level === 'exhausted' ? 'exhausted' : 'warning',
          size: 13,
          className: 'acp-header-quota-ring',
        }),
        pillBadgeText,
      )
      : null

    const extraOptions = (snap.settings?.extraOptions ?? []).filter(opt => opt.options.length > 0 && opt.mutable !== false)
    const optionLocked = paused || (session?.turnPhase !== undefined && session.turnPhase !== 'idle')
    const extraActionMap = new Map<string, { readonly configId: string; readonly value: string }>()
    let extraIdx = 0
    const extraMenuEntries: DshMenuEntry[] = []
    for (const opt of extraOptions) {
      extraMenuEntries.push({ type: 'separator', id: `sep-extra-${opt.id}` })
      const currentChoice = opt.options.find(c => c.value === opt.currentValue)
      extraMenuEntries.push({
        type: 'label',
        id: `label-extra-${opt.id}`,
        text: `${opt.name}: ${currentChoice?.name ?? opt.currentValue}`,
      })
      for (const choice of opt.options) {
        const entryId = `extra-${String(extraIdx++)}`
        extraActionMap.set(entryId, { configId: opt.id, value: choice.value })
        const selected = choice.value === opt.currentValue
        extraMenuEntries.push({
          id: entryId,
          label: selected ? `✓ ${choice.name}` : choice.name,
          ...(optionLocked || selected ? { disabled: true } : {}),
        })
      }
    }

    const runMenuAction = (id: string): void => {
      const extraTarget = extraActionMap.get(id)
      if (extraTarget !== undefined) {
        void store.select?.({ category: 'extra', configId: extraTarget.configId, value: extraTarget.value })
        return
      }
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

    const quotaPanel = renderQuotaPanel(React, {
      quota,
      sessionCost: session?.sessionCost,
      t,
      primitives,
      compact: true,
      showHeader: true,
      onRefresh: () => { void store.runAction('refresh_quota') },
      dataTarget: snap.route.backend,
    })

    if (useNativeMenu && uiState !== undefined) {
      const [{ open }, setUi] = uiState
      const setOpen = (next: boolean | ((prev: boolean) => boolean)) => {
        setUi(prev => ({ ...prev, open: typeof next === 'function' ? next(prev.open) : next }))
      }
      const Menu = primitives.Menu
      const Button = primitives.Button
      const StateDot = primitives.StateDot
      const Tooltip = primitives.Tooltip
      const ChevronDown = primitives.IconChevronDownOutlineRegular
      const iconOf = (Icon: unknown) => (Icon === undefined ? undefined : h(Icon, { size: 14, 'aria-hidden': true }))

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

      if (quotaPanel !== null) {
        const renderMenuAction = (id: string, label: string, Icon: unknown) => h(Button, {
          key: id,
          size: 'sm',
          variant: 'ghost',
          role: 'menuitem',
          className: 'acp-header-menu-action',
          'data-acp-menu-action': id,
          onClick: () => {
            setOpen(false)
            runMenuAction(id)
          },
        },
          iconOf(Icon),
          h('span', { className: 'acp-header-menu-action-label' }, label),
        )

        return h(Menu, {
          open,
          onClose: () => { setOpen(false) },
          portal: true,
          autoFocus: true,
          align: 'end',
          side: 'bottom',
          className: 'acp-header-menu-anchor',
          listClassName: 'acp-header-menu-list acp-header-menu-list-rich',
          anchor,
        },
          h('div', { className: 'acp-header-menu-status' }, statusMeta),
          ...extraOptions.flatMap((opt) => {
            const currentChoice = opt.options.find(c => c.value === opt.currentValue)
            return [
              h('div', { key: `sep-extra-${opt.id}`, className: 'acp-header-menu-sep', role: 'separator' }),
              h('div', { key: `label-extra-${opt.id}`, className: 'acp-header-menu-status' }, `${opt.name}: ${currentChoice?.name ?? opt.currentValue}`),
              h('div', { key: `group-extra-${opt.id}`, className: 'acp-header-menu-actions' },
                ...opt.options.map((choice) => {
                  const selected = choice.value === opt.currentValue
                  return h(Button, {
                    key: `extra-${opt.id}-${choice.value}`,
                    size: 'sm',
                    variant: 'ghost',
                    role: 'menuitem',
                    disabled: optionLocked || selected,
                    className: 'acp-header-menu-action',
                    'data-acp-extra-option': `${opt.id}:${choice.value}`,
                    onClick: () => {
                      setOpen(false)
                      void store.select?.({ category: 'extra', configId: opt.id, value: choice.value })
                    },
                  },
                    h('span', { className: 'acp-header-menu-action-label' }, selected ? `✓ ${choice.name}` : choice.name),
                  )
                }),
              ),
            ]
          }),
          h('div', { className: 'acp-header-menu-sep', role: 'separator' }),
          quotaPanel,
          h('div', { className: 'acp-header-menu-sep', role: 'separator' }),
          h('div', { className: 'acp-header-menu-actions' },
            paused
              ? renderMenuAction('resume', tr('acpActionResume', 'Resume'), primitives.IconPlayOutlineRegular)
              : renderMenuAction('pause', tr('acpActionPause', 'Pause'), primitives.IconPauseOutlineRegular),
            renderMenuAction('restart', tr('acpActionRestart', 'Restart CLI'), primitives.IconRefreshOutlineRegular),
            renderMenuAction('restart_fresh', tr('acpActionRestartFresh', 'New ACP context'), primitives.IconNewChatOutlineRegular),
            renderMenuAction('refresh', tr('acpActionRefresh', 'Refresh options'), primitives.IconRefreshOutlineRegular),
          ),
          h('div', { className: 'acp-header-menu-sep', role: 'separator' }),
          h('div', { className: 'acp-header-menu-actions' },
            renderMenuAction('diagnostics', tr('acpCopyDiagnostics', 'Copy diagnostics'), primitives.IconCopyOutlineRegular),
          ),
        )
      }

      const items: DshMenuEntry[] = [
        { type: 'label', id: 'status', text: statusMeta },
        ...extraMenuEntries,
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
        quotaPanel === null ? null : h('div', { className: 'acp-header-menu-sep', role: 'separator' }),
        quotaPanel,
        quotaPanel === null ? null : h('div', { className: 'acp-header-menu-sep', role: 'separator' }),
        ...extraOptions.flatMap(opt => [
          h('div', { key: `meta-${opt.id}`, className: 'acp-header-menu-meta' }, opt.name),
          ...opt.options.map(choice => {
            const selected = choice.value === opt.currentValue
            return h('button', {
              key: `extra-${opt.id}-${choice.value}`,
              type: 'button',
              role: 'menuitem',
              className: 'acp-header-menu-item',
              disabled: optionLocked || selected,
              onClick: closeOnClick(() => {
                void store.select?.({ category: 'extra', configId: opt.id, value: choice.value })
              }),
            }, selected ? `✓ ${choice.name}` : choice.name)
          }),
        ]),
        paused
          ? h('button', { key: 'resume', type: 'button', role: 'menuitem', className: 'acp-header-menu-item', onClick: closeOnClick(() => runMenuAction('resume')) }, tr('acpActionResume', 'Resume'))
          : h('button', { key: 'pause', type: 'button', role: 'menuitem', className: 'acp-header-menu-item', onClick: closeOnClick(() => runMenuAction('pause')) }, tr('acpActionPause', 'Pause')),
        h('button', { key: 'restart', type: 'button', role: 'menuitem', className: 'acp-header-menu-item', onClick: closeOnClick(() => runMenuAction('restart')) }, tr('acpActionRestart', 'Restart CLI')),
        h('button', { key: 'fresh', type: 'button', role: 'menuitem', className: 'acp-header-menu-item', onClick: closeOnClick(() => runMenuAction('restart_fresh')) }, tr('acpActionRestartFresh', 'New ACP context')),
        h('button', { key: 'refresh', type: 'button', role: 'menuitem', className: 'acp-header-menu-item', onClick: closeOnClick(() => runMenuAction('refresh')) }, tr('acpActionRefresh', 'Refresh options')),
        quotaPanel === null
          ? h('button', { key: 'refresh_quota', type: 'button', role: 'menuitem', className: 'acp-header-menu-item', onClick: closeOnClick(() => runMenuAction('refresh_quota')) }, tr('acpActionRefreshQuota', 'Refresh usage'))
          : null,
        h('button', { key: 'diag', type: 'button', role: 'menuitem', className: 'acp-header-menu-item', onClick: closeOnClick(() => runMenuAction('diagnostics')) }, tr('acpCopyDiagnostics', 'Copy diagnostics')),
      ),
    )
  }
}
