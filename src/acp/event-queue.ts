/**
 * Bounded, cancellable event queue between the ACP reader and the DSH adapter.
 *
 * Two planes share one queue:
 *
 * - **control plane** — `permission` and `tool-update` (and terminal `done` /
 *   `error`): always delivered ahead of buffered data and never counted against
 *   the data watermark, so a permission answer or a tool completion can never be
 *   stuck behind a backlog of text (the classic `acp_tool.execute()` deadlock).
 * - **data plane** — `text` / `thought` / `plan` / `usage` / `tool-start`:
 *   coalesced at the tail (consecutive same-kind chunks merge up to 64 KiB),
 *   counted against item and byte watermarks. Crossing the high watermark asks
 *   the transport to pause the child's stdout; dropping below the low watermark
 *   resumes it. Exceeding the hard byte cap raises `ACP_OUTPUT_OVERFLOW`.
 *
 * A single consumer reads the queue; `next(signal)` rejects with an AbortError
 * when the signal aborts. `fail()` discards buffered data and makes every
 * waiting and future read reject.
 */
import { AcpError, createAbortError } from './errors'
import type { AcpEvent } from './types'

export const DEFAULT_MAX_ITEMS = 512
export const DEFAULT_LOW_WATERMARK = 128
export const DEFAULT_MAX_BYTES = 4 * 1024 * 1024
export const DEFAULT_COALESCE_BYTES = 64 * 1024

export interface AcpEventQueueOptions {
  readonly maxItems?: number
  readonly lowWatermark?: number
  readonly maxBytes?: number
  readonly coalesceBytes?: number
  /** Ask the transport to pause the child's stdout when the data plane is high. */
  readonly onHighWatermark?: () => void
  /** Ask the transport to resume the child's stdout when the data plane is low. */
  readonly onLowWatermark?: () => void
  /** Diagnostic label used in overflow errors. */
  readonly label?: string
}

interface Waiter {
  readonly resolve: (event: AcpEvent) => void
  readonly reject: (error: unknown) => void
}

/**
 * Only the two genuinely latency-critical planes are control traffic. `done` and
 * `error` stay on the ordered data path so text that arrived before the prompt
 * settled is still delivered first; they only stop further acceptance.
 */
const CONTROL_TYPES: ReadonlySet<AcpEvent['type']> = new Set(['permission', 'tool-update'])
const TERMINAL_TYPES: ReadonlySet<AcpEvent['type']> = new Set(['done', 'error'])

function eventBytes(event: AcpEvent): number {
  switch (event.type) {
    case 'text':
    case 'thought':
      return Buffer.byteLength(event.text, 'utf8')
    case 'tool-start':
      return Buffer.byteLength(event.title, 'utf8') + (event.rawInput === undefined ? 0 : Buffer.byteLength(JSON.stringify(event.rawInput) ?? '', 'utf8'))
    case 'tool-update':
      return Buffer.byteLength(event.text ?? '', 'utf8')
    case 'plan':
      return 512
    case 'usage':
      return 64
    default:
      return 64
  }
}

/** One prompt's ordered event stream. */
export class AcpEventQueue {
  private readonly control: AcpEvent[] = []
  private readonly data: AcpEvent[] = []
  private readonly waiters: Waiter[] = []
  private readonly maxItems: number
  private readonly lowWatermark: number
  private readonly maxBytes: number
  private readonly coalesceBytes: number
  private readonly label: string
  private readonly onHigh: (() => void) | undefined
  private readonly onLow: (() => void) | undefined
  private bufferedBytes = 0
  private high = false
  private ended = false
  private accepting = true
  private failure: unknown

  constructor(options: AcpEventQueueOptions = {}) {
    this.maxItems = options.maxItems ?? DEFAULT_MAX_ITEMS
    this.lowWatermark = options.lowWatermark ?? DEFAULT_LOW_WATERMARK
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
    this.coalesceBytes = options.coalesceBytes ?? DEFAULT_COALESCE_BYTES
    this.label = options.label ?? 'ACP'
    this.onHigh = options.onHighWatermark
    this.onLow = options.onLowWatermark
  }

  /** Data-plane items currently buffered (control plane excluded). */
  get size(): number {
    return this.data.length
  }

  /** Buffered data-plane bytes. */
  get bytes(): number {
    return this.bufferedBytes
  }

  get isEnded(): boolean {
    return this.ended
  }

  /**
   * Whether any event that would produce visible content (text, thought,
   * tool-start, plan, usage) or any control event is still buffered. Terminal
   * read events (`done`/`error`) do not count: concluding a turn does not need
   * to read them when the last mirrored tool already settled.
   */
  hasPendingVisible(): boolean {
    if (this.control.length > 0) return true
    return this.data.some((event: AcpEvent) => event.type !== 'done' && event.type !== 'error')
  }

