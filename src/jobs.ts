/**
 * DSH `ctx.jobs` bridge for ACP v2 and dialect-observed ACP v1 background work.
 *
 * Uses structural interfaces matching `@deepseek-ai/dsh-jobs` so this plugin
 * stays decoupled from optional Host packages while integrating directly with
 * DSH's global `JobListAction` header UI, `job.list` / `job.follow` / `job.kill`
 * RPCs, and workspace archive admission.
 *
 * Critical guarantees:
 * - **Agent-scoped controller admission**: callers attach a controller through
 *   `agent.ctx.get('jobs', false)?.attachController('acp-bridge')` so global
 *   presets (such as `minimal`) are never polluted and `dsh-tool-jobs` is never
 *   required.
 * - **Bounded & honest cancellation**: when cancellation is accepted,
 *   `hooks.cancel()` is synchronous, idempotent, and starts a finite fallback
 *   timer so owner disposal or session archive can never hang waiting for an
 *   unresponsive external CLI; when an ACP v1 task cannot be stopped
 *   individually mid-turn, synchronous refusal propagates so `@deepseek-ai/dsh-jobs`
 *   keeps the row `running` instead of faking a `killed` outcome.
 * - **Graceful degradation**: if `ctx.jobs` is unavailable or rejects with
 *   `JOB_LIMIT_REACHED`, active background tasks remain tracked locally (to
 *   pause idle process reclamation) without failing the active turn.
 */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { AcpBackgroundEvent, AcpBackgroundItemKind, AcpLogger } from './acp/types'

export type JobChannelFace = 'stdout' | 'stderr' | 'log'

export interface JobHandleFace {
  readonly id: string
  append(text: string, options?: { channel?: JobChannelFace; gapBefore?: true }): void
  updateProgress(line: string): void
}

export interface JobOutcomeFace {
  status: 'completed' | 'killed' | 'failed'
  detail?: string
  result?: string
}

export interface JobHooksFace {
  cancel(reason?: string): void
  done: Promise<JobOutcomeFace>
}

export interface JobSpecFace {
  kind: string
  label: string
  owner?: SessionId
  outputLimitBytes?: number
  run(job: JobHandleFace): JobHooksFace
}

export interface JobsRegistryFace {
  start(spec: JobSpecFace): string
  attachController(name: string): () => void
}

export interface AcpBackgroundJobBridgeOptions {
  readonly sessionId: SessionId
  readonly backendLabel: string
  readonly jobs: JobsRegistryFace | undefined
  readonly logger: AcpLogger
  /** Fallback settlement bound after `hooks.cancel()` if the CLI does not confirm exit. */
  readonly cancelGraceMs?: number
  /** Invoked whenever the count of live background tasks changes (e.g. to pause/resume idle recycle). */
  readonly onActiveCountChange?: (activeCount: number) => void
}

interface LiveJobRecord {
  readonly key: string
  readonly kind: AcpBackgroundItemKind
  readonly id: string
  label: string
  cancellable: boolean
  onCancel: (() => Promise<void> | void) | undefined
  handle: JobHandleFace | undefined
  resolveDone: ((outcome: JobOutcomeFace) => void) | undefined
  cancelRequested: boolean
  cancelReason: string | undefined
  cancelTimer: ReturnType<typeof setTimeout> | undefined
  settled: boolean
}

const DEFAULT_CANCEL_GRACE_MS = 3_000
const MAX_LABEL_CHARS = 140

/** Mirrors one ACP session's background tasks into DSH `ctx.jobs`. */
export class AcpBackgroundJobBridge {
  private readonly sessionId: SessionId
  private readonly backendLabel: string
  private readonly jobs: JobsRegistryFace | undefined
  private readonly logger: AcpLogger
  private readonly cancelGraceMs: number
  private readonly onActiveCountChange: ((activeCount: number) => void) | undefined
  private readonly live = new Map<string, LiveJobRecord>()

