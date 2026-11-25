import type { Readable, Writable } from 'node:stream'

export interface AcpContextUsage {
  readonly used: number
  readonly size: number
}

export type AcpPromptBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string }
  | { type: 'resource'; resource: { uri: string; mimeType?: string } & ({ text: string } | { blob: string }) }
  | { type: 'resource_link'; uri: string; name: string; size?: number; mimeType?: string }

export interface AcpToolDetails {
  readonly title: string
  readonly kind?: string
  readonly rawInput?: string
}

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
  | 'completed'
  | 'failed'
  | 'cancelled'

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
  | { type: 'error'; code: string; message: string }

export interface AcpInitializeResult {
  protocolVersion: string
  capabilities: {
    resume?: boolean
    permissions?: boolean
    plans?: boolean
    usage?: boolean
  }
  authMethods?: readonly { id: string; name: string; description?: string }[]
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
    mcpServers?: readonly unknown[]
    signal: AbortSignal
  }): Promise<AcpSessionInfo>

  resumeSession?(input: {
    sessionId: string
    cwd: string
    signal: AbortSignal
  }): Promise<AcpSessionInfo>

  prompt(input: {
    sessionId: string
    text: string | readonly AcpPromptBlock[]
    signal: AbortSignal
  }): AsyncIterable<AcpEvent>

  cancel(sessionId: string): Promise<void>

  respondPermission(requestId: string, decision: string | AcpPermissionDecision): void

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
  readonly startupTimeoutMs?: number
  readonly sessionSetupTimeoutMs?: number
  /** Maximum time without a session update, excluding waits for user input. Zero disables it. */
  readonly promptTimeoutMs?: number
  readonly cancelGraceMs?: number
  readonly resolveTimeoutMs?: number
  readonly closeRpcGraceMs?: number
  readonly eofExitGraceMs?: number
  readonly terminateWaitMs?: number
  readonly resume?: ResumeMode
  readonly resumeStrategy?: ResumeStrategy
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
