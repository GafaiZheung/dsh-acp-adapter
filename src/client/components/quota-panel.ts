/**
 * Shared visual quota usage panel styled with DSH semantic tokens and native
 * DSH primitives (`Button`, `Tooltip`, icons) when available.
 *
 * Groups meters by quota pool (`Gemini Models`, `Claude and GPT models`, …)
 * with a two-column layout: window title + optional reset countdown on the
 * left, and remaining reading (`91% left`) + circular SVG progress ring on the
 * right. Shared by both `AcpHeaderPill` (inside DSH `Menu`) and
 * `Settings → General → ACP backends`.
 */
import type {
  AcpQuotaMeter,
  AcpQuotaMeterStatus,
  AcpQuotaSnapshot,
  AcpSessionCost,
} from '../../shared/quota-model'
import {
  classifyQuotaMeterStatus,
  describeQuotaWindow,
  effectiveRemainingPercent,
  formatMeterLabel,
  formatQuotaAmount,
  formatRelativeReset,
  formatSessionCost,
  isQuotaMeterExpired,
  nextQuotaResetAtMs,
} from '../../shared/quota-model'
import type { DshUiPrimitives } from '../host-compat/ui-primitives'

export interface QuotaReactLike {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
  useEffect?(effect: () => void | (() => void), deps?: readonly unknown[]): void
}

const MAX_RESET_TIMER_MS = 2_147_483_647

/**
 * Schedule a single wake-up re-render right after the soonest quota window
 * resets so stale countdowns and expired alert banners clear automatically.
 */
export function useQuotaResetRefresh(
  React: Pick<QuotaReactLike, 'useEffect'>,
  quota: AcpQuotaSnapshot | undefined | null,
  onReset: (() => void) | undefined,
): void {
  const nextResetAtMs = nextQuotaResetAtMs(quota)
  if (typeof React.useEffect !== 'function') return
  React.useEffect(() => {
    if (nextResetAtMs === undefined || onReset === undefined) return
    const delayMs = nextResetAtMs - Date.now()
    if (delayMs > MAX_RESET_TIMER_MS) return
    const timer = setTimeout(() => { onReset() }, Math.max(50, delayMs + 250))
    return () => { clearTimeout(timer) }
  }, [nextResetAtMs])
}

export type QuotaTranslate = (key: string, params?: Record<string, string | number>) => string

const RING_RADIUS = 7
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS
const DEFAULT_MAX_METERS = 12

function interpolateParams(template: string, params: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/gu, (_m, key: string) => String(params[key] ?? `{${key}}`))
}

function makeTranslators(t?: QuotaTranslate) {
  const tr = (key: string, fallback: string): string => {
    const raw = t?.(key)
    return raw === undefined || raw === key ? fallback : raw
  }
  const trp = (key: string, fallback: string, params: Record<string, string | number>): string => {
    const raw = t?.(key, params)
    return raw === undefined || raw === key ? interpolateParams(fallback, params) : interpolateParams(raw, params)
  }
  return { tr, trp }
}

/** Localized human-readable window heading (e.g. `Weekly limit` / `5h limit`). */
export function formatQuotaWindowTitle(
  meter: Pick<AcpQuotaMeter, 'meterId' | 'label' | 'window'>,
  t?: QuotaTranslate,
): string {
  const { tr, trp } = makeTranslators(t)
  const desc = describeQuotaWindow(meter)
  switch (desc.kind) {
    case 'custom': return desc.label
    case 'weekly': return tr('acpQuotaWindowWeekly', 'Weekly limit')
    case 'daily': return tr('acpQuotaWindowDaily', 'Daily limit')
    case 'monthly': return tr('acpQuotaWindowMonthly', 'Monthly limit')
    case 'hours': return trp('acpQuotaWindowHours', '{count}h limit', { count: desc.count })
    case 'days': return trp('acpQuotaWindowDays', '{count}d limit', { count: desc.count })
    case 'minutes': return trp('acpQuotaWindowMinutes', '{count}m limit', { count: desc.count })
    case 'credits': return tr('acpQuotaWindowCredits', 'Extra credits')
    case 'extra': return tr('acpQuotaWindowExtra', 'Extra usage')
    case 'model_weekly': return trp('acpQuotaWindowModelWeekly', '{model} weekly limit', { model: desc.model })
    case 'primary': return tr('acpQuotaWindowPrimary', 'Primary limit')
    case 'secondary': return tr('acpQuotaWindowSecondary', 'Secondary limit')
  }
}

