/**
 * Backend Descriptor & Dialect SPI — single source of truth for built-in and
 * custom ACP backends.
 *
 * Adding a new built-in backend only requires adding one descriptor module under
 * `src/backends/builtins/` and registering it in `builtins/index.ts`.
 */
import type { BackendSetup } from '../backend-guidance'
import type { AcpSessionOption } from '../acp/interaction'
import type {
  AcpAvailableCommand,
  AcpLogger,
  AcpProcessSpawner,
  AcpQuotaSnapshot,
  AcpToolUpdateStatus,
  ResumeStrategy,
} from '../acp/types'
import type { CanonicalPlanStep } from '../shared/plan-model'
import type { CompanionFieldRule } from '../shared/question-model'
import type { AcpToolDetails } from '../shared/tool-presentation'

export interface DialectMatchContext {
  readonly backendId: string
  readonly agentInfo?: { readonly name: string; readonly version: string }
}

export interface BackendQuirks {
  /**
   * Whether the CLI process should be proactively recycled after a cancelled
   * prompt (some adapters wedge subsequent prompts after `session/cancel`).
   */
  readonly recycleAfterCancel?: boolean | ((version: string | undefined) => boolean)
  /** Benign stderr lines (e.g. Node experimental proxy warnings) filtered from error summaries. */
  readonly stderrNoisePatterns?: readonly RegExp[]
  /** Whether the backend supports sessionless `session/options` catalog discovery. */
  readonly supportsSessionOptions?: (agentInfo?: { readonly name: string; readonly version: string }) => boolean
}

export interface AssistantTextNormalizerContext {
  /** Active session working directory (including checked-out Git worktree root). */
  readonly cwd: string
  /** File paths observed from ACP tool calls in this session (live reader). */
  readonly observedPaths?: () => readonly string[]
}

/** Stateful streaming text transformer applied to assistant text blocks. */
export interface AssistantTextNormalizer {
  /** Consume the next text delta and return the normalized chunk ready to emit. */
  push(chunk: string): string
  /** Flush any buffered trailing fragment at the end of a text block. */
  flush(): string
}

/** Context supplied to an optional bounded out-of-band backend quota probe. */
export interface QuotaProbeContext {
  readonly backendId: string
  readonly command: string
  readonly resolvedPath?: string
  readonly version?: string
  readonly env: Readonly<Record<string, string>>
  readonly cwd: string
  readonly spawner: AcpProcessSpawner
  readonly signal: AbortSignal
  readonly logger?: AcpLogger
}

/** Pure background-task lifecycle directive emitted by a dialect for ACP v1 tool calls. */
export type DialectBackgroundDirective =
  | {
      readonly action: 'started'
      readonly taskId: string
      readonly kind: 'terminal' | 'tool_call'
      readonly label: string
      readonly cwd?: string
      readonly isDaemon?: boolean
      readonly logFilePath?: string
      readonly initialOutput?: string
    }
  | {
      readonly action: 'updated'
      readonly taskId: string
      readonly label?: string
      readonly progress?: string
      readonly output?: string
    }
  | {
      readonly action: 'settled'
      readonly taskId: string
      readonly status: 'completed' | 'killed' | 'failed'
      readonly detail?: string
    }
  | {
      readonly action: 'reconcile_active'
      readonly activeTaskIds: readonly string[]
    }

