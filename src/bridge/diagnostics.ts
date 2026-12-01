/**
 * Bounded redacted ring buffer and copyable diagnostic bundle builder for ACP bridge sessions.
 */
import { redactSecrets } from '../acp/errors'
import type { AcpSelectedOptions } from '../storage'
import type { SessionFsmSnapshot } from './session-fsm'

export type DiagnosticEventKind =
  | 'error'
  | 'recycle'
  | 'permission_downgrade'
  | 'restart'
  | 'reset'

export interface DiagnosticEntry {
  readonly id: string
  readonly at: number
  readonly backend: string
  readonly sessionId?: string
  readonly kind: DiagnosticEventKind
  readonly phase?: string
  readonly code?: string
  readonly message: string
  readonly details?: string
}

export interface DiagnosticSessionSnapshot {
  readonly sessionId: string
  readonly backend: string
  readonly cwd: string
  readonly processId?: number
  readonly acpSessionId?: string
  readonly fsm: SessionFsmSnapshot
  readonly selectedOptions?: AcpSelectedOptions | Readonly<Record<string, string | undefined>>
}

export interface DiagnosticBackendSnapshot {
  readonly id: string
  readonly label: string
  readonly command: string
  readonly resolvedPath?: string
  readonly source?: string
  readonly fingerprint?: string
  readonly available: boolean
  readonly authenticated?: boolean
  readonly summary?: string
}

const DEFAULT_MAX_ENTRIES = 50

export class SessionDiagnostics {
  private readonly entries: DiagnosticEntry[] = []
  private readonly maxEntries: number
  private seq = 0

  constructor(maxEntries = DEFAULT_MAX_ENTRIES) {
    this.maxEntries = Math.max(1, maxEntries)
  }

  record(input: Omit<DiagnosticEntry, 'id' | 'at'> & { readonly at?: number }): DiagnosticEntry {
    this.seq += 1
    const entry: DiagnosticEntry = {
      id: `diag_${String(this.seq)}`,
      at: input.at ?? Date.now(),
      backend: input.backend,
      kind: input.kind,
      message: redactSecrets(input.message),
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      ...(input.phase === undefined ? {} : { phase: input.phase }),
      ...(input.code === undefined ? {} : { code: input.code }),
      ...(input.details === undefined ? {} : { details: redactSecrets(input.details) }),
    }
    this.entries.push(entry)
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries)
    }
    return entry
  }

  recent(sessionId?: string, limit = 20): readonly DiagnosticEntry[] {
    const filtered = sessionId === undefined
      ? this.entries
      : this.entries.filter(entry => entry.sessionId === undefined || entry.sessionId === sessionId)
    if (filtered.length <= limit) return [...filtered]
    return filtered.slice(filtered.length - limit)
  }
}

export function buildDiagnosticReport(input: {
  readonly backends: readonly DiagnosticBackendSnapshot[]
  readonly sessions: readonly DiagnosticSessionSnapshot[]
  readonly entries: readonly DiagnosticEntry[]
}): string {
  const payload = {
    generatedAt: new Date().toISOString(),
    backends: input.backends,
    sessions: input.sessions,
    diagnostics: input.entries,
  }
  return redactSecrets(JSON.stringify(payload, null, 2))
}
