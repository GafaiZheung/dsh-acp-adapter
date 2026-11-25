/**
 * NDJSON framing for ACP's stdio transport.
 *
 * Encoding: one JSON object per line (`JSON.stringify(message) + '\n'`).
 * Decoding: incremental UTF-8 decoding (`StringDecoder`, so a multi-byte glyph
 * split across pipe chunks never corrupts), `\r\n` tolerated, blank lines
 * ignored, an 8 MiB hard per-line cap, and a small bounded tolerance for
 * non-JSON startup noise (wrappers such as `npx` or shell shims may print a few
 * banner lines before the agent starts speaking ACP). Once the `initialize`
 * response has arrived the framer becomes strict: any further non-JSON line is
 * an `ACP_PROTOCOL_ERROR`.
 */
import { StringDecoder } from 'node:string_decoder'
import { AcpError } from './errors'

/** Hard per-line byte cap: a single protocol message may not exceed this. */
export const DEFAULT_MAX_LINE_BYTES = 8 * 1024 * 1024

/** Startup noise tolerance (before the initialize response arrives). */
export const DEFAULT_STARTUP_NOISE = Object.freeze({ maxLines: 5, maxBytes: 4 * 1024 })

export interface NdjsonFramerOptions {
  readonly label?: string
  /** Hard cap on one JSON line in bytes. Defaults to 8 MiB. */
  readonly maxLineBytes?: number
  /** Bounded tolerance for non-JSON lines before `markStrict()`. */
  readonly startupNoise?: { readonly maxLines: number; readonly maxBytes: number }
  /** Receives every parsed JSON payload, in stdout order. */
  readonly onMessage: (value: unknown) => void
  /** Observes a tolerated non-JSON startup line (diagnostics only). */
  readonly onNoise?: (line: string) => void
}

/** Incremental NDJSON decoder; one instance per stdout stream. */
export class NdjsonFramer {
  private readonly decoder = new StringDecoder('utf8')
  private readonly maxLineBytes: number
  private readonly noiseLimits: { readonly maxLines: number; readonly maxBytes: number }
  private readonly label: string
  private readonly onMessage: (value: unknown) => void
  private readonly onNoise: ((line: string) => void) | undefined
  private buffer = ''
  private pendingBytes = 0
  private strict = false
  private noiseLines = 0
  private noiseBytes = 0
  private readonly noise: string[] = []
  private failed: AcpError | undefined

  constructor(options: NdjsonFramerOptions) {
    this.label = options.label ?? 'ACP'
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES
    this.noiseLimits = options.startupNoise ?? DEFAULT_STARTUP_NOISE
    this.onMessage = options.onMessage
    this.onNoise = options.onNoise
  }

  /** Feed one stdout chunk; throws a terminal AcpError on framing violations. */
  push(chunk: string | Uint8Array): void {
    if (this.failed !== undefined) throw this.failed
    const text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk)
    if (text.length === 0) return
    this.buffer += text
    this.pendingBytes += Buffer.byteLength(text, 'utf8')
    try {
      this.drainLines()
    } catch (error) {
      this.failed = error instanceof AcpError ? error : new AcpError('ACP_PROTOCOL_ERROR', `${this.label} framing failed`, { cause: error })
      throw this.failed
    }
  }

  /** Flush the decoder at stream end and process a trailing unterminated line. */
  end(): void {
    if (this.failed !== undefined) return
    this.buffer += this.decoder.end()
    const trailing = this.buffer
    this.buffer = ''
    this.pendingBytes = 0
    if (trailing.trim() !== '') {
      this.handleLine(trailing)
    }
  }

  /** After the initialize response, non-JSON stdout is fatal. */
  markStrict(): void {
    this.strict = true
  }

  /** Non-JSON lines skipped before strict mode, for diagnostics. */
  startupNoise(): readonly string[] {
    return this.noise
  }

  private drainLines(): void {
    while (true) {
      const index = this.buffer.indexOf('\n')
      if (index < 0) {
        if (this.pendingBytes > this.maxLineBytes) {
          throw new AcpError(
            'ACP_LINE_TOO_LARGE',
            `${this.label} emitted a protocol line larger than ${String(this.maxLineBytes)} bytes`,
          )
        }
        return
      }
      const line = this.buffer.slice(0, index)
      this.buffer = this.buffer.slice(index + 1)
      this.pendingBytes = Buffer.byteLength(this.buffer, 'utf8')
      const byteLength = Buffer.byteLength(line, 'utf8')
      if (byteLength > this.maxLineBytes) {
        throw new AcpError(
          'ACP_LINE_TOO_LARGE',
          `${this.label} emitted a protocol line larger than ${String(this.maxLineBytes)} bytes`,
        )
      }
      this.handleLine(line)
    }
  }

  private handleLine(rawLine: string): void {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line.trim() === '') return
    let value: unknown
    try {
      value = JSON.parse(line)
    } catch {
      this.handleNonJson(line)
      return
    }
    this.onMessage(value)
  }

  private handleNonJson(line: string): void {
    if (this.strict) {
      throw new AcpError(
        'ACP_PROTOCOL_ERROR',
        `${this.label} emitted non-JSON output after the protocol handshake: ${truncateForDiagnostics(line)}`,
      )
    }
    const bytes = Buffer.byteLength(line, 'utf8')
    if (this.noiseLines + 1 > this.noiseLimits.maxLines || this.noiseBytes + bytes > this.noiseLimits.maxBytes) {
      throw new AcpError(
        'ACP_PROTOCOL_ERROR',
        `${this.label} emitted too much non-JSON startup output before the protocol handshake: ${truncateForDiagnostics(line)}`,
      )
    }
    this.noiseLines += 1
    this.noiseBytes += bytes
    const kept = line.length > 500 ? `${line.slice(0, 500)}…` : line
    this.noise.push(kept)
    this.onNoise?.(kept)
  }
}

function truncateForDiagnostics(line: string): string {
  const redacted = line.replace(/[\r\n]+/g, ' ')
  return redacted.length > 300 ? `${redacted.slice(0, 300)}…` : redacted
}

/** Encode one JSON-RPC message as a single NDJSON line. */
export function encodeNdjson(message: unknown): string {
  return `${JSON.stringify(message)}\n`
}
