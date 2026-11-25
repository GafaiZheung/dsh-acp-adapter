/**
 * Bidirectional JSON-RPC 2.0 peer for ACP.
 *
 * Outbound requests get monotonic integer ids and an independent timeout plus
 * cancellation signal. Inbound traffic splits three ways:
 *
 * - reverse requests (`method` + `id`): dispatched to `onRequest` — the handler
 *   may settle asynchronously (a permission request waits for a human), and it
 *   must NOT block later notifications, so dispatch is fire-and-forget and the
 *   response follows when the handler settles;
 * - notifications (`method`, no `id`): delivered synchronously in arrival order;
 * - responses: matched to the pending table, unknown ids ignored.
 *
 * Unknown reverse methods receive `-32601 Method not found` immediately. This is
 * the last line of defense for backends that ignore `clientCapabilities` and
 * still ask the client to read files or run terminals: never hang, never
 * silently drop.
 */
import { AcpError, createAbortError, isAcpError } from './errors'
import type { AcpErrorCode } from './errors'
import type { AcpLogger } from './types'
import { parseEnvelope, protocolError } from './wire-schema'
import type { JsonRpcErrorObject, JsonRpcId } from './wire-schema'

/** Raised by an `onRequest` handler that does not implement the method. */
export class MethodNotSupportedError extends Error {
  readonly method: string

  constructor(method: string) {
    super(`method not supported: ${method}`)
    this.name = 'MethodNotSupportedError'
    this.method = method
  }
}

/** A JSON-RPC error response, carrying the provider's code and data. */
export class JsonRpcRemoteError extends Error {
  readonly code: number
  readonly data: unknown

  constructor(error: JsonRpcErrorObject) {
    super(error.message)
    this.name = 'JsonRpcRemoteError'
    this.code = error.code
    this.data = error.data
  }
}

export class InvalidParamsError extends Error {}

export interface JsonRpcRequestOptions {
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
  /** Error code used when the request times out; defaults to ACP_TIMEOUT. */
  readonly timeoutCode?: AcpErrorCode
  /** Diagnostic label for timeout/abort messages. */
  readonly label?: string
}

export interface JsonRpcPeerOptions {
  readonly label: string
  readonly logger?: AcpLogger
  /** Serialize and write one message; the transport owns backpressure. */
  readonly send: (message: unknown) => void
  /** Handle one reverse request; may be async. Throw MethodNotSupportedError to answer -32601. */
  readonly onRequest: (method: string, params: unknown, id: JsonRpcId) => Promise<unknown> | unknown
  /** Handle one notification synchronously, in arrival order. */
  readonly onNotification: (method: string, params: unknown) => void
  /** Called once when the peer fails (transport closed); optional diagnostics hook. */
  readonly onFailure?: (error: AcpError) => void
}

interface PendingRequest {
  readonly method: string
  readonly resolve: (value: unknown) => void
  readonly reject: (error: unknown) => void
  readonly timer: ReturnType<typeof setTimeout> | undefined
  readonly cleanup: () => void
}

const DEFAULT_TIMEOUT_CODE: AcpErrorCode = 'ACP_TIMEOUT'

/** One JSON-RPC connection's request table and inbound dispatch. */
export class JsonRpcPeer {
  private nextId = 1
  private readonly pending = new Map<JsonRpcId, PendingRequest>()
  private disposed: AcpError | undefined
  private readonly label: string
  private readonly logger: AcpLogger | undefined
  private readonly options: JsonRpcPeerOptions

  constructor(options: JsonRpcPeerOptions) {
    this.options = options
    this.label = options.label
    this.logger = options.logger
  }

  /** Number of in-flight outbound requests (diagnostics/tests). */
  get pendingCount(): number {
    return this.pending.size
  }

  get closed(): boolean {
    return this.disposed !== undefined
  }

