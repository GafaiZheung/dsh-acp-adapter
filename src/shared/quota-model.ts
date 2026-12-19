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

const MAX_EPOCH_MS = 8.64e15

function epochToIso(num: number): string | undefined {
  if (!Number.isFinite(num) || num <= 0) return undefined
  // Seconds (< 1e11) → ms; milliseconds (< 1e14) → ms; microseconds (< 1e17) → ms; nanoseconds → ms.
  let ms = num
  if (num < 100_000_000_000) ms = num * 1_000
  else if (num >= 100_000_000_000_000_000) ms = Math.floor(num / 1_000_000)
  else if (num >= 100_000_000_000_000) ms = Math.floor(num / 1_000)
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_EPOCH_MS) return undefined
  const date = new Date(ms)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

/** Normalize a Unix epoch (seconds, ms, µs, ns) or ISO string to ISO-8601 without throwing. */
export function normalizeResetTimestamp(raw: unknown): string | undefined {
  if (typeof raw === 'number') {
    return epochToIso(raw)
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed === '') return undefined
    if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
      return epochToIso(Number(trimmed))
    }
    const parsed = Date.parse(trimmed)
    if (Number.isFinite(parsed) && Math.abs(parsed) <= MAX_EPOCH_MS) {
      const date = new Date(parsed)
      return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
    }
  }
  return undefined
}

/**
 * Clamp and normalize a raw percentage to 2 decimal places while never rounding
 * a non-exhausted value (`< 100`) up to `100` (preserving `effectiveMeterPercent`'s
 * anti-false-exhaustion guarantee and eliminating IEEE-754 noise like `28.000000000000004`).
 */
export function normalizeQuotaPercent(raw: number, max = 1000): number {
  const clamped = Math.max(0, Math.min(max, raw))
  const rounded = Math.round(clamped * 100) / 100
  return clamped < 100 && rounded >= 100 ? 99.99 : rounded
}

/** Convert a window duration in minutes (e.g. Codex 300 / 10080) to ISO-8601 duration. */
export function minutesToIsoWindow(minutes: number): string | undefined {
  if (!Number.isFinite(minutes) || minutes <= 0) return undefined
  const rounded = Math.round(minutes)
  if (rounded % (24 * 60) === 0) return `P${String(rounded / (24 * 60))}D`
  if (rounded % 60 === 0) return `PT${String(rounded / 60)}H`
  return `PT${String(rounded)}M`
}

/** Soonest future reset epoch (ms) across all meters in `quota`, if any. */
export function nextQuotaResetAtMs(
  quota: AcpQuotaSnapshot | undefined | null,
  nowMs = Date.now(),
): number | undefined {
  if (quota === undefined || quota === null) return undefined
  let earliest: number | undefined
  for (const pool of quota.pools) {
    for (const meter of pool.meters) {
      if (meter.resetsAt === undefined) continue
      const ms = Date.parse(meter.resetsAt)
      if (!Number.isFinite(ms) || ms <= nowMs) continue
      if (earliest === undefined || ms < earliest) earliest = ms
    }
  }
  return earliest
}

/** Whether a meter's reset timestamp has already passed relative to `nowMs`. */
export function isQuotaMeterExpired(meter: AcpQuotaMeter, nowMs = Date.now()): boolean {
  if (meter.resetsAt === undefined) return false
  const resetMs = Date.parse(meter.resetsAt)
  return Number.isFinite(resetMs) && resetMs <= nowMs
}

/** Raw (unrounded) consumed percentage for a meter, accounting for expired reset windows. */
function rawMeterPercent(meter: AcpQuotaMeter, nowMs: number): number | undefined {
  if (isQuotaMeterExpired(meter, nowMs)) return 0
  if (typeof meter.usedPercent === 'number' && Number.isFinite(meter.usedPercent)) {
    return Math.max(0, meter.usedPercent)
  }
  if (typeof meter.used === 'number' && typeof meter.limit === 'number' && Number.isFinite(meter.used) && meter.limit > 0) {
    return Math.max(0, (meter.used / meter.limit) * 100)
  }
  if (typeof meter.remaining === 'number' && typeof meter.limit === 'number' && Number.isFinite(meter.remaining) && meter.limit > 0) {
    return Math.max(0, ((meter.limit - meter.remaining) / meter.limit) * 100)
  }
  return undefined
}

