import { describe, expect, it, vi } from 'vitest'
import { decideForApproval, PermissionGate } from '../../src/acp/permission-gate'
import type { AcpPermissionOption } from '../../src/acp/types'

const OPTIONS: readonly AcpPermissionOption[] = [
  { optionId: 'allow_once_1', kind: 'allow_once' },
  { optionId: 'allow_always_1', kind: 'allow_always' },
  { optionId: 'reject_once_1', kind: 'reject_once' },
]

describe('decideForApproval (fail-closed matrix)', () => {
  it('maps allowed-once to the allow_once option only', () => {
    expect(decideForApproval('allowed-once', OPTIONS)).toEqual({ kind: 'selected', optionId: 'allow_once_1' })
  })

  it('downgrades allowed-once to reject when no allow_once exists (never allow_always)', () => {
    const warn = vi.fn()
    const decision = decideForApproval('allowed-once', [{ optionId: 'always', kind: 'allow_always' }, { optionId: 'no', kind: 'reject_once' }], warn)
    expect(decision).toEqual({ kind: 'selected', optionId: 'no' })
    expect(warn).toHaveBeenCalled()
  })

  it('cancels allowed-once when only allow_always exists', () => {
    expect(decideForApproval('allowed-once', [{ optionId: 'always', kind: 'allow_always' }])).toEqual({ kind: 'cancelled' })
  })

  it('maps rejected to reject_once then reject_always', () => {
    expect(decideForApproval('rejected', OPTIONS)).toEqual({ kind: 'selected', optionId: 'reject_once_1' })
    expect(decideForApproval('rejected', [{ optionId: 'ra', kind: 'reject_always' }])).toEqual({ kind: 'selected', optionId: 'ra' })
  })

  it('cancels rejected when no reject option exists', () => {
    expect(decideForApproval('rejected', [{ optionId: 'a', kind: 'allow_once' }])).toEqual({ kind: 'cancelled' })
  })

  it('always cancels cancelled/unavailable', () => {
    expect(decideForApproval('cancelled', OPTIONS)).toEqual({ kind: 'cancelled' })
    expect(decideForApproval('unavailable', OPTIONS)).toEqual({ kind: 'cancelled' })
  })
})

describe('PermissionGate', () => {
  it('resolves a registered request once', () => {
    const gate = new PermissionGate()
    const resolve = vi.fn()
    gate.register('r1', 's1', OPTIONS, resolve)
    expect(gate.size).toBe(1)
    expect(gate.respond('r1', { kind: 'selected', optionId: 'allow_once_1' })).toBe(true)
    expect(resolve).toHaveBeenCalledWith({ kind: 'selected', optionId: 'allow_once_1' })
    expect(gate.respond('r1', { kind: 'cancelled' })).toBe(false)
  })

  it('flushes every pending request as cancelled', () => {
    const gate = new PermissionGate()
    const resolves = [vi.fn(), vi.fn(), vi.fn()]
    gate.register('r1', 's1', OPTIONS, resolves[0]!)
    gate.register('r2', 's1', OPTIONS, resolves[1]!)
    gate.register('r3', 's2', OPTIONS, resolves[2]!)
    expect(gate.cancelAll('s1')).toBe(2)
    expect(resolves[0]).toHaveBeenCalledWith({ kind: 'cancelled' })
    expect(resolves[1]).toHaveBeenCalledWith({ kind: 'cancelled' })
    expect(resolves[2]).not.toHaveBeenCalled()
    expect(gate.cancelAll()).toBe(1)
    expect(gate.size).toBe(0)
  })

  it('maps DSH outcomes for a registered request', () => {
    const gate = new PermissionGate()
    const resolve = vi.fn()
    gate.register('r1', 's1', OPTIONS, resolve)
    gate.respondFromApproval('r1', 'allowed-once')
    expect(resolve).toHaveBeenCalledWith({ kind: 'selected', optionId: 'allow_once_1' })
  })

  it('ignores responses for unknown request ids', () => {
    const gate = new PermissionGate()
    expect(gate.respondFromApproval('nope', 'allowed-once')).toBe(false)
    expect(() => gate.respond('nope', { kind: 'cancelled' })).not.toThrow()
  })
})
