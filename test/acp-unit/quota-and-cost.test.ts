import { describe, expect, it } from 'vitest'
import { AcpNormalizer, ToolCallTracker, mapJsonRpcError } from '../../src/acp/index'
import type { AcpQuotaSnapshot, AcpSessionCost } from '../../src/shared/quota-model'
import {
  classifyQuotaMeterStatus,
  describeQuotaWindow,
  effectiveMeterPercent,
  effectiveRemainingPercent,
  formatMeterLabel,
  formatQuotaAmount,
  formatQuotaMeterLine,
  formatRelativeReset,
  formatSessionCost,
  mergeQuotaSnapshots,
  minutesToIsoWindow,
  nextQuotaResetAtMs,
  normalizeQuotaPercent,
  normalizeResetTimestamp,
  summarizeQuotaAlert,
} from '../../src/shared/quota-model'
import { categorizeErrorCode, isRetryableProblemCode } from '../../src/shared/error-catalog'

describe('shared quota model and ACP protocol usage/quota extensions', () => {
  it('normalizes timestamps, window durations, meter lines, and session costs', () => {
    expect(normalizeResetTimestamp(1790640000)).toBe(new Date(1790640000 * 1000).toISOString())
    expect(normalizeResetTimestamp(1790640000000)).toBe(new Date(1790640000 * 1000).toISOString())
    expect(normalizeResetTimestamp(1790640000000000)).toBe(new Date(1790640000 * 1000).toISOString())
    expect(normalizeResetTimestamp(1790640000000000000)).toBe(new Date(1790640000 * 1000).toISOString())
    expect(normalizeResetTimestamp('1790640000')).toBe(new Date(1790640000 * 1000).toISOString())
    expect(normalizeResetTimestamp('2026-12-14T05:43:25Z')).toBe('2026-12-14T05:43:25.000Z')
    expect(normalizeResetTimestamp('not-a-date')).toBeUndefined()
    // Out-of-range numeric/string epochs must never throw RangeError.
    expect(normalizeResetTimestamp(1e30)).toBeUndefined()
    expect(normalizeResetTimestamp(Number.MAX_VALUE)).toBeUndefined()
    expect(normalizeResetTimestamp('999999999999999999999999999999')).toBeUndefined()

    expect(normalizeQuotaPercent((1 - 0.72) * 100, 100)).toBe(28)
    expect(normalizeQuotaPercent(99.6, 100)).toBe(99.6)
    expect(normalizeQuotaPercent(99.999, 100)).toBe(99.99)
    expect(normalizeQuotaPercent(100, 100)).toBe(100)
    expect(effectiveMeterPercent({ meterId: 'primary', usedPercent: normalizeQuotaPercent(99.6, 100) })).toBe(99)
    expect(classifyQuotaMeterStatus({ meterId: 'primary', usedPercent: normalizeQuotaPercent(99.6, 100) })).toBe('warning')

    expect(minutesToIsoWindow(300)).toBe('PT5H')
    expect(minutesToIsoWindow(10080)).toBe('P7D')
    expect(minutesToIsoWindow(45)).toBe('PT45M')

    expect(formatMeterLabel({ meterId: 'primary', window: 'PT5H' })).toBe('5h')
    expect(formatMeterLabel({ meterId: 'secondary', window: 'P7D' })).toBe('7d')
    expect(formatMeterLabel({ meterId: 'seven_day_opus' })).toBe('Opus 7d')
    expect(formatMeterLabel({ meterId: 'seven_day_opus', window: 'P7D' })).toBe('Opus 7d')
    expect(formatMeterLabel({ meterId: 'seven_day_sonnet', window: 'P7D' })).toBe('Sonnet 7d')
    expect(formatMeterLabel({ meterId: 'overage', window: 'P1M' })).toBe('Extra usage')
    expect(formatMeterLabel({ meterId: 'gemini-5h', window: '5 hours' })).toBe('5h')
    expect(describeQuotaWindow({ meterId: 'primary', window: 'PT5H' })).toEqual({ kind: 'hours', count: 5 })
    expect(describeQuotaWindow({ meterId: 'secondary', window: 'P7D' })).toEqual({ kind: 'weekly' })
    expect(describeQuotaWindow({ meterId: 'seven_day_opus', window: 'P7D' })).toEqual({ kind: 'model_weekly', model: 'Opus' })
    expect(describeQuotaWindow({ meterId: 'credits' })).toEqual({ kind: 'credits' })
    expect(formatQuotaAmount(184.5, 'USD')).toBe('$184.50')
    expect(effectiveRemainingPercent({ meterId: 'primary', usedPercent: 9 })).toBe(91)
    expect(effectiveRemainingPercent({ meterId: 'primary', usedPercent: 33 })).toBe(67)
    expect(classifyQuotaMeterStatus({ meterId: 'primary', usedPercent: 33 })).toBe('ok')
    expect(classifyQuotaMeterStatus({ meterId: 'primary', usedPercent: 82 })).toBe('warning')
    expect(classifyQuotaMeterStatus({ meterId: 'primary', usedPercent: 100 })).toBe('exhausted')

    const nowMs = Date.parse('2026-12-14T00:00:00Z')
    expect(formatRelativeReset('2026-12-14T02:15:00Z', nowMs)).toBe('2h 15m')
    expect(formatRelativeReset('2026-12-16T04:00:00Z', nowMs)).toBe('2d 4h')
    expect(formatRelativeReset('2026-12-13T23:00:00Z', nowMs)).toBeUndefined()

    expect(formatSessionCost({ amount: 0.142, currency: 'USD' })).toBe('$0.14')
    expect(formatSessionCost({ amount: 0.0042, currency: 'usd' })).toBe('$0.0042')
    expect(formatSessionCost({ amount: 1.5, currency: 'EUR' })).toBe('1.50 EUR')

    const line = formatQuotaMeterLine(
      { poolId: 'gemini', label: 'Gemini', meters: [] },
      { meterId: 'gemini-5h', usedPercent: 42, window: 'PT5H', resetsAt: '2026-12-14T02:15:00Z' },
      { multiPool: true, nowMs },
    )
    expect(line).toBe('Gemini · 5h: 42% used · resets in 2h 15m')

    expect(nextQuotaResetAtMs({
      updatedAt: nowMs,
      pools: [{
        poolId: 'p',
        meters: [
          { meterId: 'expired', resetsAt: '2026-12-13T23:00:00Z' },
          { meterId: 'later', resetsAt: '2026-12-15T00:00:00Z' },
          { meterId: 'sooner', resetsAt: '2026-12-14T01:30:00Z' },
        ],
      }],
    }, nowMs)).toBe(Date.parse('2026-12-14T01:30:00Z'))

    // Remaining + limit clearly indicates remaining allowance and resets cleanly when expired.
    expect(formatQuotaMeterLine(
      { poolId: 'billing', meters: [] },
      { meterId: 'monthly', remaining: 20, limit: 100, unit: 'USD', resetsAt: '2026-12-15T00:00:00Z' },
      { nowMs },
    )).toBe('30d: $20.00 / $100.00 left · resets in 1d')
    expect(formatQuotaMeterLine(
      { poolId: 'billing', meters: [] },
      { meterId: 'monthly', used: 100, limit: 100, unit: 'USD', resetsAt: '2026-12-13T23:00:00Z' },
      { nowMs },
    )).toBe('30d: $0.00 / $100.00')
    expect(formatQuotaMeterLine(
      { poolId: 'billing', meters: [] },
      { meterId: 'monthly', remaining: 0, limit: 100, unit: 'USD', resetsAt: '2026-12-13T23:00:00Z' },
      { nowMs },
    )).toBe('30d: $100.00 / $100.00 left')
  })

  it('evaluates quota alert levels and suppresses warnings for already-expired reset windows', () => {
    const nowMs = Date.parse('2026-12-14T10:00:00Z')
    const healthy: AcpQuotaSnapshot = {
      pools: [{
        poolId: 'codex',
        label: 'Codex',
        meters: [
          { meterId: 'primary', usedPercent: 42, window: 'PT5H', resetsAt: '2026-12-14T12:00:00Z' },
          { meterId: 'secondary', usedPercent: 18, window: 'P7D', resetsAt: '2026-12-20T00:00:00Z' },
        ],
      }],
      updatedAt: nowMs,
    }
    expect(summarizeQuotaAlert(healthy, nowMs)).toMatchObject({
      level: 'ok',
      pillWarning: false,
      highestPercent: 42,
    })

    // 82% triggers header pill warning badge (>= 80%), while dock remains quiet (< 85%).
    const pillOnly: AcpQuotaSnapshot = {
      pools: [{
        poolId: 'codex',
        meters: [{ meterId: 'primary', usedPercent: 82, window: 'PT5H', resetsAt: '2026-12-14T12:00:00Z' }],
      }],
      updatedAt: nowMs,
    }
    expect(summarizeQuotaAlert(pillOnly, nowMs)).toMatchObject({
      level: 'ok',
      pillWarning: true,
      highestPercent: 82,
    })

    // 88% triggers dock warning (>= 85%).
    const warningSnap: AcpQuotaSnapshot = {
      pools: [{
        poolId: 'codex',
        meters: [{ meterId: 'primary', usedPercent: 88, window: 'PT5H', resetsAt: '2026-12-14T11:30:00Z' }],
      }],
      updatedAt: nowMs,
    }
    expect(summarizeQuotaAlert(warningSnap, nowMs)).toMatchObject({
      level: 'warning',
      pillWarning: true,
      headline: { meterLabel: '5h', usedPercent: 88, resetsIn: '1h 30m' },
    })

    // 99.6% (or 996/1000) stays at 99% warning rather than rounding up to 100% exhausted prematurely.
    const almostExhausted: AcpQuotaSnapshot = {
      pools: [{
        poolId: 'codex',
        meters: [
          { meterId: 'primary', usedPercent: 99.6, window: 'PT5H', resetsAt: '2026-12-14T12:00:00Z' },
          { meterId: 'secondary', used: 996, limit: 1000, window: 'P7D', resetsAt: '2026-12-20T00:00:00Z' },
        ],
      }],
      updatedAt: nowMs,
    }
    expect(effectiveMeterPercent(almostExhausted.pools[0]!.meters[0]!, nowMs)).toBe(99)
    expect(effectiveMeterPercent(almostExhausted.pools[0]!.meters[1]!, nowMs)).toBe(99)
    expect(summarizeQuotaAlert(almostExhausted, nowMs)).toMatchObject({
      level: 'warning',
      pillWarning: true,
      highestPercent: 99,
    })

    // Stale 100% meter whose reset time is already in the past does not raise a false exhausted alert.
    const expiredExhausted: AcpQuotaSnapshot = {
      pools: [{
        poolId: 'codex',
        meters: [{ meterId: 'primary', usedPercent: 100, window: 'PT5H', resetsAt: '2026-12-14T08:00:00Z' }],
      }],
      updatedAt: nowMs - 7_200_000,
    }
    expect(effectiveMeterPercent(expiredExhausted.pools[0]!.meters[0]!, nowMs)).toBe(0)
    expect(summarizeQuotaAlert(expiredExhausted, nowMs)).toMatchObject({
      level: 'ok',
      pillWarning: false,
    })
  })

  it('merges incremental _meta meter updates while letting full protocol/probe snapshots replace', () => {
    const first: AcpQuotaSnapshot = {
      pools: [{ poolId: 'claude', label: 'Claude', meters: [{ meterId: 'five_hour', usedPercent: 75, window: 'PT5H' }] }],
      updatedAt: 100,
      source: 'meta',
    }
    const second: AcpQuotaSnapshot = {
      pools: [{ poolId: 'claude', label: 'Claude', meters: [{ meterId: 'seven_day', usedPercent: 30, window: 'P7D' }] }],
      updatedAt: 200,
      source: 'meta',
    }
    const merged = mergeQuotaSnapshots(first, second)
    expect(merged.pools[0]?.meters.map(m => m.meterId)).toEqual(['five_hour', 'seven_day'])

    const fullProtocol: AcpQuotaSnapshot = {
      pools: [{ poolId: 'claude', label: 'Claude', meters: [{ meterId: 'five_hour', usedPercent: 10, window: 'PT5H' }] }],
      updatedAt: 300,
      source: 'protocol',
    }
    expect(mergeQuotaSnapshots(merged, fullProtocol)).toEqual(fullProtocol)

    // Incremental _meta updates never clobber or downgrade an authoritative protocol snapshot.
    const staleMeta: AcpQuotaSnapshot = {
      pools: [{ poolId: 'claude', label: 'Claude', meters: [{ meterId: 'five_hour', usedPercent: 90, window: 'PT5H' }] }],
      updatedAt: 400,
      source: 'meta',
    }
    expect(mergeQuotaSnapshots(fullProtocol, staleMeta)).toBe(fullProtocol)

    // Incremental _meta updates merge into an existing probe snapshot without discarding sibling meters.
    const fullProbe: AcpQuotaSnapshot = {
      pools: [{
        poolId: 'codex',
        label: 'Codex (Pro)',
        meters: [
          { meterId: 'primary', usedPercent: 40, window: 'PT5H' },
          { meterId: 'secondary', usedPercent: 12, window: 'P7D' },
          { meterId: 'credits', label: 'Credits', remaining: 25, unit: 'credits' },
        ],
      }],
      updatedAt: 350,
      source: 'probe',
    }
    const partialMeta: AcpQuotaSnapshot = {
      pools: [{
        poolId: 'codex',
        label: 'Codex (Pro)',
        meters: [{ meterId: 'primary', usedPercent: 55, window: 'PT5H' }],
      }],
      updatedAt: 450,
      source: 'meta',
    }
    const probeMerged = mergeQuotaSnapshots(fullProbe, partialMeta)
    expect(probeMerged.source).toBe('probe')
    expect(probeMerged.updatedAt).toBe(450)
    expect(probeMerged.pools[0]?.meters).toEqual([
      { meterId: 'primary', usedPercent: 55, window: 'PT5H' },
      { meterId: 'secondary', usedPercent: 12, window: 'P7D' },
      { meterId: 'credits', label: 'Credits', remaining: 25, unit: 'credits' },
    ])

    // Fallback probe snapshots never clobber an authoritative protocol snapshot,
    // never regress updatedAt backwards over fresher _meta telemetry, and never
    // wipe out populated _meta pools with an empty-pool upgrade note.
    expect(mergeQuotaSnapshots(fullProtocol, { ...fullProbe, updatedAt: 999 })).toBe(fullProtocol)
    const olderDiskProbe: AcpQuotaSnapshot = {
      pools: [{ poolId: 'codex', meters: [{ meterId: 'primary', usedPercent: 5, window: 'PT5H' }] }],
      updatedAt: 200,
      source: 'probe',
    }
    expect(mergeQuotaSnapshots(partialMeta, olderDiskProbe)).toBe(partialMeta)
    expect(mergeQuotaSnapshots(probeMerged, olderDiskProbe)).toBe(probeMerged)
    const emptyNoteProbe: AcpQuotaSnapshot = {
      pools: [],
      updatedAt: 900,
      source: 'probe',
      note: 'Upgrade CLI to view quota pools.',
    }
    expect(mergeQuotaSnapshots(partialMeta, emptyNoteProbe)).toBe(partialMeta)
  })

  it('extracts context usage, cumulative session cost, and _meta from ACP usage_update', () => {
    const contexts: Array<{ used: number; size: number }> = []
    const costs: AcpSessionCost[] = []
    const metas: Array<Readonly<Record<string, unknown>>> = []

    const normalizer = new AcpNormalizer({
      emit: () => {},
      tracker: new ToolCallTracker({ promptSeq: 0, emit: () => {} }),
      onContextUsage: (_sid, usage) => contexts.push(usage),
      onSessionCost: (_sid, cost) => costs.push(cost),
      onUsageMeta: (_sid, meta) => metas.push(meta),
    })

    normalizer.handleUpdate({
      sessionId: 'sess_1',
      update: {
        sessionUpdate: 'usage_update',
        used: 14_200,
        size: 200_000,
        cost: { amount: 0.245, currency: 'USD' },
        _meta: { '_claude/rateLimit': { rateLimitType: 'five_hour', utilization: 0.84, status: 'allowed_warning' } },
      },
    })

    expect(contexts).toEqual([{ used: 14_200, size: 200_000 }])
    expect(costs).toEqual([{ amount: 0.245, currency: 'USD' }])
    expect(metas).toHaveLength(1)
    expect(metas[0]?.['_claude/rateLimit']).toBeDefined()

    // During session/load replay suppression, context & cumulative cost still restore,
    // but historical _meta rate-limit frames are ignored so live account quota is not polluted.
    normalizer.setReplaySuppression(true)
    normalizer.handleUpdate({
      sessionId: 'sess_1',
      update: {
        sessionUpdate: 'usage_update',
        used: 8_000,
        size: 200_000,
        cost: { amount: 0.11, currency: 'USD' },
        _meta: { '_claude/rateLimit': { rateLimitType: 'five_hour', utilization: 0.99, status: 'rejected' } },
      },
    })
    expect(contexts).toHaveLength(2)
    expect(costs).toHaveLength(2)
    expect(metas).toHaveLength(1)
  })

  it('maps JSON-RPC -32003 quota exceeded errors to ACP_QUOTA_EXCEEDED', () => {
    const err = mapJsonRpcError(
      {
        code: -32003,
        message: '5-hour allowance exhausted',
        data: { poolId: 'codex', meterId: 'primary', resetsAt: '2026-12-14T18:00:00Z' },
      },
      { phase: 'prompt', label: 'Codex CLI' },
    )
    expect(err.code).toBe('ACP_QUOTA_EXCEEDED')
    expect(err.recoverable).toBe(true)
    expect(err.message).toContain('codex/primary')
    expect(err.message).toContain('2026-12-14T18:00:00Z')
    expect(err.hint).toContain('/acp-model')
    expect(categorizeErrorCode(err.code)).toBe('quota_exceeded')
    expect(isRetryableProblemCode(err.code)).toBe(true)

    const numericResetErr = mapJsonRpcError(
      {
        code: -32003,
        message: 'allowance exhausted',
        data: { poolId: 'codex', meterId: 'primary', resets_at: 1790640000 },
      },
      { phase: 'prompt', label: 'Codex CLI' },
    )
    expect(numericResetErr.hint).toContain(new Date(1790640000 * 1000).toISOString())
  })
})