/** Effective consumed percentage (0..100+) for a meter, accounting for expired reset windows. */
export function effectiveMeterPercent(meter: AcpQuotaMeter, nowMs = Date.now()): number | undefined {
  const raw = rawMeterPercent(meter, nowMs)
  if (raw === undefined) return undefined
  // Avoid rounding 99.5%–99.9% up to 100% before the allowance is genuinely exhausted.
  return raw < 100 ? Math.min(99, Math.round(raw)) : Math.round(raw)
}

/** Effective remaining percentage (0..100) for a meter, accounting for expired reset windows. */
export function effectiveRemainingPercent(meter: AcpQuotaMeter, nowMs = Date.now()): number | undefined {
  const used = effectiveMeterPercent(meter, nowMs)
  if (used === undefined) return undefined
  return Math.max(0, Math.min(100, 100 - used))
}

export type QuotaWindowDescriptor =
  | { readonly kind: 'custom'; readonly label: string }
  | { readonly kind: 'weekly' }
  | { readonly kind: 'daily' }
  | { readonly kind: 'monthly' }
  | { readonly kind: 'hours'; readonly count: number }
  | { readonly kind: 'days'; readonly count: number }
  | { readonly kind: 'minutes'; readonly count: number }
  | { readonly kind: 'credits' }
  | { readonly kind: 'extra' }
  | { readonly kind: 'model_weekly'; readonly model: string }
  | { readonly kind: 'primary' }
  | { readonly kind: 'secondary' }

/** Structured window classification for localized UI headings (e.g. `Weekly limit`, `5h limit`). */
export function describeQuotaWindow(meter: Pick<AcpQuotaMeter, 'meterId' | 'label' | 'window'>): QuotaWindowDescriptor {
  if (meter.label !== undefined && meter.label.trim() !== '') {
    return { kind: 'custom', label: meter.label.trim() }
  }
  const idLower = meter.meterId.trim().toLowerCase()
  if (idLower === 'seven_day_opus') return { kind: 'model_weekly', model: 'Opus' }
  if (idLower === 'seven_day_sonnet') return { kind: 'model_weekly', model: 'Sonnet' }
  if (idLower === 'credits' || idLower === 'balance') return { kind: 'credits' }
  if (idLower === 'overage') return { kind: 'extra' }

  const rawWin = meter.window?.trim()
  if (rawWin !== undefined && rawWin !== '') {
    const winLower = rawWin.toLowerCase()
    if (winLower === 'p7d' || winLower === 'p1w' || winLower === '7 days' || winLower === '7d' || winLower === 'weekly' || winLower === 'seven_day') {
      return { kind: 'weekly' }
    }
    if (winLower === 'pt24h' || winLower === 'p1d' || winLower === '24h' || winLower === 'daily') {
      return { kind: 'daily' }
    }
    if (winLower === 'p30d' || winLower === 'p1m' || winLower === '30d' || winLower === 'monthly') {
      return { kind: 'monthly' }
    }
    if (winLower === 'pt5h' || winLower === '5 hours' || winLower === '5h' || winLower === 'five_hour') {
      return { kind: 'hours', count: 5 }
    }
    const isoHours = /^PT(\d+)H$/iu.exec(rawWin)
    if (isoHours !== null) return { kind: 'hours', count: Number(isoHours[1]) }
    const isoDays = /^P(\d+)D$/iu.exec(rawWin)
    if (isoDays !== null) {
      const days = Number(isoDays[1])
      if (days === 7) return { kind: 'weekly' }
      if (days === 1) return { kind: 'daily' }
      return { kind: 'days', count: days }
    }
    const isoMins = /^PT(\d+)M$/iu.exec(rawWin)
    if (isoMins !== null) {
      const mins = Number(isoMins[1])
      if (mins === 10080) return { kind: 'weekly' }
      if (mins === 1440) return { kind: 'daily' }
      if (mins % 60 === 0) return { kind: 'hours', count: mins / 60 }
      return { kind: 'minutes', count: mins }
    }
    const plainHours = /^(\d+)\s*(?:h|hr|hrs|hour|hours)$/iu.exec(rawWin)
    if (plainHours !== null) return { kind: 'hours', count: Number(plainHours[1]) }
    const plainDays = /^(\d+)\s*(?:d|day|days)$/iu.exec(rawWin)
    if (plainDays !== null) {
      const days = Number(plainDays[1])
      return days === 7 ? { kind: 'weekly' } : { kind: 'days', count: days }
    }
    return { kind: 'custom', label: rawWin }
  }

  if (idLower === 'five_hour' || idLower.endsWith('-5h') || idLower.endsWith('_5h')) return { kind: 'hours', count: 5 }
  if (idLower === 'seven_day' || idLower === 'weekly' || idLower.endsWith('-weekly') || idLower.endsWith('_weekly') || idLower.endsWith('-7d')) {
    return { kind: 'weekly' }
  }
  if (idLower === 'daily') return { kind: 'daily' }
  if (idLower === 'monthly') return { kind: 'monthly' }
  if (idLower === 'primary') return { kind: 'primary' }
  if (idLower === 'secondary') return { kind: 'secondary' }
  return { kind: 'custom', label: meter.meterId }
}

