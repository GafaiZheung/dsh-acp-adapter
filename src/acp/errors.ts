import { normalizeResetTimestamp } from '../shared/quota-model'

export const ACP_ERROR_CODES = [
  'ACP_BINARY_NOT_FOUND',
  'ACP_INVALID_CWD',
  'ACP_START_TIMEOUT',
  'ACP_INCOMPATIBLE_PROTOCOL',
  'ACP_AUTH_REQUIRED',
  'ACP_QUOTA_EXCEEDED',
  'ACP_RESUME_UNAVAILABLE',
  'ACP_PROTOCOL_ERROR',
  'ACP_LINE_TOO_LARGE',
  'ACP_OUTPUT_OVERFLOW',
  'ACP_PROCESS_EXITED',
  'ACP_TIMEOUT',
  'ACP_PROMPT_BUSY',
  'ACP_REFUSAL',
  'ACP_AGENT_ERROR',
  'ACP_CLOSED',
] as const

export type AcpErrorCode = (typeof ACP_ERROR_CODES)[number]
export type AcpSetupPhase = 'resolve' | 'spawn' | 'initialize' | 'authenticate' | 'session/options' | 'session/title' | 'session/new' | 'session/resume' | 'session/load'
export type AcpSetupTrace = (phase: AcpSetupPhase, durationMs: number, error?: unknown) => void

export interface AcpErrorOptions {
  readonly recoverable?: boolean
  readonly jsonRpcCode?: number
  readonly stderrTail?: string
  readonly data?: unknown
  readonly cause?: unknown
  readonly phase?: AcpSetupPhase
  readonly hint?: string
}

export class AcpError extends Error {
  readonly code: AcpErrorCode
  readonly recoverable: boolean
  readonly jsonRpcCode?: number
  readonly stderrTail?: string
  readonly data?: unknown
  readonly hint?: string
  phase?: AcpSetupPhase
  diagnosticId?: string

  constructor(code: AcpErrorCode, message: string, options: AcpErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'AcpError'
    this.code = code
    this.recoverable = options.recoverable ?? false
    this.phase = options.phase
    if (options.hint !== undefined && options.hint !== '') {
      this.hint = options.hint
    }
    if (options.jsonRpcCode !== undefined) {
      this.jsonRpcCode = options.jsonRpcCode
    }
    if (options.stderrTail !== undefined && options.stderrTail !== '') {
      this.stderrTail = options.stderrTail
    }
    if (options.data !== undefined) {
      this.data = options.data
    }
  }
}

export async function measureSetup<T>(
  phase: AcpSetupPhase,
  operation: () => Promise<T>,
  report?: AcpSetupTrace,
): Promise<T> {
  const start = performance.now()
  try {
    const value = await operation()
    report?.(phase, Math.round(performance.now() - start))
    return value
  } catch (error) {
    if (isAcpError(error)) error.phase ??= phase
    report?.(phase, Math.round(performance.now() - start), error)
    throw error
  }
}

export function isAcpError(err: unknown): err is AcpError {
  return err instanceof AcpError
}

export function createAbortError(message = 'Operation aborted'): Error {
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError'
}

export function redactSecrets(text: string): string {
  if (!text) return ''
  return text
    .replace(/sk-[A-Za-z0-9_-]{16,}/g, '[REDACTED]')
    .replace(/AIza[A-Za-z0-9_-]{20,}/g, '[REDACTED]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(
      /((?:api[_-]?key|token|secret|password)\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|\S+)/gi,
      '$1[REDACTED]',
    )
}

function sliceUtf8Tail(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return text

  let start = buf.length - maxBytes
  // Advance past UTF-8 continuation bytes (10xxxxxx) so we never split a multi-byte char
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) {
    start++
  }
  return buf.subarray(start).toString('utf8')
}

export function formatStderrTail(raw: string, maxBytes = 4096, maxLines = 30): string {
  if (!raw) return ''
  const redacted = redactSecrets(raw).replace(/\r\n/g, '\n')
  const lines = redacted.split('\n')
  const trimmedLines =
    lines.length > maxLines ? lines.slice(lines.length - maxLines) : lines
  const joined = trimmedLines.join('\n').trim()
  if (!joined) return ''
  return sliceUtf8Tail(joined, maxBytes)
}

