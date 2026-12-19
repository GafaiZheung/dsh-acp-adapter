import type { Readable, Writable } from 'node:stream'
import type {
  AcpQuotaMeter,
  AcpQuotaMeterStatus,
  AcpQuotaPool,
  AcpQuotaSnapshot,
  AcpQuotaSource,
  AcpSessionCost,
} from '../shared/quota-model'
import type {
  AcpToolDetails,
  AcpToolFileDiff,
  AcpToolLocation,
  AcpToolPlanMeta,
  AcpToolReadMeta,
  AcpToolSearchMeta,
  AcpToolTaskMeta,
  AcpToolTerminalMeta,
  AcpToolWebMeta,
  NormalizedAcpToolKind,
} from '../shared/tool-presentation'

export type {
  AcpQuotaMeter,
  AcpQuotaMeterStatus,
  AcpQuotaPool,
  AcpQuotaSnapshot,
  AcpQuotaSource,
  AcpSessionCost,
  AcpToolDetails,
  AcpToolFileDiff,
  AcpToolLocation,
  AcpToolPlanMeta,
  AcpToolReadMeta,
  AcpToolSearchMeta,
  AcpToolTaskMeta,
  AcpToolTerminalMeta,
  AcpToolWebMeta,
  NormalizedAcpToolKind,
}

export interface AcpContextUsage {
  readonly used: number
  readonly size: number
}

export interface AcpAvailableCommand {
  readonly name: string
  readonly description?: string
  readonly inputHint?: string
}

export type AcpPromptBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string }
  | { type: 'resource'; resource: { uri: string; mimeType?: string } & ({ text: string } | { blob: string }) }
  | { type: 'resource_link'; uri: string; name: string; size?: number; mimeType?: string }

export type AcpPermissionDecision =
  | { kind: 'selected'; optionId: string }
  | { kind: 'cancelled' }

export interface AcpPermissionOption {
  readonly optionId: string
  readonly kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | string
  readonly name?: string
}

export type AcpToolUpdateStatus =
  | 'pending'
  | 'in_progress'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled'

export type AcpProtocolVersion = 1 | 2

export type AcpBackgroundItemKind = 'terminal' | 'tool_call' | 'subagent'

export type AcpBackgroundEvent =
  | {
      readonly type: 'started'
      readonly key: string
      readonly kind: AcpBackgroundItemKind
      readonly id: string
      readonly label: string
      readonly cwd?: string
      readonly cancellable: boolean
      readonly initialOutput?: string
    }
  | {
      readonly type: 'updated'
      readonly key: string
      readonly label?: string
      readonly cancellable?: boolean
      readonly progress?: string
    }
  | {
      readonly type: 'output'
      readonly key: string
      readonly text: string
      readonly channel?: 'stdout' | 'stderr' | 'log'
      readonly gapBefore?: true
    }
  | {
      readonly type: 'settled'
      readonly key: string
      readonly status: 'completed' | 'killed' | 'failed'
      readonly detail?: string
    }

export type AcpEvent =
  | { type: 'text'; text: string }
  | { type: 'thought'; text: string }
  | {
      type: 'tool-start'
      callId: string
      title: string
      kind?: string
      rawInput?: unknown
    }
  | {
      type: 'tool-update'
      callId: string
      status: AcpToolUpdateStatus
      text?: string
      rawOutput?: unknown
      details?: AcpToolDetails
    }
  | {
      type: 'permission'
      requestId: string
      callId?: string
      title: string
      kind?: string
      description?: string
      options: readonly AcpPermissionOption[]
      signal: AbortSignal
    }
  | { type: 'plan'; entries: readonly unknown[] }
  | {
      type: 'usage'
      inputTokens?: number
      outputTokens?: number
      totalTokens?: number
    }
  | {
      type: 'done'
      stopReason: 'end_turn' | 'max_tokens' | 'cancelled' | 'refusal' | string
    }
  | { type: 'error'; code: string; message: string; hint?: string; retryable?: boolean }

export type AcpAuthState = 'authenticated' | 'unauthenticated' | 'not_required' | 'unknown'

export interface AcpAuthAccount {
  readonly label: string
  readonly description?: string
  readonly active?: boolean
}

export interface AcpAuthStatus {
  readonly state: AcpAuthState
  readonly accounts?: readonly AcpAuthAccount[]
}

export interface AcpSessionInfoUpdate {
  readonly sessionId: string
  readonly title: string
}

export interface AcpSessionListItem {
  readonly sessionId: string
  readonly cwd?: string
  readonly title?: string
  readonly updatedAt?: string
}

export interface AcpAuthMethod {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly type?: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
}

export interface AcpInitializeResult {
  protocolVersion: string
  capabilities: {
    resume?: boolean
    permissions?: boolean
    plans?: boolean
    usage?: boolean
    list?: boolean
    title?: boolean
    options?: boolean
    authStatus?: boolean
    quota?: boolean
    additionalDirectories?: boolean
  }
  authMethods?: readonly AcpAuthMethod[]
  authStatus?: AcpAuthStatus
  quotaStatus?: AcpQuotaSnapshot
  agentInfo?: { name: string; title?: string; version: string }
  promptCapabilities?: { image: boolean; embeddedContext: boolean }
}