/** Format a numeric amount with optional currency/unit (e.g. `$184.50`, `500 req`). */
export function formatQuotaAmount(value: number, unit?: string): string {
  const cleanUnit = unit?.trim() ?? ''
  if (cleanUnit.toUpperCase() === 'USD') return `$${value.toFixed(2)}`
  return cleanUnit !== '' ? `${String(value)} ${cleanUnit}` : String(value)
}

const SPECIFIC_METER_ID_LABELS: Readonly<Record<string, string>> = {
  seven_day_opus: 'Opus 7d',
  seven_day_sonnet: 'Sonnet 7d',
  overage: 'Extra usage',
  balance: 'Credits',
  credits: 'Credits',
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
  const idLower = meter.meterId.trim().toLowerCase()
  const specificId = SPECIFIC_METER_ID_LABELS[idLower]
  if (specificId !== undefined) return specificId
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
  const knownId = KNOWN_WINDOW_LABELS[idLower]
  if (knownId !== undefined) return knownId
  if (idLower.endsWith('-5h') || idLower.endsWith('_5h')) return '5h'
  if (idLower.endsWith('-weekly') || idLower.endsWith('_weekly') || idLower.endsWith('-7d')) return '7d'
  if (idLower === 'primary') return 'Primary'
  if (idLower === 'secondary') return 'Secondary'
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
  const expired = isQuotaMeterExpired(meter, nowMs)
  const pct = effectiveMeterPercent(meter, nowMs)
  if (pct !== undefined && (meter.usedPercent !== undefined || meter.unit === undefined)) {
    return `${String(pct)}% used`
  }
  const unit = meter.unit?.trim() ?? ''
  const fmtUnit = (n: number) => (unit.toUpperCase() === 'USD' ? `$${n.toFixed(2)}` : unit ? `${String(n)} ${unit}` : String(n))
  if (typeof meter.used === 'number' && typeof meter.limit === 'number') {
    return `${fmtUnit(expired ? 0 : meter.used)} / ${fmtUnit(meter.limit)}`
  }
  if (typeof meter.remaining === 'number' && typeof meter.limit === 'number') {
    return `${fmtUnit(expired ? meter.limit : meter.remaining)} / ${fmtUnit(meter.limit)} left`
  }
  if (typeof meter.remaining === 'number') {
    return `${fmtUnit(meter.remaining)} left`
  }
  if (pct !== undefined) return `${String(pct)}% used`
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
    readonly label?: string
    readonly window?: string
    readonly usedPercent?: number
    readonly remainingPercent?: number
    readonly resetsIn?: string
    readonly resetsAt?: string
  }
}

