/**
 * Antigravity CLI (`agy`) quota parsing and bounded `agy usage --json` probe.
 *
 * `agy usage --json` is available in Antigravity CLI >= 1.5.22 for personal
 * Google accounts (unavailable when signed in with a raw `GEMINI_API_KEY`).
 * Older binaries (< 1.5.22) skip process spawning and return an upgrade note.
 */
import { stat } from 'node:fs/promises'
import type { AcpQuotaMeter, AcpQuotaPool, AcpQuotaSnapshot } from '../../shared/quota-model'
import { normalizeQuotaPercent, normalizeResetTimestamp } from '../../shared/quota-model'
import type { QuotaProbeContext } from '../types'

const MAX_USAGE_STDOUT_BYTES = 64 * 1024
const AGY_USAGE_TIMEOUT_MS = 25_000
const AGY_USAGE_UPGRADE_NOTE = 'Update Antigravity CLI to v1.5.22+ (`agy update`) to view model quota pools.'
const GENERIC_AGY_WINDOW_NAME_RE = /^(?:(?:weekly|daily|monthly|hourly)|(?:one|two|three|four|five|six|seven|eight|twelve|twenty[-\s]*four|\d+)[\s-]*(?:h|hr|hrs|hour|hours|d|day|days|w|wk|week|weeks|m|min|mins|minute|minutes))\s+limit(?:\s+remaining)?$/iu

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** Parse a semantic version triple (`X.Y.Z`) from `agy --version` or `agentInfo.version`. */
export function parseAntigravityVersion(raw: string | undefined): readonly [number, number, number] | undefined {
  if (raw === undefined) return undefined
  const match = /(\d+)\.(\d+)\.(\d+)/u.exec(raw)
  if (match === null) return undefined
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return undefined
  }
  return [major, minor, patch]
}

/** Whether `agy` is known to support the non-interactive `agy usage --json` subcommand (>= 1.5.22). */
export function supportsAntigravityUsageCli(version: string | undefined): boolean | 'unknown' {
  const parsed = parseAntigravityVersion(version)
  if (parsed === undefined) return 'unknown'
  const [major, minor, patch] = parsed
  if (major !== 1) return major > 1
  if (minor !== 5) return minor > 5
  return patch >= 22
}

function parseBucketMeter(raw: unknown, fallbackIndex: number): AcpQuotaMeter | undefined {
  const rec = asRecord(raw)
  if (rec === undefined) return undefined
  const meterId = (typeof rec['id'] === 'string' && rec['id'].trim() !== ''
    ? rec['id'].trim()
    : typeof rec['meterId'] === 'string' && rec['meterId'].trim() !== ''
      ? rec['meterId'].trim()
      : `bucket-${String(fallbackIndex)}`)
  const window = typeof rec['window'] === 'string' && rec['window'].trim() !== ''
    ? rec['window'].trim()
    : undefined
  const rawLabel = typeof rec['label'] === 'string' && rec['label'].trim() !== ''
    ? rec['label'].trim()
    : undefined
  const rawName = typeof rec['name'] === 'string' && rec['name'].trim() !== ''
    ? rec['name'].trim()
    : undefined
  const label = rawLabel
    ?? (rawName !== undefined && !(window !== undefined && GENERIC_AGY_WINDOW_NAME_RE.test(rawName))
      ? rawName
      : undefined)

  let usedPercent: number | undefined
  const rawUsedPercent = rec['usedPercent'] ?? rec['used_percent']
  const rawUsedFraction = rec['used_fraction'] ?? rec['usedFraction']
  const rawRemainingFraction = rec['remaining_fraction'] ?? rec['remainingFraction']
  const rawRemainingPercent = rec['remaining_percent'] ?? rec['remainingPercent']
  if (typeof rawUsedPercent === 'number' && Number.isFinite(rawUsedPercent)) {
    usedPercent = normalizeQuotaPercent(rawUsedPercent, 100)
  } else if (typeof rawUsedFraction === 'number' && Number.isFinite(rawUsedFraction)) {
    usedPercent = normalizeQuotaPercent(rawUsedFraction * 100, 100)
  } else if (typeof rawRemainingFraction === 'number' && Number.isFinite(rawRemainingFraction)) {
    const rem = Math.max(0, Math.min(1, rawRemainingFraction))
    usedPercent = normalizeQuotaPercent((1 - rem) * 100, 100)
  } else if (typeof rawRemainingPercent === 'number' && Number.isFinite(rawRemainingPercent)) {
    usedPercent = normalizeQuotaPercent(100 - rawRemainingPercent, 100)
  }

  const resetsAt = normalizeResetTimestamp(rec['reset_time'] ?? rec['resetTime'] ?? rec['resets_at'] ?? rec['resetsAt'])
  if (usedPercent === undefined && resetsAt === undefined) return undefined
  return {
    meterId,
    ...(label === undefined ? {} : { label }),
    ...(usedPercent === undefined ? {} : { usedPercent }),
    ...(window === undefined ? {} : { window }),
    ...(resetsAt === undefined ? {} : { resetsAt }),
  }
}