  /** Send one request and settle when its response arrives (or on timeout/abort/failure). */
  request(method: string, params: unknown, options: JsonRpcRequestOptions = {}): Promise<unknown> {
    if (this.disposed !== undefined) return Promise.reject(this.disposed)
    const id = this.nextId++
    const label = options.label ?? method
    const signal = options.signal
    if (signal?.aborted === true) return Promise.reject(createAbortError(`${label} aborted`))

    return new Promise<unknown>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const onAbort = (): void => {
        const entry = this.pending.get(id)
        if (entry === undefined) return
        this.pending.delete(id)
        entry.cleanup()
        reject(createAbortError(`${label} aborted`))
      }
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
        timer = setTimeout(() => {
          if (!this.pending.delete(id)) return
          cleanup()
          reject(new AcpError(
            options.timeoutCode ?? DEFAULT_TIMEOUT_CODE,
            `${this.label} ${label} timed out after ${String(options.timeoutMs)}ms`,
            { recoverable: true },
          ))
        }, options.timeoutMs)
        timer.unref?.()
      }
      this.pending.set(id, { method, resolve, reject, timer, cleanup })
      signal?.addEventListener('abort', onAbort, { once: true })
      try {
        this.options.send({ jsonrpc: '2.0', id, method, params })
      } catch (error) {
        this.pending.delete(id)
        cleanup()
        reject(error)
      }
    })
  }

  /** Send one notification (no response expected). */
  notify(method: string, params: unknown): void {
    if (this.disposed !== undefined) {
      this.logger?.debug(`${this.label} dropping notification ${method}: peer closed`)
      return
    }
    this.options.send({ jsonrpc: '2.0', method, params })
  }

  /** Answer one reverse request with a result. */
  respond(id: JsonRpcId | null, result: unknown): void {
    if (this.disposed !== undefined) return
    try {
      this.options.send({ jsonrpc: '2.0', id, result })
    } catch (error) {
      this.logger?.debug(`${this.label} failed to answer request ${String(id)}: ${String(error)}`)
    }
  }

  /** Answer one reverse request with a JSON-RPC error. */
  respondError(id: JsonRpcId | null, code: number, message: string, data?: unknown): void {
    if (this.disposed !== undefined) return
    try {
      this.options.send({ jsonrpc: '2.0', id, error: { code, message, ...data === undefined ? {} : { data } } })
    } catch (error) {
      this.logger?.debug(`${this.label} failed to answer request ${String(id)} with error: ${String(error)}`)
    }
  }

  /** Feed one decoded NDJSON payload into the peer. */
  handleMessage(value: unknown): void {
    if (this.disposed !== undefined) return
    let envelope
    try {
      envelope = parseEnvelope(value, this.label)
    } catch (error) {
      this.fail(isAcpError(error) ? error : protocolError(this.label, String(error)))
      return
    }

    switch (envelope.kind) {
      case 'response': {
        const entry = this.pending.get(envelope.id)
        if (entry === undefined) {
          this.logger?.debug(`${this.label} ignoring response for unknown request id ${String(envelope.id)}`)
          return
        }
        this.pending.delete(envelope.id)
        entry.cleanup()
        entry.resolve(envelope.result)
        return
      }
      case 'error-response': {
        if (envelope.id === null) {
          this.logger?.warn(`${this.label} received an error response without an id: ${envelope.error.message}`)
          return
        }
        const entry = this.pending.get(envelope.id)
        if (entry === undefined) {
          this.logger?.debug(`${this.label} ignoring error response for unknown request id ${String(envelope.id)}`)
          return
        }
        this.pending.delete(envelope.id)
        entry.cleanup()
        entry.reject(new JsonRpcRemoteError(envelope.error))
        return
      }
      case 'notification': {
        try {
          this.options.onNotification(envelope.method, envelope.params)
        } catch (error) {
          this.fail(isAcpError(error) ? error : protocolError(this.label, `notification handler failed: ${String(error)}`))
        }
        return
      }
      case 'request': {
        void this.dispatchRequest(envelope.method, envelope.params, envelope.id)
        return
      }
    }
  }

  /** Reject every in-flight request and stop accepting new traffic. */
  fail(error: AcpError): void {
    if (this.disposed !== undefined) return
    this.disposed = error
    const pending = [...this.pending.values()]
    this.pending.clear()
    for (const entry of pending) {
      entry.cleanup()
      entry.reject(error)
    }
    this.options.onFailure?.(error)
  }

  private async dispatchRequest(method: string, params: unknown, id: JsonRpcId): Promise<void> {
    try {
      const result = await this.options.onRequest(method, params, id)
      this.respond(id, result)
    } catch (error) {
      if (error instanceof MethodNotSupportedError) {
        this.logger?.warn(`${this.label} rejected unsupported reverse request ${method}`)
        this.respondError(id, -32601, `Method not supported by client: ${method}`)
        return
      }
      if (this.disposed !== undefined) return
      if (error instanceof InvalidParamsError) {
        this.respondError(id, -32602, error.message)
        return
      }
      this.logger?.warn(`${this.label} reverse request ${method} failed: ${String(error)}`)
      this.respondError(id, -32603, `Internal error while handling ${method}`)
    }
  }
}
