/**
 * Subprocess transport for one ACP agent CLI.
 *
 * Owns: executable resolution, cwd validation, the spawned process handle,
 * stdout → NDJSON framing, serialized stdin writes with drain handling, and the
 * idempotent **stdin-EOF-first teardown ladder**:
 *
 * 1. `stdin.end()` — most ACP agents exit on EOF and this never leaves a signal
 *    orphan behind a detached shell;
 * 2. wait `eofExitGraceMs` for a clean exit;
 * 3. `handle.terminate()` (provider-managed range: SIGTERM → grace → SIGKILL);
 * 4. wait `terminateWaitMs` and log an error if the range still lingers.
 *
 * The transport never parses JSON-RPC itself: parsed payloads go to `onMessage`
 * and framing/protocol violations go to `onFramingError` (terminal).
 */
import { statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { AcpError, formatStderrTail, isAcpError, measureSetup } from './errors'
import type { AcpSetupTrace } from './errors'
import { encodeNdjson, NdjsonFramer } from './ndjson'
import type { AcpLogger, AcpProcessHandle, AcpProcessSpawner } from './types'

export interface AcpTransportTimeouts {
  readonly resolveTimeoutMs: number
  readonly eofExitGraceMs: number
  readonly terminateWaitMs: number
}

export interface AcpTransportSpec {
  readonly label: string
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env?: Readonly<Record<string, string>>
  readonly stderrMaxBytes?: number
  /** Install command(s) included in ACP_BINARY_NOT_FOUND diagnostics. */
  readonly installHint?: string
  /** Documentation URL included in ACP_BINARY_NOT_FOUND diagnostics. */
  readonly docsUrl?: string
  /** Grace handed to the provider's managed-range termination procedure. */
  readonly graceMs?: number
}

export interface AcpTransportOptions {
  readonly spawner: AcpProcessSpawner
  readonly spec: AcpTransportSpec
  readonly timeouts: AcpTransportTimeouts
  readonly logger?: AcpLogger
  readonly traceSetup?: AcpSetupTrace
  readonly onMessage: (value: unknown) => void
  readonly onFramingError: (error: AcpError) => void
  readonly onExit: (outcome: { readonly exitCode: number | null; readonly signal: string | null; readonly unexpected: boolean }) => void
}

export interface AcpProcessStartInfo {
  readonly executable: string
  /** Operating-system process id when the spawner exposes one (diagnostics/tests). */
  readonly pid?: number
}

/** One spawned ACP agent process and its stdio pipes. */
export class AcpTransport {
  private readonly options: AcpTransportOptions
  private handle: AcpProcessHandle | undefined
  private framer: NdjsonFramer | undefined
  private closed = false
  private closePromise: Promise<void> | undefined
  private closing = false
  private exitObserved = false
  private exitOutcome: { exitCode: number | null; signal: string | null } | undefined
  private readonly startupNoise: string[] = []
  private writeQueue: string[] = []
  private writing = false
  private stdoutPaused = false

  constructor(options: AcpTransportOptions) {
    this.options = options
  }

  get processId(): number | undefined {
    return this.handle?.processId?.()
  }

  get isClosed(): boolean {
    return this.closed
  }

  /** Resolve the executable, validate the cwd, spawn the CLI, and wire its stdio. */
  async start(signal?: AbortSignal): Promise<AcpProcessStartInfo> {
    if (this.handle !== undefined) throw new AcpError('ACP_PROTOCOL_ERROR', `${this.options.spec.label}: transport started twice`)
    if (this.closed) throw new AcpError('ACP_CLOSED', `${this.options.spec.label}: transport is closed`)
    const spec = this.options.spec
    if (spec.cwd.trim() === '' || !isAbsolute(spec.cwd)) {
      throw new AcpError('ACP_INVALID_CWD', `${spec.label}: cwd must be an absolute path, got "${spec.cwd}"`)
    }

    const resolveSignal = withDeadline(signal, this.options.timeouts.resolveTimeoutMs)
    let executable: string
    try {
      executable = await measureSetup('resolve',
        () => this.options.spawner.resolveExecutable(spec.command, spec.env, resolveSignal.signal), this.options.traceSetup)
    } catch (error) {
      if (resolveSignal.timedOut()) {
        throw new AcpError('ACP_TIMEOUT', `${spec.label}: resolving executable "${spec.command}" timed out`, { phase: 'resolve' })
      }
      throw new AcpError(
        'ACP_BINARY_NOT_FOUND',
        `${spec.label}: cannot find executable "${spec.command}". `
          + (spec.installHint === undefined ? 'Install it' : `Install it with ${spec.installHint}`)
          + ` or configure an absolute path (which ${spec.command}). ${errorMessage(error)}`
          + (spec.docsUrl === undefined ? '' : ` Docs: ${spec.docsUrl}`),
        { cause: error, phase: 'resolve' },
      )
    } finally {
      resolveSignal.dispose()
    }

    signal?.throwIfAborted()
    if (this.closed || this.closing) throw new AcpError('ACP_CLOSED', `${spec.label}: connection is closed`)
    this.framer = new NdjsonFramer({
      label: spec.label,
      onMessage: this.options.onMessage,
      onNoise: line => {
        this.startupNoise.push(line)
        this.options.logger?.debug(`${spec.label}: tolerated startup stdout line: ${line}`)
      },
    })

    const spawnStart = performance.now()
    try {
      this.handle = this.options.spawner.spawn({
        argv: [executable, ...spec.args],
        cwd: spec.cwd,
        env: spec.env,
        graceMs: spec.graceMs ?? 5_000,
        stdio: {
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: { maxBytes: spec.stderrMaxBytes ?? 16 * 1024 },
        },
      })
    } catch (error) {
      this.options.traceSetup?.('spawn', Math.round(performance.now() - spawnStart), error)
      if (!isExistingDirectory(spec.cwd)) {
        throw new AcpError(
          'ACP_INVALID_CWD',
          `${spec.label}: working directory "${spec.cwd}" does not exist or is not a directory: ${errorMessage(error)}`,
          { cause: error, phase: 'spawn' },
        )
      }
      throw new AcpError(
        'ACP_BINARY_NOT_FOUND',
        `${spec.label}: failed to spawn "${executable}": ${errorMessage(error)}. `
          + (spec.installHint === undefined ? '' : `Install it with ${spec.installHint}. `)
          + (spec.docsUrl === undefined ? '' : `Docs: ${spec.docsUrl}`),
        { cause: error, phase: 'spawn' },
      )
    }
    this.options.traceSetup?.('spawn', Math.round(performance.now() - spawnStart))

    const handle = this.handle
    handle.stdout.on('data', (chunk: Buffer) => {
      try {
        this.framer?.push(chunk)
      } catch (error) {
        this.failFraming(error)
      }
    })
    handle.stdout.on('end', () => {
      try {
        this.framer?.end()
      } catch (error) {
        this.failFraming(error)
      }
    })
    handle.stdout.on('error', (error: Error) => {
      this.options.logger?.warn(`${spec.label}: stdout error: ${error.message}`)
    })
    void handle.done.then(
      outcome => this.handleExit(outcome),
      error => {
        this.options.logger?.warn(`${spec.label}: subprocess failed: ${errorMessage(error)}`)
        this.handleExit({ exitCode: null, signal: null })
      },
    )

    this.options.logger?.debug(`${spec.label}: spawned ${executable} (pid ${String(this.processId ?? 'unknown')}) in ${spec.cwd}`)
    return { executable, ...this.processId === undefined ? {} : { pid: this.processId } }
  }

  /** Send one JSON-RPC message (serialized as one NDJSON line). */
  send(message: unknown): void {
    if (this.closed || this.handle === undefined) {
      throw new AcpError('ACP_CLOSED', `${this.options.spec.label}: transport is closed`)
    }
    this.writeQueue.push(encodeNdjson(message))
    this.pumpWrites()
  }

  /** After the initialize response arrived, any non-JSON stdout is fatal. */
  markProtocolReady(): void {
    this.framer?.markStrict()
  }

  /** Non-JSON lines tolerated before the protocol handshake. */
  startupNoiseLines(): readonly string[] {
    return this.startupNoise
  }

  /** Pause the child's stdout (queue high watermark). */
  pauseStdout(): void {
    if (this.stdoutPaused || this.handle === undefined) return
    this.stdoutPaused = true
    this.handle.stdout.pause()
  }

  /** Resume the child's stdout (queue low watermark). */
  resumeStdout(): void {
    if (!this.stdoutPaused) return
    this.stdoutPaused = false
    this.handle?.stdout.resume()
  }

  /** Redacted, bounded stderr tail for diagnostics; safe after close. */
  stderrTail(): string {
    return formatStderrTail(this.handle?.readStderrTail() ?? '')
  }

  /** Wait until the child process exits (or the optional signal aborts). */
  waitForExit(signal?: AbortSignal): Promise<boolean> {
    if (this.exitObserved) return Promise.resolve(true)
    if (this.handle === undefined) return Promise.resolve(true)
    return this.handle.waitForExit(signal)
      .then(settled => {
        if (settled) this.markExitObserved()
        return settled
      })
      .catch(() => false)
  }

  /** Run the teardown ladder; idempotent. */
  shutdown(): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise
    this.closePromise = this.runShutdown()
    return this.closePromise
  }

  private async runShutdown(): Promise<void> {
    this.closing = true
    this.writeQueue = []
    try {
      const stdin = this.handle?.stdin
      if (stdin !== undefined && !stdin.destroyed) {
        try {
          stdin.end()
        } catch (error) {
          this.options.logger?.debug(`${this.options.spec.label}: stdin.end failed: ${errorMessage(error)}`)
        }
      }
      if (this.handle !== undefined && !this.exitObserved) {
        const clean = await this.waitBounded(this.options.timeouts.eofExitGraceMs)
        if (!clean) {
          this.options.logger?.debug(`${this.options.spec.label}: stdin EOF did not exit the CLI; terminating`)
          try {
            this.handle.terminate()
          } catch (error) {
            this.options.logger?.debug(`${this.options.spec.label}: terminate failed: ${errorMessage(error)}`)
          }
          const terminated = await this.waitBounded(this.options.timeouts.terminateWaitMs)
          if (!terminated) {
            this.options.logger?.warn(`${this.options.spec.label}: CLI still alive ${String(this.options.timeouts.terminateWaitMs)}ms after terminate`)
          }
        }
      }
    } finally {
      this.closed = true
      this.releaseStdio()
    }
  }

  private async waitBounded(ms: number): Promise<boolean> {
    if (this.exitObserved) return true
    const waiter = withDeadline(undefined, ms)
    try {
      const settled = await this.waitForExit(waiter.signal)
      return settled || this.exitObserved
    } finally {
      waiter.dispose()
    }
  }

  private markExitObserved(): void {
    if (this.exitObserved) return
    this.exitObserved = true
  }

  private handleExit(outcome: { exitCode: number | null; signal: NodeJS.Signals | null }): void {
    const unexpected = !this.closing && this.exitOutcome === undefined
    this.exitOutcome = { exitCode: outcome.exitCode, signal: outcome.signal ?? null }
    this.markExitObserved()
    try {
      this.framer?.end()
    } catch (error) {
      this.failFraming(error)
    }
    this.options.onExit({ ...this.exitOutcome, unexpected })
  }

  private failFraming(error: unknown): void {
    const acpError = isAcpError(error)
      ? error
      : new AcpError('ACP_PROTOCOL_ERROR', `${this.options.spec.label}: framing failed: ${errorMessage(error)}`, { cause: error })
    this.options.logger?.warn(acpError.message)
    this.options.onFramingError(acpError)
  }

  private pumpWrites(): void {
    if (this.writing) return
    const stdin = this.handle?.stdin
    if (stdin === undefined) return
    this.writing = true
    const pump = (): void => {
      while (this.writeQueue.length > 0) {
        const line = this.writeQueue.shift()
        if (line === undefined) break
        let ok: boolean
        try {
          ok = stdin.write(line)
        } catch (error) {
          this.writing = false
          this.options.logger?.warn(`${this.options.spec.label}: stdin write failed: ${errorMessage(error)}`)
          return
        }
        if (!ok) {
          stdin.once('drain', pump)
          return
        }
      }
      this.writing = false
    }
    pump()
  }

  private releaseStdio(): void {
    try {
      this.handle?.stdin.destroy()
    } catch {
      /* already gone */
    }
    this.stdoutPaused = false
  }
}

interface DeadlineHandle {
  readonly signal: AbortSignal
  timedOut(): boolean
  dispose(): void
}

function withDeadline(parent: AbortSignal | undefined, ms: number | undefined): DeadlineHandle {
  const controller = new AbortController()
  let expired = false
  const onParentAbort = (): void => controller.abort(parent?.reason)
  parent?.addEventListener('abort', onParentAbort, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  if (ms !== undefined && ms > 0) {
    timer = setTimeout(() => {
      expired = true
      controller.abort(new Error('deadline exceeded'))
    }, ms)
    timer.unref?.()
  }
  return {
    signal: controller.signal,
    timedOut: () => expired,
    dispose: () => {
      if (timer !== undefined) clearTimeout(timer)
      parent?.removeEventListener('abort', onParentAbort)
    },
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isExistingDirectory(target: string): boolean {
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

/** Exported for tests: one ACP frame's textual form. */
export type { Readable as AcpStdout, Writable as AcpStdin }