  /** Peek the next event type that `next()` would immediately return without blocking. */
  peekNextType(): AcpEvent['type'] | undefined {
    if (this.failure !== undefined || this.ended) return undefined
    return this.control[0]?.type ?? this.data[0]?.type
  }

  /** Enqueue one event. Throws `ACP_OUTPUT_OVERFLOW` past the hard byte cap. */
  push(event: AcpEvent): void {
    if (!this.accepting || this.ended) return
    if (CONTROL_TYPES.has(event.type)) {
      const waiter = this.waiters.shift()
      if (waiter !== undefined) {
        waiter.resolve(event)
        return
      }
      this.control.push(event)
      return
    }

    if (TERMINAL_TYPES.has(event.type)) this.accepting = false
    const bytes = eventBytes(event)
    this.bufferedBytes += bytes
    const last = this.data.at(-1)
    if (
      last !== undefined
      && ((last.type === 'text' && event.type === 'text') || (last.type === 'thought' && event.type === 'thought'))
      && Buffer.byteLength(last.text, 'utf8') + Buffer.byteLength(event.text, 'utf8') <= this.coalesceBytes
    ) {
      last.text += event.text
    } else {
      this.data.push(event)
    }

    if (this.bufferedBytes > this.maxBytes) {
      const overflow = new AcpError(
        'ACP_OUTPUT_OVERFLOW',
        `${this.label} produced more than ${String(this.maxBytes)} bytes of buffered output`,
      )
      this.fail(overflow)
      throw overflow
    }

    if (this.data.length >= this.maxItems) this.raiseHigh()
    this.flushWaiters()
  }

  /** Read the next event; control plane first. Rejects on abort/failure. */
  next(signal?: AbortSignal): Promise<AcpEvent> {
    if (this.failure !== undefined) return Promise.reject(this.failure)
    const immediate = this.dequeue()
    if (immediate !== undefined) return Promise.resolve(immediate)
    if (this.ended) return Promise.reject(new AcpError('ACP_CLOSED', `${this.label} event stream ended`))
    if (signal?.aborted === true) return Promise.reject(createAbortError(`${this.label} read aborted`))

    return new Promise<AcpEvent>((resolve, reject) => {
      let onAbort: (() => void) | undefined
      const waiter: Waiter = {
        resolve: (event) => {
          if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort)
          resolve(event)
        },
        reject: (error) => {
          if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort)
          reject(error)
        },
      }
      if (signal !== undefined) {
        onAbort = (): void => {
          const index = this.waiters.indexOf(waiter)
          if (index >= 0) this.waiters.splice(index, 1)
          reject(createAbortError(`${this.label} read aborted`))
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      this.waiters.push(waiter)
    })
  }

  /** No more events will arrive; waiting readers receive the buffered tail then a closed error. */
  close(): void {
    if (this.ended) return
    this.ended = true
    this.flushWaiters()
    if (this.waiters.length > 0) {
      const closedError = new AcpError('ACP_CLOSED', `${this.label} event stream ended`)
      const waiters = this.waiters.splice(0)
      for (const waiter of waiters) waiter.reject(closedError)
    }
    this.lowerHigh()
  }

  /** Terminal failure: discard buffered data and reject waiting/future reads. */
  fail(error: unknown): void {
    if (this.failure !== undefined) return
    this.failure = error
    this.ended = true
    this.control.length = 0
    this.data.length = 0
    this.bufferedBytes = 0
    const waiters = this.waiters.splice(0)
    for (const waiter of waiters) waiter.reject(error)
    this.lowerHigh()
  }

  private dequeue(): AcpEvent | undefined {
    const controlEvent = this.control.shift()
    if (controlEvent !== undefined) return controlEvent
    const dataEvent = this.data.shift()
    if (dataEvent === undefined) {
      this.lowerHigh()
      return undefined
    }
    this.bufferedBytes -= eventBytes(dataEvent)
    if (this.bufferedBytes < 0) this.bufferedBytes = 0
    if (this.data.length <= this.lowWatermark) this.lowerHigh()
    return dataEvent
  }

  private flushWaiters(): void {
    while (this.waiters.length > 0) {
      const event = this.dequeue()
      if (event === undefined) return
      const waiter = this.waiters.shift()
      waiter?.resolve(event)
    }
  }

  private raiseHigh(): void {
    if (this.high) return
    this.high = true
    this.onHigh?.()
  }

  private lowerHigh(): void {
    if (!this.high) return
    this.high = false
    this.onLow?.()
  }
}