/**
 * Localized compact window/meter chip label (e.g. `5h`, `7d`, `Sonnet 7d`,
 * or localized `额外用量` / `附加额度` when non-duration word labels are used).
 */
export function formatCompactQuotaMeterLabel(
  meter: Pick<AcpQuotaMeter, 'meterId' | 'label' | 'window'>,
  t?: QuotaTranslate,
): string {
  if (meter.label !== undefined && meter.label.trim() !== '') {
    return meter.label.trim()
  }
  const { tr } = makeTranslators(t)
  const desc = describeQuotaWindow(meter)
  switch (desc.kind) {
    case 'credits': return tr('acpQuotaWindowCredits', 'Credits')
    case 'extra': return tr('acpQuotaWindowExtra', 'Extra usage')
    case 'primary': return tr('acpQuotaWindowPrimary', 'Primary')
    case 'secondary': return tr('acpQuotaWindowSecondary', 'Secondary')
    default: return formatMeterLabel(meter)
  }
}

export interface QuotaRingOptions {
  readonly remainingPercent: number
  readonly tone: AcpQuotaMeterStatus
  readonly size?: number
  readonly className?: string
}

/**
 * Circular remaining-allowance ring matching DSH's hairline stroke style:
 * the consumed gap opens clockwise from 12 o'clock while the remaining colored
 * arc wraps smoothly back up to 12 o'clock.
 */
export function renderQuotaRing(React: QuotaReactLike, options: QuotaRingOptions): unknown {
  const h = React.createElement
  const size = options.size ?? 18
  const clamped = Math.max(0, Math.min(100, options.remainingPercent))
  const filled = RING_CIRCUMFERENCE * (clamped / 100)
  const gap = RING_CIRCUMFERENCE - filled
  const className = options.className === undefined ? 'acp-quota-ring' : `acp-quota-ring ${options.className}`

  return h('svg', {
    className,
    viewBox: '0 0 18 18',
    width: size,
    height: size,
    'data-acp-quota-tone': options.tone,
    'data-acp-quota-left': String(Math.round(clamped)),
    'aria-hidden': true,
    focusable: 'false',
  },
    h('circle', {
      className: 'acp-quota-ring-track',
      cx: 9,
      cy: 9,
      r: RING_RADIUS,
      'data-acp-quota-tone': clamped <= 0 ? options.tone : undefined,
    }),
    clamped > 0
      ? h('circle', {
        className: 'acp-quota-ring-fill',
        cx: 9,
        cy: 9,
        r: RING_RADIUS,
        'data-acp-quota-tone': options.tone,
        strokeDasharray: `${filled.toFixed(2)} ${RING_CIRCUMFERENCE.toFixed(2)}`,
        strokeDashoffset: (-gap).toFixed(2),
        transform: 'rotate(-90 9 9)',
      })
      : null,
  )
}

