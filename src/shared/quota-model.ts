/**
 * Canonical account quota, rate-limit window, and cumulative session cost model
 * shared between the Host bridge, backend dialects, and the Web Client.
 *
 * Zero Node dependencies so the browser bundle imports it directly. Modeled on
 * the ACP Quotas & Limits (`quota/status` / `quota/status_update`) pools-and-meters
 * schema plus `usage_update.cost`.
 */

export interface AcpSessionCost {
  readonly amount: number
  readonly currency: string
}

export type AcpQuotaMeterStatus = 'ok' | 'warning' | 'exhausted'

export type AcpQuotaSource = 'protocol' | 'meta' | 'probe'

export interface AcpQuotaMeter {
  readonly meterId: string
  readonly label?: string
  /** Percentage consumed (0–100) for rolling window or allowance meters. */
  readonly usedPercent?: number
  readonly used?: number
  readonly limit?: number
  readonly remaining?: number
  readonly unit?: string
  /** ISO-8601 duration (e.g. `PT5H`, `P7D`, `P1M`) or human duration label. */
  readonly window?: string
  /** ISO-8601 timestamp when the window or allowance resets. */
  readonly resetsAt?: string
  readonly status?: AcpQuotaMeterStatus | string
}

export interface AcpQuotaPool {
  readonly poolId: string
  readonly label?: string
  readonly description?: string
  readonly state?: string
  readonly meters: readonly AcpQuotaMeter[]
}

export interface AcpQuotaSnapshot {
  readonly pools: readonly AcpQuotaPool[]
  readonly updatedAt: number
  readonly source?: AcpQuotaSource
  readonly note?: string
}

/** Header pill trigger surfaces a compact `%` warning badge starting at 80%. */
export const QUOTA_PILL_WARN_PERCENT = 80

/** Ambient composer status dock surfaces a warning banner starting at 85%. */
export const QUOTA_DOCK_WARN_PERCENT = 85

/** Normalize a Unix epoch (seconds or milliseconds) or ISO string to ISO-8601. */
export function normalizeResetTimestamp(raw: unknown): string | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const ms = raw < 100_000_000_000 ? raw * 1000 : raw
    return new Date(ms).toISOString()
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed === '') return undefined
    if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
      const num = Number(trimmed)
      if (Number.isFinite(num) && num > 0) {
        const ms = num < 100_000_000_000 ? num * 1000 : num
        return new Date(ms).toISOString()
      }
    }
    const parsed = Date.parse(trimmed)
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
  }
  return undefined
}

/** Convert a window duration in minutes (e.g. Codex 300 / 10080) to ISO-8601 duration. */
export function minutesToIsoWindow(minutes: number): string | undefined {
  if (!Number.isFinite(minutes) || minutes <= 0) return undefined
  const rounded = Math.round(minutes)
  if (rounded % (24 * 60) === 0) return `P${String(rounded / (24 * 60))}D`
  if (rounded % 60 === 0) return `PT${String(rounded / 60)}H`
  return `PT${String(rounded)}M`
}

/** Whether a meter's reset timestamp has already passed relative to `nowMs`. */
export function isQuotaMeterExpired(meter: AcpQuotaMeter, nowMs = Date.now()): boolean {
  if (meter.resetsAt === undefined) return false
  const resetMs = Date.parse(meter.resetsAt)
  return Number.isFinite(resetMs) && resetMs <= nowMs
}

/** Effective consumed percentage (0..100+) for a meter, accounting for expired reset windows. */
export function effectiveMeterPercent(meter: AcpQuotaMeter, nowMs = Date.now()): number | undefined {
  if (isQuotaMeterExpired(meter, nowMs)) return 0
  if (typeof meter.usedPercent === 'number' && Number.isFinite(meter.usedPercent)) {
    return Math.max(0, Math.round(meter.usedPercent))
  }
  if (typeof meter.used === 'number' && typeof meter.limit === 'number' && Number.isFinite(meter.used) && meter.limit > 0) {
    return Math.max(0, Math.round((meter.used / meter.limit) * 100))
  }
  if (typeof meter.remaining === 'number' && typeof meter.limit === 'number' && Number.isFinite(meter.remaining) && meter.limit > 0) {
    return Math.max(0, Math.round(((meter.limit - meter.remaining) / meter.limit) * 100))
  }
  return undefined
}

