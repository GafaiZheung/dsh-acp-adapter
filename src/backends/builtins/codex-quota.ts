/**
 * Codex quota extraction from ACP `_meta` payloads and read-only tail scanning
 * of `$CODEX_HOME/sessions` (`~/.codex/sessions`) `token_count` JSONL records.
 *
 * Never reads `~/.codex/auth.json`, never touches Keychain credentials, and
 * makes zero network requests.
 */
import { open, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { AcpQuotaMeter, AcpQuotaSnapshot, AcpQuotaSource } from '../../shared/quota-model'
import { minutesToIsoWindow, normalizeQuotaPercent, normalizeResetTimestamp } from '../../shared/quota-model'
import type { QuotaProbeContext } from '../types'

const TAIL_READ_BYTES = 64 * 1024
const MAX_TAIL_READ_BYTES = 512 * 1024
const MAX_CANDIDATE_FILES = 4
const MAX_STAT_FILES_PER_DAY = 64
const MAX_TOTAL_STAT_FILES = 96

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function parseWindowMeter(
  meterId: string,
  defaultLabel: string | undefined,
  raw: unknown,
): AcpQuotaMeter | undefined {
  const rec = asRecord(raw)
  if (rec === undefined) return undefined
  const rawPct = rec['used_percent'] ?? rec['usedPercent']
  const usedPercent = typeof rawPct === 'number' && Number.isFinite(rawPct)
    ? normalizeQuotaPercent(rawPct, 1000)
    : undefined
  const rawMins = rec['window_minutes'] ?? rec['windowMinutes']
  const windowFromMins = typeof rawMins === 'number' && Number.isFinite(rawMins)
    ? minutesToIsoWindow(rawMins)
    : undefined
  const window = typeof rec['window'] === 'string' && rec['window'].trim() !== ''
    ? rec['window'].trim()
    : windowFromMins
  const resetsAt = normalizeResetTimestamp(rec['resets_at'] ?? rec['resetsAt'])
  if (usedPercent === undefined && resetsAt === undefined) return undefined
  return {
    meterId,
    ...(defaultLabel === undefined ? {} : { label: defaultLabel }),
    ...(usedPercent === undefined ? {} : { usedPercent }),
    ...(window === undefined ? {} : { window }),
    ...(resetsAt === undefined ? {} : { resetsAt }),
  }
}

/** Parse a Codex `rate_limits` object into a normalized `AcpQuotaSnapshot`. */
export function parseCodexRateLimits(
  rawLimits: unknown,
  source: AcpQuotaSource = 'probe',
  updatedAt = Date.now(),
): AcpQuotaSnapshot | undefined {
  const rec = asRecord(rawLimits)
  if (rec === undefined) return undefined

  const meters: AcpQuotaMeter[] = []
  const primary = parseWindowMeter('primary', undefined, rec['primary'])
  if (primary !== undefined) meters.push(primary)
  const secondary = parseWindowMeter('secondary', undefined, rec['secondary'])
  if (secondary !== undefined) meters.push(secondary)

  const credits = asRecord(rec['credits'])
  if (credits !== undefined && credits['unlimited'] !== true && credits['has_credits'] !== false) {
    const rawBal = credits['balance']
    const balance = typeof rawBal === 'number'
      ? rawBal
      : typeof rawBal === 'string' && rawBal.trim() !== ''
        ? Number(rawBal)
        : Number.NaN
    if (Number.isFinite(balance) && balance >= 0) {
      meters.push({
        meterId: 'credits',
        label: 'Credits',
        remaining: balance,
        unit: 'credits',
      })
    }
  }

  if (meters.length === 0) return undefined
  const planType = typeof rec['plan_type'] === 'string'
    ? rec['plan_type'].trim()
    : typeof rec['planType'] === 'string'
      ? rec['planType'].trim()
      : ''
  const formattedPlan = planType !== ''
    ? `${planType.charAt(0).toUpperCase()}${planType.slice(1)}`
    : undefined
  const label = formattedPlan !== undefined ? `Codex (${formattedPlan})` : 'Codex'

  return {
    pools: [{
      poolId: 'codex',
      label,
      meters,
    }],
    updatedAt,
    source,
  }
}

/** Extract Codex rate limits when embedded in `usage_update._meta`. */
export function extractCodexUsageMeta(
  meta: Readonly<Record<string, unknown>>,
  updatedAt = Date.now(),
): AcpQuotaSnapshot | undefined {
  const candidate = meta['_codex/rateLimits']
    ?? meta['codex/rateLimits']
    ?? meta['rateLimits']
    ?? meta['rate_limits']
    ?? meta['limits']
  return parseCodexRateLimits(candidate, 'meta', updatedAt)
}

async function listSortedEntries(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir)
    return entries
      .filter(name => !name.startsWith('.'))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
  } catch {
    return []
  }
}