export interface BackendDialect {
  readonly id: string
  /** Short command prefix used for conflict-free slash-command aliases (e.g. `agy`, `claude`). */
  readonly slashPrefix?: string
  /** Static baseline slash commands seeded before the first CLI spawn (replaced once cached/live commands arrive). */
  readonly staticCommands?: readonly AcpAvailableCommand[]
  /** Match by configured backend id or negotiated `initialize.agentInfo`. */
  matches(context: DialectMatchContext): boolean
  readonly quirks?: BackendQuirks
  /** Companion free-form text field folding rule for elicitation forms. */
  readonly companionFieldRule?: CompanionFieldRule
  /** Optional vendor-specific tool-call normalization hook. */
  normalizeToolCall?(raw: Record<string, unknown>, base: AcpToolDetails): AcpToolDetails
  /**
   * Optional vendor-specific step/checklist extractor for backends that emit
   * checklists through tool calls (`update_steps`, `TodoWrite`, `todowrite`,
   * `update_plan`) instead of native ACP `plan` session updates.
   */
  extractPlanFromToolCall?(input: {
    readonly title: string
    readonly kind?: string
    readonly rawInput?: unknown
    readonly text?: string
  }): readonly CanonicalPlanStep[] | undefined
  /**
   * Optional pure observer mapping ACP v1 background tool calls (`run_command`,
   * `schedule`, `manage_task`, `Bash`, `TaskStop`, …) into `ctx.jobs` directives.
   */
  observeBackgroundTool?(input: {
    readonly phase: 'start' | 'settled'
    readonly callId: string
    readonly title: string
    readonly kind?: string
    readonly rawInput?: unknown
    readonly text?: string
    readonly rawOutput?: unknown
    readonly status?: AcpToolUpdateStatus
  }): readonly DialectBackgroundDirective[] | undefined
  /**
   * Optional vendor-specific session option normalization hook.
   * Runs after generic ACP `configOptions`/`modes`/`models` parsing so a dialect
   * can annotate or enrich advertised option metadata without altering wire IDs.
   */
  normalizeSessionOptions?(options: readonly AcpSessionOption[]): readonly AcpSessionOption[]
  /**
   * Optional vendor-specific explanation when a standard ACP option category
   * (such as `thought_level`) is unavailable for the current session state.
   */
  describeUnavailableOption?(
    category: 'model' | 'mode' | 'thought_level',
    options: readonly AcpSessionOption[],
  ): string | undefined
  /** Optional vendor-specific error hint enrichment. */
  classifyError?(error: { readonly code?: number; readonly message: string; readonly stderrTail?: string }): {
    readonly hint?: string
    readonly retryable?: boolean
  } | undefined
  /**
   * Detect an in-band executor error banner emitted right before `end_turn`
   * (e.g. `agy acp` emitting `⚠ NOT_FOUND (code 404): Requested entity was not found.`).
   */
  detectTurnError?(lastTextChunk: string): {
    readonly code: string
    readonly message: string
    readonly hint?: string
    readonly retryable?: boolean
  } | undefined
  /**
   * Optional streaming normalizer for assistant text blocks (e.g. rewriting
   * Antigravity `file://` and worktree document links into DSH-clickable links).
   */
  createAssistantTextNormalizer?(context: AssistantTextNormalizerContext): AssistantTextNormalizer | undefined
  /**
   * Optional parser extracting normalized quota pools/meters from vendor-specific
   * `usage_update._meta` payloads (e.g. Claude `_meta["_claude/rateLimit"]`).
   */
  extractQuotaFromUsageMeta?(meta: Readonly<Record<string, unknown>>): AcpQuotaSnapshot | undefined
  /**
   * Optional bounded local or official-CLI quota probe invoked when the backend
   * does not advertise ACP `quota/status`. Must never access system Keychains or
   * call undocumented remote OAuth endpoints.
   */
  probeQuota?(context: QuotaProbeContext): Promise<AcpQuotaSnapshot | undefined>
}

export interface PlatformProbeCandidates {
  readonly darwin?: readonly string[]
  readonly linux?: readonly string[]
  readonly win32?: readonly string[]
}

export interface BackendDescriptor {
  readonly id: string
  readonly aliases?: readonly string[]
  readonly label: string
  readonly command: string
  readonly args: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  /** Environment overrides applied only when ACP v1 mode is forced (`experimentalAcpV2: false`). */
  readonly v1Env?: Readonly<Record<string, string>>
  readonly icon: string
  readonly authHint: string
  readonly setup: BackendSetup
  readonly resumeStrategy: ResumeStrategy
  readonly startupTimeoutMs?: number
  readonly sessionSetupTimeoutMs?: number
  readonly promptTimeoutMs?: number
  /** Extra absolute/home-relative binary paths checked when the host PATH misses the CLI. */
  readonly probeCandidates?: PlatformProbeCandidates
  readonly dialect?: BackendDialect
}