/** Parse `agy usage --json` stdout into a normalized `AcpQuotaSnapshot`. */
export function parseAntigravityUsageJson(rawOutput: string, updatedAt = Date.now()): AcpQuotaSnapshot | undefined {
  const trimmed = rawOutput.trim()
  if (trimmed === '') return undefined
  const startIdx = trimmed.indexOf('{')
  if (startIdx < 0) return undefined
  let root: Record<string, unknown> | undefined
  try {
    root = asRecord(JSON.parse(trimmed.slice(startIdx)))
  } catch {
    const endIdx = trimmed.lastIndexOf('}')
    if (endIdx <= startIdx) return undefined
    try {
      root = asRecord(JSON.parse(trimmed.slice(startIdx, endIdx + 1)))
    } catch {
      return undefined
    }
  }
  if (root === undefined) return undefined

  const commandObj = asRecord(root['command'])
  const commandData = asRecord(commandObj?.['data'])
  const rootData = asRecord(root['data'])
  const rawGroups = commandData?.['groups']
    ?? rootData?.['groups']
    ?? root['groups']
    ?? root['pools']

  const pools: AcpQuotaPool[] = []
  if (Array.isArray(rawGroups)) {
    rawGroups.forEach((groupItem, groupIdx) => {
      const group = asRecord(groupItem)
      if (group === undefined) return
      const label = typeof group['name'] === 'string' && group['name'].trim() !== ''
        ? group['name'].trim()
        : typeof group['label'] === 'string' && group['label'].trim() !== ''
          ? group['label'].trim()
          : undefined
      const poolId = typeof group['id'] === 'string' && group['id'].trim() !== ''
        ? group['id'].trim()
        : typeof group['poolId'] === 'string' && group['poolId'].trim() !== ''
          ? group['poolId'].trim()
          : (label?.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '') || `group-${String(groupIdx)}`)
      const rawBuckets = Array.isArray(group['buckets'])
        ? group['buckets']
        : Array.isArray(group['meters'])
          ? group['meters']
          : []
      const meters: AcpQuotaMeter[] = []
      rawBuckets.forEach((bucket, bucketIdx) => {
        const parsed = parseBucketMeter(bucket, bucketIdx)
        if (parsed !== undefined) meters.push(parsed)
      })
      if (meters.length > 0) {
        pools.push({
          poolId,
          ...(label === undefined ? {} : { label }),
          meters,
        })
      }
    })
  } else if (Array.isArray(commandData?.['buckets'] ?? rootData?.['buckets'] ?? root['buckets'])) {
    const rawBuckets = (commandData?.['buckets'] ?? rootData?.['buckets'] ?? root['buckets']) as unknown[]
    const meters: AcpQuotaMeter[] = []
    rawBuckets.forEach((bucket, bucketIdx) => {
      const parsed = parseBucketMeter(bucket, bucketIdx)
      if (parsed !== undefined) meters.push(parsed)
    })
    if (meters.length > 0) {
      pools.push({ poolId: 'antigravity', label: 'Antigravity', meters })
    }
  }

  if (pools.length === 0) return undefined
  return {
    pools,
    updatedAt,
    source: 'probe',
  }
}

async function resolveSafeProbeCwd(cwd: string): Promise<string> {
  if (cwd.trim() !== '') {
    try {
      const info = await stat(cwd)
      if (info.isDirectory()) return cwd
    } catch {
      /* deleted worktree or missing session cwd */
    }
  }
  return process.cwd()
}

