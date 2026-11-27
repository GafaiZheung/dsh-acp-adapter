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
import { defaultAuthHint } from '../backend-guidance'
import type { BackendSetup } from '../backend-guidance'
import type { BackendSpec, ResumeStrategy } from './types'

export interface BuiltinBackendTemplate {
  readonly id: string
  readonly label: string
  readonly command: string
  readonly args: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly icon: string
  readonly authHint: string
  readonly setup: BackendSetup
  readonly resumeStrategy: ResumeStrategy
  readonly startupTimeoutMs?: number
  readonly promptTimeoutMs?: number
}

const CODEX_SETUP: BackendSetup = {
  install: ['npm install -g @agentclientprotocol/codex-acp'],
  login: ['codex login', 'codex login --device-auth'],
  env: ['CODEX_API_KEY', 'OPENAI_API_KEY'],
  verify: ['codex login status', 'codex-acp --version'],
  docs: 'https://github.com/agentclientprotocol/codex-acp',
  note: 'codex-acp bridges the installed Codex CLI; `codex-acp` is a separate package from `codex`.',
}

const ANTIGRAVITY_SETUP: BackendSetup = {
  install: ['curl -fsSL https://antigravity.google/cli/install.sh | bash'],
  login: ['agy acp --login', 'agy'],
  env: ['GEMINI_API_KEY'],
  verify: ['agy --version', 'agy acp --help'],
  docs: 'https://antigravity.google/docs/cli/acp',
  note: 'The official installer places `agy` in ~/.local/bin; Desktop may need that absolute path.',
}

const CLAUDE_SETUP: BackendSetup = {
  install: ['npm install -g @agentclientprotocol/claude-agent-acp'],
  login: ['claude auth login', 'claude-agent-acp --cli auth login --claudeai'],
  env: ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'],
  verify: ['claude auth status', 'claude-agent-acp --cli auth status --json'],
  docs: 'https://github.com/agentclientprotocol/claude-agent-acp',
  note: 'On macOS the adapter may not reach the Keychain from a GUI process; set CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY in backend env. ANTHROPIC_API_KEY uses API billing; CLAUDE_CODE_OAUTH_TOKEN is an OAuth token.',
}

const OPENCODE_SETUP: BackendSetup = {
  install: ['curl -fsSL https://opencode.ai/v2/install | bash', 'npm install -g @opencode/cli'],
  login: ['opencode auth login'],
  env: [],
  verify: ['opencode auth list', 'opencode --version', 'opencode acp --help'],
  docs: 'https://opencode.ai/docs/',
  note: 'Use OpenCode 2.x (`@opencode/cli`); the old npm package `opencode-ai` installs OpenCode 1.',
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
    authHint: defaultAuthHint(CODEX_SETUP) ?? 'Run `codex login` in a terminal first.',
    setup: CODEX_SETUP,
    resumeStrategy: 'resume-or-load-drop-replay',
  },
  antigravity: {
    id: 'antigravity',
    label: 'Antigravity',
    command: 'agy',
    args: ['acp'],
    icon: 'antigravity',
    authHint: defaultAuthHint(ANTIGRAVITY_SETUP) ?? 'Run `agy acp --login` in a terminal first.',
    setup: ANTIGRAVITY_SETUP,
    resumeStrategy: 'resume-or-load-drop-replay',
  },
  'claude-code': {
    id: 'claude-code',
    label: 'Claude Code',
    command: 'claude-agent-acp',
    args: [],
    env: { CLAUDE_AGENT_ACP_PROTOCOL: 'v1' },
    icon: 'claude',
    authHint: defaultAuthHint(CLAUDE_SETUP) ?? 'Run `claude auth login` in a terminal first.',
    setup: CLAUDE_SETUP,
    resumeStrategy: 'resume-or-load-drop-replay',
  },
  opencode: {
    id: 'opencode',
    label: 'OpenCode',
    command: 'opencode',
    args: ['acp'],
    icon: 'opencode',
    authHint: defaultAuthHint(OPENCODE_SETUP) ?? 'Run `opencode auth login` in a terminal first.',
    setup: OPENCODE_SETUP,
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
    ...backend.installHint === undefined
      ? (builtin?.setup === undefined
          ? {}
          : { installHint: builtin.setup.install.map(command => `\`${command}\``).join(' or ') })
      : { installHint: backend.installHint },
    ...backend.docsUrl === undefined
      ? (builtin?.setup?.docs === undefined ? {} : { docsUrl: builtin.setup.docs })
      : { docsUrl: backend.docsUrl },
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