function formatMeterReading(
  meter: AcpQuotaMeter,
  tone: AcpQuotaMeterStatus,
  remainingPercent: number | undefined,
  expired: boolean,
  t?: QuotaTranslate,
): { readonly valueText?: string; readonly ringPercent?: number } {
  const { tr, trp } = makeTranslators(t)

  if (remainingPercent !== undefined && (meter.usedPercent !== undefined || meter.unit === undefined)) {
    return {
      valueText: trp('acpQuotaPercentLeft', '{percent}% left', { percent: remainingPercent }),
      ringPercent: remainingPercent,
    }
  }
  if (typeof meter.remaining === 'number' && Number.isFinite(meter.remaining)) {
    const amount = formatQuotaAmount(expired && typeof meter.limit === 'number' ? meter.limit : meter.remaining, meter.unit)
    return {
      valueText: trp('acpQuotaAmountLeft', '{amount} left', { amount }),
      ringPercent: remainingPercent ?? (meter.remaining > 0 ? 100 : 0),
    }
  }
  if (typeof meter.used === 'number' && typeof meter.limit === 'number' && Number.isFinite(meter.used) && meter.limit > 0) {
    const leftAmount = Math.max(0, meter.limit - (expired ? 0 : meter.used))
    return {
      valueText: trp('acpQuotaAmountLeft', '{amount} left', { amount: formatQuotaAmount(leftAmount, meter.unit) }),
      ringPercent: remainingPercent ?? Math.round((leftAmount / meter.limit) * 100),
    }
  }
  if (remainingPercent !== undefined) {
    return {
      valueText: trp('acpQuotaPercentLeft', '{percent}% left', { percent: remainingPercent }),
      ringPercent: remainingPercent,
    }
  }
  if (tone === 'exhausted') {
    return { valueText: tr('acpQuotaStatusExhausted', 'Limit reached'), ringPercent: 0 }
  }
  if (tone === 'warning') {
    return { valueText: tr('acpQuotaStatusNearLimit', 'Near limit'), ringPercent: 15 }
  }
  if (meter.status !== undefined && meter.status.trim() !== '') {
    return { valueText: meter.status.trim(), ringPercent: 100 }
  }
  return {}
}

export interface QuotaPanelOptions {
  readonly quota?: AcpQuotaSnapshot | null
  readonly sessionCost?: AcpSessionCost | null
  readonly t?: QuotaTranslate
  readonly primitives?: DshUiPrimitives
  readonly compact?: boolean
  readonly showHeader?: boolean
  readonly onRefresh?: () => void
  readonly maxMeters?: number
  readonly nowMs?: number
  readonly dataTarget?: string
}

/**
 * Render the multi-pool Usage panel (`Usage` → bold pool names → two-column
 * limit/reset rows with `% left` + circular ring, plus optional session cost).
 */