/** Execute a bounded `agy usage --json` probe with guaranteed child teardown. */
export async function probeAntigravityQuota(context: QuotaProbeContext): Promise<AcpQuotaSnapshot | undefined> {
  const support = supportsAntigravityUsageCli(context.version)
  if (support === false) {
    return {
      pools: [],
      updatedAt: Date.now(),
      source: 'probe',
      note: AGY_USAGE_UPGRADE_NOTE,
    }
  }

  const timeoutController = new AbortController()
  const timer = setTimeout(() => timeoutController.abort(new Error('agy usage timed out')), AGY_USAGE_TIMEOUT_MS)
  timer.unref?.()
  const signal = AbortSignal.any([context.signal, timeoutController.signal])

  try {
    const executable = context.resolvedPath
      ?? await context.spawner.resolveExecutable(context.command, context.env, signal)
    if (signal.aborted) return undefined
    const safeCwd = await resolveSafeProbeCwd(context.cwd)
    if (signal.aborted) return undefined
    const handle = context.spawner.spawn({
      argv: [executable, 'usage', '--json'],
      cwd: safeCwd,
      ...(Object.keys(context.env).length === 0 ? {} : { env: context.env }),
      graceMs: 1_500,
      stdio: {
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: { maxBytes: 8 * 1024 },
      },
      signal,
    })
    handle.stdin.on('error', () => {
      /* ignore EPIPE when the child exits before stdin closes */
    })
    handle.stdout.on('error', (error: Error) => {
      context.logger?.debug(`antigravity quota stdout error: ${error.message}`)
    })
    try {
      handle.stdin.end()
    } catch {
      /* stdin may already be closed */
    }
    const chunks: Buffer[] = []
    let totalBytes = 0
    const stdoutEnded = new Promise<void>((resolve) => {
      const finish = () => {
        handle.stdout.removeListener('end', finish)
        handle.stdout.removeListener('close', finish)
        handle.stdout.removeListener('error', finish)
        resolve()
      }
      if (handle.stdout.readableEnded || handle.stdout.destroyed) {
        resolve()
        return
      }
      handle.stdout.once('end', finish)
      handle.stdout.once('close', finish)
      handle.stdout.once('error', finish)
    })
    handle.stdout.on('data', (chunk: Buffer | string) => {
      if (totalBytes >= MAX_USAGE_STDOUT_BYTES) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
      const remaining = MAX_USAGE_STDOUT_BYTES - totalBytes
      chunks.push(buf.length <= remaining ? buf : buf.subarray(0, remaining))
      totalBytes += Math.min(buf.length, remaining)
    })
    const onAbort = () => { handle.terminate() }
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
    let exitCode: number | null = null
    try {
      const outcome = await handle.done
      exitCode = outcome.exitCode
      if (!signal.aborted) {
        let drainTimer: ReturnType<typeof setTimeout> | undefined
        await Promise.race([
          stdoutEnded,
          new Promise<void>((resolve) => {
            drainTimer = setTimeout(resolve, 500)
            drainTimer.unref?.()
          }),
        ]).finally(() => {
          if (drainTimer !== undefined) clearTimeout(drainTimer)
        })
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
      handle.terminate()
      const exitWait = new AbortController()
      const exitTimer = setTimeout(() => exitWait.abort(), 2_000)
      exitTimer.unref?.()
      await handle.waitForExit(exitWait.signal).catch(() => false).finally(() => clearTimeout(exitTimer))
    }

    const stdout = Buffer.concat(chunks).toString('utf8')
    if (exitCode === 0) {
      return parseAntigravityUsageJson(stdout)
    }
    const stderr = handle.readStderrTail()
    const combined = `${stdout}\n${stderr}`
    if (/unknown (?:sub)?command|unrecognized.*usage|flag provided but not defined/iu.test(combined)) {
      return {
        pools: [],
        updatedAt: Date.now(),
        source: 'probe',
        note: AGY_USAGE_UPGRADE_NOTE,
      }
    }
    return undefined
  } catch (error) {
    context.logger?.debug(`antigravity quota probe skipped: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  } finally {
    clearTimeout(timer)
  }
}
