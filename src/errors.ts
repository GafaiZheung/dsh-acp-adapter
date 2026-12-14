/**
 * Bridge-level error taxonomy.
 *
 * `AcpError` (from `src/acp/`) owns protocol/transport failures. This module
 * owns the DSH-facing failures: routing, bindings, configuration, concurrency,
 * and unsupported ACP call shapes. Every code carries a stable machine string
 * and a user-actionable message; `toFailure` maps one to the LLM `finish` failure
 * vocabulary so the turn error card can explain what to fix.
 */
import type { LlmFailure } from '@deepseek-ai/dsh-llm'

export const BRIDGE_ERROR_CODES = [
  'ACP_CONFIG_INVALID',
  'ACP_UNKNOWN_BACKEND',
  'ACP_UNKNOWN_PRESET',
  'ACP_NO_BINDING',
  'ACP_NO_SESSION',
  'ACP_ROUTE_MISMATCH',
  'ACP_UNSUPPORTED_PURPOSE',
  'ACP_UNSUPPORTED_CONTENT',
  'ACP_EMPTY_PROMPT',
  'ACP_STEERING_UNSUPPORTED',
  'ACP_SESSION_LIMIT',
  'ACP_PAUSED',
  'ACP_WORKTREE_MISSING',
  'ACP_TOOL_FAILED',
  'ACP_CONCLUDED',
  'ACP_NO_APPROVAL',
  'ACP_DISPOSED',
] as const

export type BridgeErrorCode = (typeof BRIDGE_ERROR_CODES)[number]

export class BridgeError extends Error {
  readonly code: BridgeErrorCode
  readonly recoverable: boolean
  readonly hint: string | undefined

  constructor(code: BridgeErrorCode, message: string, options: { recoverable?: boolean; hint?: string; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'BridgeError'
    this.code = code
    this.recoverable = options.recoverable ?? false
    this.hint = options.hint
  }
}

export function isBridgeError(error: unknown): error is BridgeError {
  return error instanceof BridgeError
}

/** Convert any error to the LLM failure vocabulary used by `finish {kind:'error'}`. */
export function toLlmFailure(error: unknown): LlmFailure {
  if (isBridgeError(error)) {
    return { message: error.message, code: error.code }
  }
  if (error instanceof Error) {
    const code = typeof (error as { code?: unknown }).code === 'string'
      ? String((error as { code?: string }).code)
      : 'ACP_ERROR'
    return { message: error.message, code }
  }
  return { message: String(error), code: 'ACP_ERROR' }
}

/** Actionable message for an unknown backend model id. */
export function unknownBackendMessage(model: string, known: readonly string[]): string {
  return `ACP backend "${model}" is not configured. Known backends: ${known.length === 0 ? '(none)' : known.join(', ')}. `
    + 'Configure it in the acp-bridge plugin settings or cordis.patch.yml.'
}