export function renderQuotaPanel(React: QuotaReactLike, options: QuotaPanelOptions): unknown {
  const h = React.createElement
  const { tr, trp } = makeTranslators(options.t)
  const nowMs = options.nowMs ?? Date.now()
  const maxMeters = options.maxMeters ?? DEFAULT_MAX_METERS
  const quota = options.quota
  const costText = formatSessionCost(options.sessionCost)

  const poolNodes: unknown[] = []
  let renderedMeters = 0

  if (quota !== undefined && quota !== null) {
    for (let poolIndex = 0; poolIndex < quota.pools.length; poolIndex += 1) {
      const pool = quota.pools[poolIndex]!
      if (renderedMeters >= maxMeters) break
      const rowNodes: unknown[] = []
      for (let meterIndex = 0; meterIndex < pool.meters.length; meterIndex += 1) {
        const meter = pool.meters[meterIndex]!
        if (renderedMeters >= maxMeters) break
        renderedMeters += 1
        const expired = isQuotaMeterExpired(meter, nowMs)
        const remainingPercent = effectiveRemainingPercent(meter, nowMs)
        const tone = classifyQuotaMeterStatus(meter, nowMs)
        const title = formatQuotaWindowTitle(meter, options.t)
        const countdown = expired ? undefined : formatRelativeReset(meter.resetsAt, nowMs)
        const resetText = countdown === undefined
          ? undefined
          : trp('acpQuotaResetsInTitle', 'Resets in {time}', { time: countdown })
        const { valueText, ringPercent } = formatMeterReading(meter, tone, remainingPercent, expired, options.t)

        rowNodes.push(
          h('div', {
            key: `${pool.poolId}#${String(poolIndex)}:${meter.meterId}#${String(meterIndex)}`,
            className: 'acp-quota-row',
            'data-acp-quota-meter': meter.meterId,
            'data-acp-quota-tone': tone,
          },
            h('div', { className: 'acp-quota-row-info' },
              h('div', { className: 'acp-quota-row-label' }, title),
              resetText === undefined ? null : h('div', { className: 'acp-quota-row-reset' }, resetText),
            ),
            h('div', { className: 'acp-quota-row-metric' },
              valueText === undefined
                ? null
                : h('span', { className: 'acp-quota-row-value', 'data-acp-quota-tone': tone }, valueText),
              ringPercent === undefined
                ? null
                : renderQuotaRing(React, { remainingPercent: ringPercent, tone, size: 18 }),
            ),
          ),
        )
      }
      if (rowNodes.length === 0) continue
      const poolTitle = pool.label?.trim()
      poolNodes.push(
        h('div', {
          key: `${pool.poolId}#${String(poolIndex)}`,
          className: 'acp-quota-pool',
          'data-acp-quota-pool': pool.poolId,
        },
          poolTitle === undefined || poolTitle === ''
            ? null
            : h('div', { className: 'acp-quota-pool-title' }, poolTitle),
          h('div', { className: 'acp-quota-meters' }, ...rowNodes),
        ),
      )
    }
  }

  const noteText = poolNodes.length === 0 && quota != null && quota.note !== undefined && quota.note.trim() !== ''
    ? quota.note.trim()
    : undefined

  if (poolNodes.length === 0 && noteText === undefined && costText === undefined) {
    return null
  }

  const showHeader = options.showHeader !== false
  const refreshLabel = tr('acpActionRefreshQuota', 'Refresh usage')
  const Button = options.primitives?.Button
  const Tooltip = options.primitives?.Tooltip
  const RefreshIcon = options.primitives?.IconRefreshOutlineRegular

  let refreshControl: unknown = null
  if (options.onRefresh !== undefined) {
    const iconEl = RefreshIcon !== undefined ? h(RefreshIcon, { size: 13, 'aria-hidden': true }) : '↻'
    const btn = Button !== undefined
      ? h(Button, {
        size: 'sm',
        variant: 'ghost',
        className: 'acp-quota-refresh-btn',
        'aria-label': refreshLabel,
        'data-acp-quota-action': 'refresh',
        onClick: (event?: { stopPropagation?: () => void }) => {
          event?.stopPropagation?.()
          options.onRefresh?.()
        },
      }, iconEl)
      : h('button', {
        type: 'button',
        className: 'acp-quota-refresh-fallback',
        'aria-label': refreshLabel,
        'data-acp-quota-action': 'refresh',
        onClick: (event?: { stopPropagation?: () => void }) => {
          event?.stopPropagation?.()
          options.onRefresh?.()
        },
      }, iconEl)
    refreshControl = Tooltip !== undefined
      ? h(Tooltip, { label: refreshLabel, side: 'top', portal: true }, btn)
      : btn
  }

  return h('div', {
    className: options.compact ? 'acp-quota-panel acp-quota-panel-compact' : 'acp-quota-panel',
    'data-acp-quota-panel': options.dataTarget ?? 'true',
  },
    showHeader
      ? h('div', { className: 'acp-quota-head' },
        h('div', { className: 'acp-quota-heading' }, tr('acpQuotaUsageTitle', 'Usage')),
        refreshControl,
      )
      : null,
    poolNodes.length > 0 ? h('div', { className: 'acp-quota-pools' }, ...poolNodes) : null,
    noteText === undefined ? null : h('div', { className: 'acp-quota-note' }, noteText),
    costText === undefined
      ? null
      : h('div', { className: 'acp-quota-cost-row' },
        h('span', { className: 'acp-quota-cost-label' }, tr('acpSessionCostTitle', 'Session cost')),
        h('span', { className: 'acp-quota-cost-value' }, costText),
      ),
  )
}