export type RpcErrorPhase =
  | 'initialize'
  | 'authenticate'
  | 'new'
  | 'options'
  | 'resume'
  | 'load'
  | 'prompt'
  | 'close'

export interface MapJsonRpcErrorContext {
  readonly phase: RpcErrorPhase
  readonly label: string
  readonly command?: string
  readonly authHint?: string
  readonly authMethods?: readonly {
    readonly id: string
    readonly name: string
    readonly type?: string
    readonly args?: readonly string[]
  }[]
  readonly stderrTail?: string
}

export function mapJsonRpcError(
  rpcError: { readonly code: number; readonly message: string; readonly data?: unknown },
  context: MapJsonRpcErrorContext,
): AcpError {
  const { code, message, data } = rpcError
  const safeMessage = formatStderrTail(message, 512, 3)

  if (code === -32000) {
    const methods =
      context.authMethods && context.authMethods.length > 0
        ? ` Available auth methods: ${context.authMethods.map((m) => m.name || m.id).join(', ')}.`
        : ''
    const terminal = context.authMethods
      ?.filter(method => method.type === 'terminal' && method.args !== undefined && method.args.length > 0)
      .map(method => `\`${context.command ?? method.id} ${method.args?.join(' ') ?? ''}\``) ?? []
    const terminalHint = terminal.length === 0 ? '' : ` Terminal sign-in: ${terminal.join(' or ')}.`
    const hint = context.authHint ? ` ${context.authHint}` : ''
    return new AcpError(
      'ACP_AUTH_REQUIRED',
      `${context.label} requires authentication: ${message}.${hint}${methods}${terminalHint}`,
      {
        recoverable: false,
        jsonRpcCode: code,
        stderrTail: context.stderrTail,
        data,
      },
    )
  }

  if (code === -32003) {
    const rec = typeof data === 'object' && data !== null ? data as Record<string, unknown> : undefined
    const pool = typeof rec?.['poolId'] === 'string' && rec['poolId'].trim() !== '' ? rec['poolId'].trim() : undefined
    const meter = typeof rec?.['meterId'] === 'string' && rec['meterId'].trim() !== '' ? rec['meterId'].trim() : undefined
    const rawResets = rec?.['resetsAt'] ?? rec?.['resets_at']
    const resetsAt = typeof rawResets === 'string' && rawResets.trim() !== '' && !/^\d+(?:\.\d+)?$/u.test(rawResets.trim())
      ? (normalizeResetTimestamp(rawResets) !== undefined ? rawResets.trim() : undefined)
      : normalizeResetTimestamp(rawResets)
    const detailParts = [
      pool && meter ? `${pool}/${meter}` : (pool ?? meter),
      resetsAt ? `resets at ${resetsAt}` : undefined,
    ].filter(Boolean)
    const suffix = detailParts.length > 0 ? ` (${detailParts.join(', ')})` : ''
    return new AcpError(
      'ACP_QUOTA_EXCEEDED',
      `${context.label} quota or rate limit exceeded: ${safeMessage}${suffix}`,
      {
        recoverable: true,
        jsonRpcCode: code,
        stderrTail: context.stderrTail,
        data,
        hint: resetsAt
          ? `Wait until ${resetsAt} or switch models with /acp-model.`
          : 'Wait for the quota window to reset or switch models with /acp-model.',
      },
    )
  }

  if (
    (context.phase === 'resume' || context.phase === 'load') &&
    (code === -32002 || code === -32601 || code === -32602)
  ) {
    return new AcpError(
      'ACP_RESUME_UNAVAILABLE',
      `${context.label} cannot resume session (${code}): ${message}`,
      {
        recoverable: true,
        jsonRpcCode: code,
        stderrTail: context.stderrTail,
        data,
      },
    )
  }

  if (code === -32700 || code === -32600 || code === -32602) {
    return new AcpError(
      'ACP_PROTOCOL_ERROR',
      `${context.label} ACP protocol error (${code}): ${safeMessage}`,
      {
        recoverable: false,
        jsonRpcCode: code,
        stderrTail: context.stderrTail,
        data,
      },
    )
  }

  return new AcpError(
    'ACP_AGENT_ERROR',
    `${context.label} returned error (${code}): ${safeMessage}`,
    {
      recoverable: false,
      jsonRpcCode: code,
      stderrTail: context.stderrTail,
      data,
    },
  )
}