const KNOWN_WINDOW_LABELS: Readonly<Record<string, string>> = {
  pt1h: '1h',
  pt5h: '5h',
  pt24h: '24h',
  p1d: '24h',
  p7d: '7d',
  p1w: '7d',
  p30d: '30d',
  p1m: '30d',
  '5 hours': '5h',
  '5h': '5h',
  '7 days': '7d',
  '7d': '7d',
  weekly: '7d',
  monthly: '30d',
  daily: '24h',
  five_hour: '5h',
  seven_day: '7d',
  seven_day_opus: 'Opus 7d',
  seven_day_sonnet: 'Sonnet 7d',
  overage: 'Extra usage',
}

/** Compact human-readable window/meter label (e.g. `5h`, `7d`, `Opus 7d`, `Credits`). */
export function formatMeterLabel(meter: Pick<AcpQuotaMeter, 'meterId' | 'label' | 'window'>): string {
  if (meter.label !== undefined && meter.label.trim() !== '') {
    return meter.label.trim()
  }
  if (meter.window !== undefined && meter.window.trim() !== '') {
    const rawWin = meter.window.trim()
    const knownWin = KNOWN_WINDOW_LABELS[rawWin.toLowerCase()]
    if (knownWin !== undefined) return knownWin
    const isoHours = /^PT(\d+)H$/iu.exec(rawWin)
    if (isoHours !== null) return `${isoHours[1]}h`
    const isoDays = /^P(\d+)D$/iu.exec(rawWin)
    if (isoDays !== null) return `${isoDays[1]}d`
    const isoMins = /^PT(\d+)M$/iu.exec(rawWin)
    if (isoMins !== null) {
      const mins = Number(isoMins[1])
      if (mins === 300) return '5h'
      if (mins === 10080) return '7d'
      return mins % 60 === 0 ? `${String(mins / 60)}h` : `${String(mins)}m`
    }
    return rawWin
  }
  const idLower = meter.meterId.trim().toLowerCase()
  const knownId = KNOWN_WINDOW_LABELS[idLower]
  if (knownId !== undefined) return knownId
  if (idLower.endsWith('-5h') || idLower.endsWith('_5h')) return '5h'
  if (idLower.endsWith('-weekly') || idLower.endsWith('_weekly') || idLower.endsWith('-7d')) return '7d'
  if (idLower === 'primary') return 'Primary'
  if (idLower === 'secondary') return 'Secondary'
  if (idLower === 'balance' || idLower === 'credits') return 'Credits'
  return meter.meterId
}

/** Format a compact relative countdown until `resetsAt` (e.g. `42m`, `2h 15m`, `3d 4h`). */
export function formatRelativeReset(resetsAt: string | undefined, nowMs = Date.now()): string | undefined {
  if (resetsAt === undefined) return undefined
  const targetMs = Date.parse(resetsAt)
  if (!Number.isFinite(targetMs)) return undefined
  const diffMs = targetMs - nowMs
  if (diffMs <= 0) return undefined
  if (diffMs < 60_000) return '<1m'
  const totalMinutes = Math.ceil(diffMs / 60_000)
  if (totalMinutes < 60) return `${String(totalMinutes)}m`
  const totalHours = Math.floor(totalMinutes / 60)
  const remMinutes = totalMinutes % 60
  if (totalHours < 24) {
    return remMinutes === 0 ? `${String(totalHours)}h` : `${String(totalHours)}h ${String(remMinutes)}m`
  }
  const days = Math.floor(totalHours / 24)
  const remHours = totalHours % 24
  return remHours === 0 ? `${String(days)}d` : `${String(days)}d ${String(remHours)}h`
}