  constructor(options: AcpBackgroundJobBridgeOptions) {
    this.sessionId = options.sessionId
    this.backendLabel = options.backendLabel
    this.jobs = options.jobs
    this.logger = options.logger
    this.cancelGraceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS
    this.onActiveCountChange = options.onActiveCountChange
  }

  get activeCount(): number {
    return this.live.size
  }

  get hasActiveJobs(): boolean {
    return this.live.size > 0
  }

  /** Apply one ACP v2 background lifecycle/output event. */
  syncEvent(
    event: AcpBackgroundEvent,
    onCancel?: (target: { readonly kind: AcpBackgroundItemKind; readonly id: string }) => Promise<void> | void,
  ): void {
    switch (event.type) {
      case 'started': {
        const existing = this.live.get(event.key)
        if (existing !== undefined) {
          existing.label = formatJobLabel(this.backendLabel, event.label)
          existing.cancellable = event.cancellable
          existing.onCancel = onCancel === undefined ? undefined : () => onCancel({ kind: event.kind, id: event.id })
          if (event.initialOutput !== undefined && event.initialOutput !== '') {
            existing.handle?.append(event.initialOutput, { channel: event.kind === 'terminal' ? 'stdout' : 'log' })
          }
          return
        }
        const record: LiveJobRecord = {
          key: event.key,
          kind: event.kind,
          id: event.id,
          label: formatJobLabel(this.backendLabel, event.label),
          cancellable: event.cancellable,
          onCancel: onCancel === undefined ? undefined : () => onCancel({ kind: event.kind, id: event.id }),
          handle: undefined,
          resolveDone: undefined,
          cancelRequested: false,
          cancelReason: undefined,
          cancelTimer: undefined,
          settled: false,
        }
        this.live.set(event.key, record)
        this.registerInDsh(record, event.initialOutput)
        this.notifyActiveCount()
        return
      }
      case 'updated': {
        const record = this.live.get(event.key)
        if (record === undefined || record.settled) return
        if (event.label !== undefined) record.label = formatJobLabel(this.backendLabel, event.label)
        if (event.cancellable !== undefined) record.cancellable = event.cancellable
        if (event.progress !== undefined) {
          try {
            record.handle?.updateProgress(event.progress)
          } catch {
            /* handle already settled */
          }
        }
        return
      }
      case 'output': {
        const record = this.live.get(event.key)
        if (record === undefined || record.settled || event.text === '') return
        try {
          record.handle?.append(event.text, {
            ...(event.channel === undefined ? {} : { channel: event.channel }),
            ...(event.gapBefore === true ? { gapBefore: true } : {}),
          })
        } catch {
          /* handle already settled */
        }
        return
      }
      case 'settled': {
        const record = this.live.get(event.key)
        if (record === undefined || record.settled) return
        const status = record.cancelRequested && event.status === 'completed' ? 'killed' : event.status
        const detail = event.detail ?? (status === 'killed' ? record.cancelReason : undefined)
        this.settleRecord(record, status, detail)
        return
      }
    }
  }

  /** Settle every live job (CLI closed, restarted, archived, or crashed). */
  settleAll(status: 'killed' | 'failed', detail: string): void {
    if (this.live.size === 0) return
    for (const record of [...this.live.values()]) {
      this.settleRecord(record, status, detail)
    }
  }

  private registerInDsh(record: LiveJobRecord, initialOutput: string | undefined): void {
    if (this.jobs === undefined) return
    try {
      this.jobs.start({
        kind: jobKindFor(record.kind),
        label: record.label,
        owner: this.sessionId,
        run: (handle) => {
          record.handle = handle
          if (initialOutput !== undefined && initialOutput !== '') {
            handle.append(initialOutput, { channel: record.kind === 'terminal' ? 'stdout' : 'log' })
          }
          const done = new Promise<JobOutcomeFace>((resolve) => {
            record.resolveDone = resolve
          })
          return {
            cancel: (reason?: string) => this.requestCancel(record, reason),
            done,
          }
        },
      })
    } catch (error) {
      // Degrade gracefully when the registry refuses admission (e.g. JOB_LIMIT_REACHED
      // or owner disposal race): keep tracking locally so idle recycle stays paused.
      this.logger.warn(`ACP: could not register background job "${record.label}" in DSH jobs: ${errorMessage(error)}`)
    }
  }