export interface AcpSessionInfo {
  acpSessionId: string
  configOptions?: readonly unknown[]
  modes?: unknown
}

export interface AcpClient {
  initialize(signal: AbortSignal): Promise<AcpInitializeResult>

  newSession(input: {
    cwd: string
    additionalDirectories?: readonly string[]
    mcpServers?: readonly unknown[]
    signal: AbortSignal
  }): Promise<AcpSessionInfo>

  resumeSession?(input: {
    sessionId: string
    cwd: string
    additionalDirectories?: readonly string[]
    signal: AbortSignal
  }): Promise<AcpSessionInfo>

  prompt(input: {
    sessionId: string
    text: string | readonly AcpPromptBlock[]
    signal: AbortSignal
  }): AsyncIterable<AcpEvent>

  cancel(sessionId: string): Promise<void>

  respondPermission(requestId: string, decision: string | AcpPermissionDecision): void

  /** Last authentication status observed on this connection, when the agent advertises it. */
  readonly authStatus?: AcpAuthStatus

  /** Last account quota snapshot observed on this connection, when the agent advertises it. */
  readonly quotaStatus?: AcpQuotaSnapshot

  /** Cumulative session cost reported via `usage_update.cost`, when advertised. */
  readonly sessionCost?: AcpSessionCost

  /** Poll `quota/status` on demand when `capabilities.quota` is advertised. */
  queryQuotaStatus?(signal: AbortSignal): Promise<AcpQuotaSnapshot | undefined>

  /** Latest initialize handshake. */
  readonly handshake?: AcpInitializeResult

  /** Negotiated ACP protocol version once connected. */
  readonly protocolVersion?: AcpProtocolVersion

  /** Cancel an agent-owned background terminal (ACP v2 `terminal/cancel`). */
  cancelTerminal?(input: {
    sessionId: string
    terminalId: string
    signal?: AbortSignal
  }): Promise<void>

  /** Cancel a cancellable tool call (ACP v2 `tool_call/cancel`). */
  cancelToolCall?(input: {
    sessionId: string
    toolCallId: string
    signal?: AbortSignal
  }): Promise<void>

  /** Client-set title, only when `capabilities.title` is advertised. */
  setSessionTitle?(input: {
    sessionId: string
    title: string
    signal: AbortSignal
  }): Promise<void>

  /** Session discovery, only when `capabilities.list` is advertised. */
  listSessions?(input: {
    cwd?: string
    signal: AbortSignal
  }): Promise<readonly AcpSessionListItem[]>

  close(): Promise<void>

  stderrTail(): string
}

export interface AcpProcessHandle {
  readonly stdin: Writable
  readonly stdout: Readable
  readonly done: Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>
  readStderrTail(): string
  terminate(): void
  waitForExit(signal?: AbortSignal): Promise<boolean>
  /** Operating-system process id, when the spawner can expose one (diagnostics/tests). */
  processId?(): number | undefined
}

export interface AcpSpawnSpec {
  readonly argv: readonly string[]
  readonly cwd: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly graceMs: number
  readonly stdio: {
    readonly stdin: 'pipe'
    readonly stdout: 'pipe'
    readonly stderr: { readonly maxBytes: number }
  }
  readonly signal?: AbortSignal
}

export interface AcpProcessSpawner {
  resolveExecutable(
    command: string,
    env?: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ): Promise<string>
  spawn(spec: AcpSpawnSpec): AcpProcessHandle
}

export type ResumeMode = 'auto' | 'never'

export type ResumeStrategy = 'resume-or-load-drop-replay' | 'resume-only'

export interface BackendSpec {
  readonly id: string
  readonly label: string
  readonly command: string
  readonly args: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly authMethodId?: string
  readonly authHint?: string
  /** Install command(s) appended to ACP_BINARY_NOT_FOUND diagnostics. */
  readonly installHint?: string
  /** Official documentation URL appended to diagnostics/status. */
  readonly docsUrl?: string
  readonly startupTimeoutMs?: number
  readonly sessionSetupTimeoutMs?: number
  /** Maximum time without a session update, excluding waits for user input. Zero disables it. */
  readonly promptTimeoutMs?: number
  /** Upper inactivity ceiling while one or more mirrored tool calls remain open. Zero disables it. */
  readonly openToolTimeoutMs?: number
  readonly cancelGraceMs?: number
  readonly resolveTimeoutMs?: number
  readonly closeRpcGraceMs?: number
  readonly eofExitGraceMs?: number
  readonly terminateWaitMs?: number
  readonly resume?: ResumeMode
  readonly resumeStrategy?: ResumeStrategy
  readonly dialect?: string
  /** Attempt experimental ACP v2 handshake before falling back to v1. */
  readonly experimentalAcpV2?: boolean
}

export interface AcpLogger {
  debug(msg: string, ...args: unknown[]): void
  warn(msg: string, ...args: unknown[]): void
  error(msg: string, ...args: unknown[]): void
}

export interface AcpClientOptions {
  readonly logger?: AcpLogger
  readonly clientInfo?: {
    readonly name: string
    readonly title?: string
    readonly version: string
  }
}

export type DshApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'