/** Format cumulative session cost (e.g. `$0.14`, `$0.0042`, `0.14 EUR`). */
export function formatSessionCost(cost: AcpSessionCost | undefined | null): string | undefined {
  if (cost === undefined || cost === null || !Number.isFinite(cost.amount) || cost.amount < 0) return undefined
  const currency = cost.currency.trim().toUpperCase() || 'USD'
  const decimals = cost.amount > 0 && cost.amount < 0.01 ? 4 : 2
  const formatted = cost.amount.toFixed(decimals)
  if (currency === 'USD') return `$${formatted}`
  return `${formatted} ${currency}`
}

function formatMeterValue(meter: AcpQuotaMeter, nowMs: number): string | undefined {
  const pct = effectiveMeterPercent(meter, nowMs)
  if (pct !== undefined && (meter.usedPercent !== undefined || meter.unit === undefined)) {
    return `${String(pct)}%`
  }
  const unit = meter.unit?.trim() ?? ''
  const fmtUnit = (n: number) => (unit.toUpperCase() === 'USD' ? `$${n.toFixed(2)}` : unit ? `${String(n)} ${unit}` : String(n))
  if (typeof meter.used === 'number' && typeof meter.limit === 'number') {
    return `${fmtUnit(meter.used)} / ${fmtUnit(meter.limit)}`
  }
  if (typeof meter.remaining === 'number' && typeof meter.limit === 'number') {
    return `${fmtUnit(meter.remaining)} / ${fmtUnit(meter.limit)}`
  }
  if (typeof meter.remaining === 'number') {
    return `${fmtUnit(meter.remaining)} left`
  }
  if (pct !== undefined) return `${String(pct)}%`
  if (meter.status !== undefined && meter.status !== '') return meter.status
  return undefined
}

/** Format one meter row for header menus, settings rows, and `/acp-usage`. */
export function formatQuotaMeterLine(
  pool: AcpQuotaPool,
  meter: AcpQuotaMeter,
  options?: {
    readonly multiPool?: boolean
    readonly nowMs?: number
    readonly formatReset?: (countdown: string) => string
  },
): string {
  const nowMs = options?.nowMs ?? Date.now()
  const meterLabel = formatMeterLabel(meter)
  const prefix = options?.multiPool && pool.label !== undefined && pool.label.trim() !== ''
    && !meterLabel.toLowerCase().includes(pool.label.trim().toLowerCase())
    ? `${pool.label.trim()} · ${meterLabel}`
    : meterLabel
  const value = formatMeterValue(meter, nowMs)
  const countdown = isQuotaMeterExpired(meter, nowMs) ? undefined : formatRelativeReset(meter.resetsAt, nowMs)
  const resetText = countdown === undefined
    ? undefined
    : (options?.formatReset !== undefined ? options.formatReset(countdown) : `resets in ${countdown}`)
  const head = value === undefined ? prefix : `${prefix}: ${value}`
  return resetText === undefined ? head : `${head} · ${resetText}`
}

export interface QuotaAlertSummary {
  readonly level: 'none' | 'ok' | 'warning' | 'exhausted'
  readonly pillWarning: boolean
  readonly highestPercent?: number
  readonly headline?: {
    readonly poolId: string
    readonly poolLabel?: string
    readonly meterId: string
    readonly meterLabel: string
    readonly usedPercent?: number
    readonly resetsIn?: string
    readonly resetsAt?: string
  }
}

function classifyMeterStatus(meter: AcpQuotaMeter, pct: number | undefined, expired: boolean): AcpQuotaMeterStatus {
  if (expired) return 'ok'
  const rawStatus = meter.status?.toLowerCase()
  if (rawStatus === 'exhausted' || rawStatus === 'rejected' || rawStatus === 'rate_limited') return 'exhausted'
  if (pct !== undefined && pct >= 100) return 'exhausted'
  if (typeof meter.remaining === 'number' && typeof meter.limit === 'number' && meter.limit > 0 && meter.remaining <= 0) {
    return 'exhausted'
  }
  if (rawStatus === 'warning' || rawStatus === 'allowed_warning') return 'warning'
  if (pct !== undefined && pct >= QUOTA_DOCK_WARN_PERCENT) return 'warning'
  return 'ok'
}

