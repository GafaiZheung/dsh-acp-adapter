import { describe, expect, it } from 'vitest'
import { AcpNormalizer, ToolCallTracker, mapJsonRpcError } from '../../src/acp/index'
import type { AcpQuotaSnapshot, AcpSessionCost } from '../../src/shared/quota-model'
import {
  effectiveMeterPercent,
  formatMeterLabel,
  formatQuotaMeterLine,
  formatRelativeReset,
  formatSessionCost,
  mergeQuotaSnapshots,
  minutesToIsoWindow,
  normalizeResetTimestamp,
  summarizeQuotaAlert,
} from '../../src/shared/quota-model'
import { categorizeErrorCode, isRetryableProblemCode } from '../../src/shared/error-catalog'

describe('shared quota model and ACP protocol usage/quota extensions', () => {
  it('normalizes timestamps, window durations, meter lines, and session costs', () => {
    expect(normalizeResetTimestamp(1790640000)).toBe(new Date(1790640000 * 1000).toISOString())
    expect(normalizeResetTimestamp('1790640000')).toBe(new Date(1790640000 * 1000).toISOString())
    expect(normalizeResetTimestamp('2026-12-14T05:43:25Z')).toBe('2026-12-14T05:43:25.000Z')
    expect(normalizeResetTimestamp('not-a-date')).toBeUndefined()

    expect(minutesToIsoWindow(300)).toBe('PT5H')
    expect(minutesToIsoWindow(10080)).toBe('P7D')
    expect(minutesToIsoWindow(45)).toBe('PT45M')

    expect(formatMeterLabel({ meterId: 'primary', window: 'PT5H' })).toBe('5h')
    expect(formatMeterLabel({ meterId: 'secondary', window: 'P7D' })).toBe('7d')
    expect(formatMeterLabel({ meterId: 'seven_day_opus' })).toBe('Opus 7d')
    expect(formatMeterLabel({ meterId: 'gemini-5h', window: '5 hours' })).toBe('5h')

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
    expect(line).toBe('Gemini · 5h: 42% · resets in 2h 15m')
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
  })
})
