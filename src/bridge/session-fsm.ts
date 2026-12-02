/**
 * Explicit Connection & Turn Finite State Machine for one ACP-bound DSH session.
 *
 * Replaces ad-hoc boolean flags with monotonic generations (`connectionGen`,
 * `turnGen`) so delayed idle/cancel recycle timers, late tool updates, and
 * concurrent restarts can never act on a newer generation.
 */

export type ConnectionPhase =
  | 'detached'
  | 'connecting'
  | 'handshaked'
  | 'session_ready'
  | 'closing'

export type TurnPhase =
  | 'idle'
  | 'starting'
  | 'streaming'
  | 'waiting_tools'
  | 'cancelling'

export type SessionNoticeReason =
  | 'idle_recycle'
  | 'cancel_recycle'
  | 'resume_fallback'
  | 'context_reset'
  | 'permission_downgraded'
  | 'process_exited'
  | 'manual_restart'

export interface SessionNotice {
  readonly reason: SessionNoticeReason
  readonly message: string
  readonly at: number
}

export interface SessionFsmSnapshot {
  readonly connectionPhase: ConnectionPhase
  readonly turnPhase: TurnPhase
  readonly connectionGen: number
  readonly turnGen: number
  readonly activeTools: number
  readonly notice?: SessionNotice
}

/** Tracks connection lifecycle, active turn lifecycle, in-flight tools, and notices. */
export class SessionFsm {
  private connPhase: ConnectionPhase = 'detached'
  private turn: TurnPhase = 'idle'
  private connGen = 0
  private turnCounter = 0
  private readonly activeToolCalls = new Set<string>()
  private currentNotice: SessionNotice | undefined

  get connectionPhase(): ConnectionPhase {
    return this.connPhase
  }

  get turnPhase(): TurnPhase {
    return this.turn
  }

  get connectionGen(): number {
    return this.connGen
  }

  get turnGen(): number {
    return this.turnCounter
  }

  get activeToolCount(): number {
    return this.activeToolCalls.size
  }

  get notice(): SessionNotice | undefined {
    return this.currentNotice
  }

  transitionConnection(next: ConnectionPhase): number {
    const prev = this.connPhase
    if (next === 'connecting' || (next === 'detached' && prev !== 'detached')) {
      this.connGen += 1
    }
    this.connPhase = next
    if (next === 'detached') {
      this.endTurn()
    }
    return this.connGen
  }

  beginTurn(): number {
    this.turnCounter += 1
    this.turn = 'starting'
    this.activeToolCalls.clear()
    return this.turnCounter
  }

  markStreaming(): void {
    if (this.turn === 'starting') {
      this.turn = 'streaming'
    }
  }

  trackToolStart(callId: string): void {
    this.activeToolCalls.add(callId)
    if (this.turn === 'starting' || this.turn === 'streaming') {
      this.turn = 'waiting_tools'
    }
  }

  trackToolEnd(callId: string): void {
    this.activeToolCalls.delete(callId)
    if (this.activeToolCalls.size === 0 && this.turn === 'waiting_tools') {
      this.turn = 'streaming'
    }
  }

  markCancelling(): void {
    if (this.turn !== 'idle') {
      this.turn = 'cancelling'
    }
  }

  endTurn(): void {
    this.activeToolCalls.clear()
    this.turn = 'idle'
  }

  setNotice(reason: SessionNoticeReason, message: string, at = Date.now()): SessionNotice {
    this.currentNotice = { reason, message, at }
    return this.currentNotice
  }

  dismissNotice(): void {
    this.currentNotice = undefined
  }

  /** Clear the active notice only when its reason is in `reasons`. Returns true if cleared. */
  clearNoticeIf(reasons: readonly SessionNoticeReason[]): boolean {
    if (this.currentNotice === undefined) return false
    if (!reasons.includes(this.currentNotice.reason)) return false
    this.currentNotice = undefined
    return true
  }

  snapshot(): SessionFsmSnapshot {
    return {
      connectionPhase: this.connPhase,
      turnPhase: this.turn,
      connectionGen: this.connGen,
      turnGen: this.turnCounter,
      activeTools: this.activeToolCalls.size,
      ...(this.currentNotice === undefined ? {} : { notice: this.currentNotice }),
    }
  }
}