function classifyMeterStatus(
  meter: AcpQuotaMeter,
  pct: number | undefined,
  expired: boolean,
  warnPercent = QUOTA_DOCK_WARN_PERCENT,
): AcpQuotaMeterStatus {
  if (expired) return 'ok'
  const rawStatus = meter.status?.toLowerCase()
  if (rawStatus === 'exhausted' || rawStatus === 'rejected' || rawStatus === 'rate_limited') return 'exhausted'
  if (pct !== undefined && pct >= 100) return 'exhausted'
  if (typeof meter.remaining === 'number' && typeof meter.limit === 'number' && meter.limit > 0 && meter.remaining <= 0) {
    return 'exhausted'
  }
  if (rawStatus === 'warning' || rawStatus === 'allowed_warning') return 'warning'
  if (pct !== undefined && pct >= warnPercent) return 'warning'
  return 'ok'
}

/** Classify a single meter's visual status (`ok`, `warning`, or `exhausted`). */
export function classifyQuotaMeterStatus(
  meter: AcpQuotaMeter,
  nowMs = Date.now(),
  warnPercent = QUOTA_PILL_WARN_PERCENT,
): AcpQuotaMeterStatus {
  const expired = isQuotaMeterExpired(meter, nowMs)
  const pct = effectiveMeterPercent(meter, nowMs)
  return classifyMeterStatus(meter, pct, expired, warnPercent)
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
      const status = classifyMeterStatus(meter, pct, expired, QUOTA_DOCK_WARN_PERCENT)
      if (status === 'exhausted') level = 'exhausted'
      else if (status === 'warning' && level !== 'exhausted') level = 'warning'

      const statusWeight = status === 'exhausted' ? 10_000 : status === 'warning' ? 5_000 : 0
      const pctWeight = pct ?? 0
      const primaryBonus = meter.meterId === 'primary' || meter.meterId === 'five_hour' ? 0.5 : 0
      const score = statusWeight + pctWeight + primaryBonus
      if (score > bestScore) {
        bestScore = score
        const resetsIn = expired ? undefined : formatRelativeReset(meter.resetsAt, nowMs)
        const remainingPercent = pct === undefined ? undefined : Math.max(0, Math.min(100, 100 - pct))
        headline = {
          poolId: pool.poolId,
          ...(pool.label === undefined ? {} : { poolLabel: pool.label }),
          meterId: meter.meterId,
          meterLabel: formatMeterLabel(meter),
          ...(meter.label === undefined ? {} : { label: meter.label }),
          ...(meter.window === undefined ? {} : { window: meter.window }),
          ...(pct === undefined ? {} : { usedPercent: pct }),
          ...(remainingPercent === undefined ? {} : { remainingPercent }),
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
 * - Authoritative `protocol` snapshots replace previous state directly, and are
 *   never clobbered or downgraded by fallback `probe` or incremental `_meta` updates.
 * - Full `probe` snapshots replace older `_meta` / `probe` state, but never
 *   regress backwards in `updatedAt` (e.g. an older disk JSONL tail vs fresher
 *   live `_meta` telemetry) or wipe out populated `_meta` pools with an empty note.
 * - Against prior `_meta` or `probe` snapshots, incremental `_meta` updates
 *   merge meters by `(poolId, meterId)` so 5h, 7d, and credits meters coexist.
 */
export function mergeQuotaSnapshots(
  previous: AcpQuotaSnapshot | undefined,
  incoming: AcpQuotaSnapshot,
): AcpQuotaSnapshot {
  if (previous === undefined) {
    return incoming
  }
  if (incoming.source === 'protocol' || incoming.source === undefined) {
    return incoming
  }
  if (previous.source === 'protocol') {
    return previous
  }
  if (incoming.source === 'probe') {
    if (incoming.updatedAt < previous.updatedAt) {
      return previous
    }
    if (previous.source === 'meta' && previous.pools.length > 0 && incoming.pools.length === 0) {
      return previous
    }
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
    updatedAt: Math.max(previous.updatedAt, incoming.updatedAt),
    ...(previous.source === 'probe' ? { source: 'probe' as const } : {}),
    pools: [...poolMap.values()],
  }
}