/** Evaluate overall alert urgency and pick the most representative headline meter. */
export function summarizeQuotaAlert(
  quota: AcpQuotaSnapshot | undefined | null,
  nowMs = Date.now(),
): QuotaAlertSummary {
  if (quota === undefined || quota === null || quota.pools.length === 0) {
    return { level: 'none', pillWarning: false }
  }
  let level: 'none' | 'ok' | 'warning' | 'exhausted' = 'none'
  let highestPercent: number | undefined
  let bestScore = -1
  let headline: QuotaAlertSummary['headline']

  for (const pool of quota.pools) {
    for (const meter of pool.meters) {
      if (level === 'none') level = 'ok'
      const expired = isQuotaMeterExpired(meter, nowMs)
      const pct = effectiveMeterPercent(meter, nowMs)
      if (pct !== undefined && (highestPercent === undefined || pct > highestPercent)) {
        highestPercent = pct
      }
      const status = classifyMeterStatus(meter, pct, expired)
      if (status === 'exhausted') level = 'exhausted'
      else if (status === 'warning' && level !== 'exhausted') level = 'warning'

      const statusWeight = status === 'exhausted' ? 10_000 : status === 'warning' ? 5_000 : 0
      const pctWeight = pct ?? 0
      const primaryBonus = meter.meterId === 'primary' || meter.meterId === 'five_hour' ? 0.5 : 0
      const score = statusWeight + pctWeight + primaryBonus
      if (score > bestScore) {
        bestScore = score
        const resetsIn = expired ? undefined : formatRelativeReset(meter.resetsAt, nowMs)
        headline = {
          poolId: pool.poolId,
          ...(pool.label === undefined ? {} : { poolLabel: pool.label }),
          meterId: meter.meterId,
          meterLabel: formatMeterLabel(meter),
          ...(pct === undefined ? {} : { usedPercent: pct }),
          ...(resetsIn === undefined ? {} : { resetsIn }),
          ...(meter.resetsAt === undefined || expired ? {} : { resetsAt: meter.resetsAt }),
        }
      }
    }
  }

  const pillWarning = level === 'exhausted'
    || level === 'warning'
    || (highestPercent !== undefined && highestPercent >= QUOTA_PILL_WARN_PERCENT)

  return {
    level,
    pillWarning,
    ...(highestPercent === undefined ? {} : { highestPercent }),
    ...(headline === undefined ? {} : { headline }),
  }
}

/**
 * Merge an incoming quota snapshot with an existing cached one:
 * - Full snapshots (`protocol` or `probe`) replace previous state directly.
 * - Incremental `_meta` updates (such as per-window rate-limit headers) merge
 *   meters by `(poolId, meterId)` into existing `_meta` pools so 5h and 7d
 *   windows coexist cleanly.
 */
export function mergeQuotaSnapshots(
  previous: AcpQuotaSnapshot | undefined,
  incoming: AcpQuotaSnapshot,
): AcpQuotaSnapshot {
  if (previous === undefined || incoming.source !== 'meta' || previous.source !== 'meta') {
    return incoming
  }
  const poolMap = new Map<string, AcpQuotaPool>()
  for (const pool of previous.pools) {
    poolMap.set(pool.poolId, pool)
  }
  for (const nextPool of incoming.pools) {
    const existing = poolMap.get(nextPool.poolId)
    if (existing === undefined) {
      poolMap.set(nextPool.poolId, nextPool)
      continue
    }
    const meterMap = new Map<string, AcpQuotaMeter>()
    for (const m of existing.meters) meterMap.set(m.meterId, m)
    for (const m of nextPool.meters) meterMap.set(m.meterId, m)
    poolMap.set(nextPool.poolId, {
      ...existing,
      ...nextPool,
      meters: [...meterMap.values()],
    })
  }
  return {
    ...incoming,
    pools: [...poolMap.values()],
  }
}