async function findRecentCodexSessionFiles(sessionsRoot: string, signal: AbortSignal): Promise<string[]> {
  const files: { path: string; mtimeMs: number }[] = []
  const rootEntries = await listSortedEntries(sessionsRoot)

  const rootJsonls = rootEntries.filter(name => name.endsWith('.jsonl')).slice(0, MAX_STAT_FILES_PER_DAY)
  for (const file of rootJsonls) {
    if (signal.aborted || files.length >= MAX_TOTAL_STAT_FILES) break
    const full = join(sessionsRoot, file)
    try {
      const st = await stat(full)
      if (st.isFile() && st.size > 0) files.push({ path: full, mtimeMs: st.mtimeMs })
    } catch { /* ignore */ }
  }

  const years = rootEntries.filter(name => /^\d{4}$/u.test(name)).slice(0, 2)
  for (const year of years) {
    if (signal.aborted || files.length >= MAX_TOTAL_STAT_FILES) break
    const yearPath = join(sessionsRoot, year)
    const months = (await listSortedEntries(yearPath)).filter(name => /^\d{1,2}$/u.test(name)).slice(0, 2)
    for (const month of months) {
      if (signal.aborted || files.length >= MAX_TOTAL_STAT_FILES) break
      const monthPath = join(yearPath, month)
      const days = (await listSortedEntries(monthPath)).filter(name => /^\d{1,2}$/u.test(name)).slice(0, 3)
      for (const day of days) {
        if (signal.aborted || files.length >= MAX_TOTAL_STAT_FILES) break
        const dayPath = join(monthPath, day)
        const jsonls = (await listSortedEntries(dayPath)).filter(name => name.endsWith('.jsonl')).slice(0, MAX_STAT_FILES_PER_DAY)
        for (const file of jsonls) {
          const full = join(dayPath, file)
          try {
            const st = await stat(full)
            if (st.isFile() && st.size > 0) files.push({ path: full, mtimeMs: st.mtimeMs })
          } catch {
            /* file rotated or removed */
          }
          if (files.length >= MAX_TOTAL_STAT_FILES) break
        }
      }
    }
  }
  return files
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, MAX_CANDIDATE_FILES)
    .map(item => item.path)
}

async function readTailText(
  filePath: string,
  maxBytes = TAIL_READ_BYTES,
): Promise<{ text: string; mtimeMs: number; truncated: boolean } | undefined> {
  const handle = await open(filePath, 'r')
  try {
    const st = await handle.stat()
    if (!st.isFile() || st.size <= 0) return undefined
    const length = Math.min(st.size, maxBytes)
    const offset = st.size - length
    const buf = Buffer.allocUnsafe(length)
    const { bytesRead } = await handle.read(buf, 0, length, offset)
    if (bytesRead <= 0) return undefined
    let raw = buf.subarray(0, bytesRead).toString('utf8')
    if (offset > 0) {
      const firstNewline = raw.indexOf('\n')
      if (firstNewline >= 0) raw = raw.slice(firstNewline + 1)
    }
    return { text: raw, mtimeMs: st.mtimeMs, truncated: offset > 0 }
  } finally {
    await handle.close().catch(() => {})
  }
}

/** Extract the latest `token_count` `rate_limits` snapshot from JSONL text lines. */
export function parseCodexSessionJsonlTail(text: string, fallbackUpdatedAt = Date.now()): AcpQuotaSnapshot | undefined {
  const lines = text.split(/\r?\n/u)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim()
    if (!line || !line.includes('rate_limits')) continue
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>
      const payload = asRecord(parsed['payload']) ?? parsed
      if (payload['type'] !== 'token_count' && parsed['type'] !== 'token_count') continue
      const info = asRecord(payload['info'])
      const rateLimits = payload['rate_limits'] ?? info?.['rate_limits']
      if (rateLimits === undefined) continue
      const tsRaw = typeof parsed['timestamp'] === 'string' ? Date.parse(parsed['timestamp']) : Number.NaN
      const updatedAt = Number.isFinite(tsRaw) ? tsRaw : fallbackUpdatedAt
      const snapshot = parseCodexRateLimits(rateLimits, 'probe', updatedAt)
      if (snapshot !== undefined) return snapshot
    } catch {
      /* partial line or malformed JSON */
    }
  }
  return undefined
}

/** Bounded read-only probe reading the latest Codex local session `rate_limits`. */
export async function probeCodexLocalQuota(context: QuotaProbeContext): Promise<AcpQuotaSnapshot | undefined> {
  const envHome = context.env['CODEX_HOME']?.trim() || process.env['CODEX_HOME']?.trim()
  const codexHome = envHome !== undefined && envHome !== '' ? envHome : join(homedir(), '.codex')
  const sessionsRoot = join(codexHome, 'sessions')
  try {
    const candidates = await findRecentCodexSessionFiles(sessionsRoot, context.signal)
    for (const filePath of candidates) {
      if (context.signal.aborted) return undefined
      const tail = await readTailText(filePath, TAIL_READ_BYTES).catch(() => undefined)
      if (tail === undefined) continue
      const snapshot = parseCodexSessionJsonlTail(tail.text, Math.round(tail.mtimeMs))
      if (snapshot !== undefined) return snapshot
      // When the newest session ends with >64 KiB of large tool outputs after
      // the last `token_count`, widen once before falling back to older files.
      if (tail.truncated && !context.signal.aborted) {
        const wider = await readTailText(filePath, MAX_TAIL_READ_BYTES).catch(() => undefined)
        if (wider !== undefined) {
          const widerSnapshot = parseCodexSessionJsonlTail(wider.text, Math.round(wider.mtimeMs))
          if (widerSnapshot !== undefined) return widerSnapshot
        }
      }
    }
  } catch (error) {
    context.logger?.debug(`codex quota probe skipped: ${error instanceof Error ? error.message : String(error)}`)
  }
  return undefined
}