  private requestCancel(record: LiveJobRecord, reason?: string): void {
    if (record.settled || record.cancelRequested) return
    if (!record.cancellable || record.onCancel === undefined) {
      if (record.onCancel !== undefined && !isHostTeardownCancelReason(reason)) {
        // Allow a synchronous refusal (e.g. ACP v1 cannot kill a single
        // background task mid-turn) to propagate without mutating job state.
        record.onCancel()
      }
      record.cancelRequested = true
      record.cancelReason = reason
      this.settleRecord(record, 'killed', reason ?? 'stopped')
      return
    }
    const cancelTask = record.onCancel
    let pending: Promise<void> | void
    try {
      pending = cancelTask()
    } catch (error) {
      if (isHostTeardownCancelReason(reason)) {
        this.logger.debug?.(`ACP: settling background job ${record.key} during host teardown (${String(reason)}): ${errorMessage(error)}`)
        record.cancelRequested = true
        record.cancelReason = reason
        this.settleRecord(record, 'killed', reason)
        return
      }
      // Synchronous cancel refusal propagates per `@deepseek-ai/dsh-jobs` so
      // the row remains `running` instead of faking a killed outcome.
      throw error
    }
    record.cancelRequested = true
    record.cancelReason = reason
    try {
      record.handle?.updateProgress('stopping')
    } catch {
      /* handle already settled */
    }
    void Promise.resolve(pending)
      .catch((error) => {
        this.logger.debug?.(`ACP: background job cancel request failed for ${record.key}: ${errorMessage(error)}`)
      })
    record.cancelTimer = setTimeout(() => {
      record.cancelTimer = undefined
      if (!record.settled) {
        this.settleRecord(record, 'killed', reason ?? 'cancel requested')
      }
    }, this.cancelGraceMs)
    record.cancelTimer.unref?.()
  }

  private settleRecord(record: LiveJobRecord, status: 'completed' | 'killed' | 'failed', detail?: string): void {
    if (record.settled) return
    record.settled = true
    if (record.cancelTimer !== undefined) {
      clearTimeout(record.cancelTimer)
      record.cancelTimer = undefined
    }
    this.live.delete(record.key)
    const resolve = record.resolveDone
    record.resolveDone = undefined
    record.handle = undefined
    resolve?.({ status, ...(detail === undefined || detail === '' ? {} : { detail }) })
    this.notifyActiveCount()
  }

  private notifyActiveCount(): void {
    try {
      this.onActiveCountChange?.(this.live.size)
    } catch {
      /* ignore listener errors */
    }
  }
}

function jobKindFor(kind: AcpBackgroundItemKind): string {
  return kind === 'terminal' ? 'acp-terminal' : 'acp-task'
}

function formatJobLabel(backendLabel: string, rawLabel: string): string {
  const singleLine = rawLabel.replace(/\s+/gu, ' ').trim()
  const base = singleLine === '' ? backendLabel : `${backendLabel}: ${singleLine}`
  return base.length <= MAX_LABEL_CHARS ? base : `${base.slice(0, MAX_LABEL_CHARS - 1)}…`
}

function isHostTeardownCancelReason(reason: string | undefined): boolean {
  if (reason === undefined) return false
  return /\b(?:dispos\w*|archiv\w*|unload\w*|shutdown|teardown|session\s+closed|controller\s+detach\w*)\b/iu.test(reason)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
