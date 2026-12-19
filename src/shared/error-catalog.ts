/**
 * Shared structured error catalog consumed by both Host and Client.
 *
 * Zero Node dependencies so the browser bundle can import this directly without
 * polyfills. Provides stable error categories, retryability flags, and
 * actionable guidance metadata.
 */

export type ProblemCategory =
  | 'binary_missing'
  | 'auth_required'
  | 'quota_exceeded'
  | 'session_limit'
  | 'paused'
  | 'timeout'
  | 'protocol'
  | 'agent_error'

export interface StructuredProblem {
  readonly id: string
  readonly code: string
  readonly category?: ProblemCategory
  readonly phase?: string
  readonly rpcCode?: number
  readonly message?: string
  readonly hint?: string
  readonly installCommand?: string
  readonly loginCommand?: string
  readonly retryable?: boolean
}

export function categorizeErrorCode(code: string): ProblemCategory {
  switch (code) {
    case 'ACP_BINARY_NOT_FOUND':
      return 'binary_missing'
    case 'ACP_AUTH_REQUIRED':
      return 'auth_required'
    case 'ACP_QUOTA_EXCEEDED':
      return 'quota_exceeded'
    case 'ACP_SESSION_LIMIT':
      return 'session_limit'
    case 'ACP_PAUSED':
      return 'paused'
    case 'ACP_START_TIMEOUT':
    case 'ACP_TIMEOUT':
      return 'timeout'
    case 'ACP_PROTOCOL_ERROR':
    case 'ACP_INCOMPATIBLE_PROTOCOL':
    case 'ACP_LINE_TOO_LARGE':
    case 'ACP_OUTPUT_OVERFLOW':
      return 'protocol'
    default:
      return 'agent_error'
  }
}

export function isRetryableProblemCode(code: string): boolean {
  switch (code) {
    case 'ACP_BINARY_NOT_FOUND':
    case 'ACP_AUTH_REQUIRED':
    case 'ACP_QUOTA_EXCEEDED':
    case 'ACP_SESSION_LIMIT':
    case 'ACP_START_TIMEOUT':
    case 'ACP_TIMEOUT':
    case 'ACP_PROCESS_EXITED':
    case 'ACP_AGENT_ERROR':
    case 'ACP_SETTINGS_LOAD_FAILED':
    case 'ACP_RESUME_UNAVAILABLE':
    case 'ACP_WORKTREE_MISSING':
      return true
    default:
      return false
  }
}

/** Format a compact diagnostic suffix `(phase · rpcCode/code · id)`. */
export function formatProblemTag(problem: Pick<StructuredProblem, 'id' | 'code' | 'phase' | 'rpcCode'>): string {
  return [problem.phase, problem.rpcCode ?? problem.code, problem.id].filter(Boolean).join(' · ')
}
