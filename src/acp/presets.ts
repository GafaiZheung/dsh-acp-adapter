/**
 * Built-in backend templates and auth diagnostics.
 *
 * These are the real launch commands verified against each vendor's published
 * package/CLI documentation. They are defaults only: `cordis.patch.yml`
 * (or plugin Config) always wins.
 *
 * | backend       | command             | args    | notes                                         |
 * |---------------|---------------------|---------|-----------------------------------------------|
 * | codex         | `codex-acp`         | `[]`    | bridges `codex app-server`; `CODEX_PATH` optional |
 * | antigravity   | `agy`               | `[acp]` | official ACP v1 server                        |
 * | claude-code   | `claude-agent-acp`  | `[]`    | `CLAUDE_AGENT_ACP_PROTOCOL=v1` locks v1       |
 * | opencode      | `opencode`          | `[acp]` | OpenCode 2.x built-in ACP v1 server           |
 */
import type { BackendSpec, ResumeStrategy } from './types'

export interface BuiltinBackendTemplate {
  readonly id: string
  readonly label: string
  readonly command: string
  readonly args: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly icon: string
  readonly authHint: string
  readonly resumeStrategy: ResumeStrategy
  readonly startupTimeoutMs?: number
  readonly promptTimeoutMs?: number
}

/** Canonical built-in backends, keyed by backend id. */
export const BUILTIN_BACKENDS: Readonly<Record<string, BuiltinBackendTemplate>> = Object.freeze({
  codex: {
    id: 'codex',
    label: 'Codex CLI',
    command: 'codex-acp',
    args: [],
    env: { NO_BROWSER: '1' },
    icon: 'codex',
    authHint: 'Run `codex login` in a terminal, or set CODEX_API_KEY / OPENAI_API_KEY in the backend env.',
    resumeStrategy: 'resume-or-load-drop-replay',
  },
  antigravity: {
    id: 'antigravity',
    label: 'Antigravity',
    command: 'agy',
    args: ['acp'],
    icon: 'antigravity',
    authHint: 'Run `agy` or `agy acp --login` in a terminal, or set GEMINI_API_KEY in the backend env.',
    resumeStrategy: 'resume-or-load-drop-replay',
  },
  'claude-code': {
    id: 'claude-code',
    label: 'Claude Code',
    command: 'claude-agent-acp',
    args: [],
    env: { CLAUDE_AGENT_ACP_PROTOCOL: 'v1' },
    icon: 'claude',
    authHint: 'Run `claude login` in a terminal, or set ANTHROPIC_API_KEY in the backend env.',
    resumeStrategy: 'resume-or-load-drop-replay',
  },
  opencode: {
    id: 'opencode',
    label: 'OpenCode',
    command: 'opencode',
    args: ['acp'],
    icon: 'opencode',
    authHint: 'Run `opencode auth login` in a terminal first.',
    resumeStrategy: 'resume-or-load-drop-replay',
    startupTimeoutMs: 30_000,
  },
})

/** Icon keys the client bundle can draw. */
export const ICON_KEYS = ['codex', 'claude', 'antigravity', 'opencode', 'generic'] as const
export type IconKey = typeof ICON_KEYS[number]

/** Normalize one configured icon key; unknown keys fall back to `generic`. */
export function normalizeIconKey(icon: string | undefined, backendId: string): IconKey {
  const candidate = icon ?? backendId
  if (candidate === 'agy') return 'antigravity'
  return (ICON_KEYS as readonly string[]).includes(candidate) ? candidate as IconKey : 'generic'
}

/**
 * Filter a configured backend environment before it reaches a child process.
 * DSH identity/credentials never leak into an external ACP CLI: `DSH_*` and
 * `DEEPSEEK_*` keys are dropped even when a user configured them. Non-string
 * values are ignored.
 */
export function sanitizeBackendEnv(
  env: Readonly<Record<string, string | undefined>> | undefined,
): Record<string, string> {
  if (env === undefined) return {}
  const sanitized: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue
    const upper = key.toUpperCase()
    if (upper.startsWith('DSH_') || upper.startsWith('DEEPSEEK_')) continue
    sanitized[key] = value
  }
  return sanitized
}

/** Resolve a backend id and its built-in template overlay into a spawnable spec. */
export function resolveBackendSpec(
  backend: Partial<BackendSpec> & { readonly id: string; readonly command: string },
): BackendSpec {
  const builtin = BUILTIN_BACKENDS[backend.id]
  const mergedEnv = { ...builtin?.env, ...backend.env }
  return {
    id: backend.id,
    label: backend.label ?? builtin?.label ?? backend.id,
    command: backend.command,
    args: backend.args ?? builtin?.args ?? [],
    ...Object.keys(mergedEnv).length === 0 ? {} : { env: sanitizeBackendEnv(mergedEnv) },
    ...backend.authMethodId === undefined ? {} : { authMethodId: backend.authMethodId },
    ...backend.authHint === undefined ? (builtin?.authHint === undefined ? {} : { authHint: builtin.authHint }) : { authHint: backend.authHint },
    ...backend.startupTimeoutMs === undefined ? (builtin?.startupTimeoutMs === undefined ? {} : { startupTimeoutMs: builtin.startupTimeoutMs }) : { startupTimeoutMs: backend.startupTimeoutMs },
    ...backend.sessionSetupTimeoutMs === undefined ? {} : { sessionSetupTimeoutMs: backend.sessionSetupTimeoutMs },
    ...backend.promptTimeoutMs === undefined ? (builtin?.promptTimeoutMs === undefined ? {} : { promptTimeoutMs: builtin.promptTimeoutMs }) : { promptTimeoutMs: backend.promptTimeoutMs },
    ...backend.cancelGraceMs === undefined ? {} : { cancelGraceMs: backend.cancelGraceMs },
    ...backend.resolveTimeoutMs === undefined ? {} : { resolveTimeoutMs: backend.resolveTimeoutMs },
    ...backend.closeRpcGraceMs === undefined ? {} : { closeRpcGraceMs: backend.closeRpcGraceMs },
    ...backend.eofExitGraceMs === undefined ? {} : { eofExitGraceMs: backend.eofExitGraceMs },
    ...backend.terminateWaitMs === undefined ? {} : { terminateWaitMs: backend.terminateWaitMs },
    ...backend.resume === undefined ? {} : { resume: backend.resume },
    resumeStrategy: backend.resumeStrategy ?? builtin?.resumeStrategy ?? 'resume-or-load-drop-replay',
  }
}
