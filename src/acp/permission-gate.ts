/**
 * ACP permission bridge with a strictly fail-closed decision matrix.
 *
 * ACP v1 defines exactly two response outcomes:
 * `{ outcome: 'selected', optionId }` and `{ outcome: 'cancelled' }`.
 * DSH approvals expose `allowed-once | rejected | cancelled | unavailable`.
 *
 * The security-critical rule: an `allowed-once` grant may ONLY be satisfied by an
 * option whose `kind` is literally `allow_once`. When a backend offers only
 * `allow_always`, a DSH allow is downgraded to the best available reject option
 * (or `cancelled`). A one-shot user grant is never silently promoted into a
 * permanent allow, and a missing approval channel never auto-approves.
 *
 * Pending requests belong to one session. Cancelling a prompt, closing the
 * connection, or a process exit MUST flush every pending request as `cancelled`
 * (ACP v1 MUST); this gate owns that fan-out.
 */
import type { AcpLogger, AcpPermissionDecision, AcpPermissionOption, DshApprovalOutcome } from './types'

interface PendingPermission {
  readonly requestId: string
  readonly sessionId: string
  readonly options: readonly AcpPermissionOption[]
  readonly resolve: (decision: AcpPermissionDecision) => void
}

/** Choose the ACP response for one DSH approval outcome. */
export function decideForApproval(
  outcome: DshApprovalOutcome,
  options: readonly AcpPermissionOption[],
  warn?: (message: string) => void,
): AcpPermissionDecision {
  if (outcome === 'allowed-once') {
    const allowOnce = options.find(option => option.kind === 'allow_once')
    if (allowOnce !== undefined) return { kind: 'selected', optionId: allowOnce.optionId }
    warn?.('ACP offered no allow_once option; a one-shot approval was downgraded to reject (fail-closed)')
    const fallback = rejectOption(options)
    return fallback === undefined ? { kind: 'cancelled' } : { kind: 'selected', optionId: fallback.optionId }
  }
  if (outcome === 'rejected') {
    const fallback = rejectOption(options)
    return fallback === undefined ? { kind: 'cancelled' } : { kind: 'selected', optionId: fallback.optionId }
  }
  return { kind: 'cancelled' }
}

function rejectOption(options: readonly AcpPermissionOption[]): AcpPermissionOption | undefined {
  return options.find(option => option.kind === 'reject_once')
    ?? options.find(option => option.kind === 'reject_always')
}

/** Pending `session/request_permission` responses for one client connection. */
export class PermissionGate {
  private readonly pending = new Map<string, PendingPermission>()
  private readonly logger: AcpLogger | undefined

  constructor(logger?: AcpLogger) {
    this.logger = logger
  }

  get size(): number {
    return this.pending.size
  }

  has(requestId: string): boolean {
    return this.pending.has(requestId)
  }

  /** Register one pending reverse request; its promise settles on respond/cancel. */
  register(
    requestId: string,
    sessionId: string,
    options: readonly AcpPermissionOption[],
    resolve: (decision: AcpPermissionDecision) => void,
  ): void {
    if (this.pending.has(requestId)) {
      this.logger?.warn(`ACP duplicate permission request id ${requestId}; replacing the previous pending entry`)
      this.respond(requestId, { kind: 'cancelled' })
    }
    this.pending.set(requestId, { requestId, sessionId, options, resolve })
  }

  /** Resolve one pending request. Unknown or duplicate ids are logged and ignored. */
  respond(requestId: string, decision: AcpPermissionDecision): boolean {
    const entry = this.pending.get(requestId)
    if (entry === undefined) {
      this.logger?.debug(`ACP permission response for unknown request ${requestId} ignored`)
      return false
    }
    this.pending.delete(requestId)
    entry.resolve(decision)
    return true
  }

  /** Resolve one pending request from a DSH approval outcome. */
  respondFromApproval(requestId: string, outcome: DshApprovalOutcome): boolean {
    const entry = this.pending.get(requestId)
    if (entry === undefined) {
      this.logger?.debug(`ACP permission response for unknown request ${requestId} ignored`)
      return false
    }
    const decision = decideForApproval(outcome, entry.options, message => this.logger?.warn(message))
    return this.respond(requestId, decision)
  }

  /** Flush every pending request (optionally one session) as `cancelled`. */
  cancelAll(sessionId?: string): number {
    let count = 0
    for (const [requestId, entry] of [...this.pending.entries()]) {
      if (sessionId !== undefined && entry.sessionId !== sessionId) continue
      this.pending.delete(requestId)
      entry.resolve({ kind: 'cancelled' })
      count += 1
    }
    if (count > 0) this.logger?.debug(`ACP: cancelled ${String(count)} pending permission request(s)`)
    return count
  }

  /** Replace a pending request's options resolution with `cancelled` and return the decision set. */
  snapshot(): readonly PendingPermission[] {
    return [...this.pending.values()]
  }
}
