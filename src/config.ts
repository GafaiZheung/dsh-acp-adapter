/**
 * Host plugin configuration: schemastery schema + defensive normalization.
 *
 * The schema is what the Cordis Loader validates before `apply`; `resolveConfig`
 * is the plugin's own guard for hand-built configs (tests, `--patch` overlays)
 * and for the invariants the schema cannot express: id shape, preset collisions,
 * and empty-command rejection.
 */
import z from '@deepseek-ai/schemastery'
import { BUILTIN_BACKENDS } from './acp/presets'
import { BridgeError } from './errors'

/** One ACP agent backend. */
export interface BackendConfig {
  /** Enable this backend (default true). Disabled backends register nothing. */
  enabled?: boolean
  /** Display label for the preset picker and the sidebar tooltip. */
  label?: string
  /** Executable path or bare PATH name (`which codex-acp`). */
  command: string
  /** Arguments; never shell-interpreted. */
  args?: string[]
  /** Explicit environment overrides merged onto the host's scrubbed base. */
  env?: Record<string, string>
  /** Client icon key: `codex`, `claude`, `antigravity`, `opencode`, or `generic`. */
  icon?: string
  /** Preset id override; defaults to `acp-<backend-id>`. */
  presetId?: string
  startupTimeoutMs?: number
  sessionSetupTimeoutMs?: number
  /** Maximum time without a session update while the backend is working. Zero disables it. */
  promptTimeoutMs?: number
  cancelGraceMs?: number
  /** Reclaim an idle CLI process after this many ms (default 600000). */
  idleTimeoutMs?: number
  /** `auto` (default) resumes when the CLI supports it; `never` always starts fresh. */
  resume?: 'auto' | 'never'
  resumeStrategy?: 'resume-or-load-drop-replay' | 'resume-only'
  /** Optional ACP auth method id to call `authenticate` with after initialize. */
  authMethodId?: string
  /** Actionable login hint shown with ACP_AUTH_REQUIRED errors. */
  authHint?: string
}

/** Plugin configuration. */
export interface BridgeConfig {
  /** Backends keyed by backend id (`codex`, `claude-code`, `antigravity`, `opencode`, …). */
  backends?: Record<string, BackendConfig>
  /** Register one agent preset per runnable backend (default true). */
  registerPresets?: boolean
  /** Upper bound of concurrently live ACP CLI processes (default 4). */
  maxConcurrentSessions?: number
  /** Verbose diagnostics (default false). */
  debug?: boolean
}

/** Schemastery schema exported as the plugin `Config`. */
export const Config = z.object({
  backends: z.dict(z.object({
    enabled: z.boolean().default(true),
    label: z.string(),
    command: z.string().required(),
    args: z.array(z.string()).default([]),
    env: z.dict(z.string()).default({}),
    icon: z.string(),
    presetId: z.string(),
    startupTimeoutMs: z.natural().min(1),
    sessionSetupTimeoutMs: z.natural().min(1),
    promptTimeoutMs: z.natural().max(2_147_483_647),
    cancelGraceMs: z.natural().min(1),
    idleTimeoutMs: z.natural().min(1),
    resume: z.union(['auto', 'never'] as const).default('auto'),
    resumeStrategy: z.union(['resume-or-load-drop-replay', 'resume-only'] as const),
    authMethodId: z.string(),
    authHint: z.string(),
  })).default({}),
  registerPresets: z.boolean().default(true),
  maxConcurrentSessions: z.natural().min(1).default(4),
  debug: z.boolean().default(false),
})

/** One backend after validation, with every default materialized. */
export interface ResolvedBackend {
  readonly id: string
  readonly label: string
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly icon: string
  readonly presetId: string
  readonly startupTimeoutMs: number | undefined
  readonly sessionSetupTimeoutMs: number | undefined
  readonly promptTimeoutMs: number | undefined
  readonly cancelGraceMs: number | undefined
  readonly idleTimeoutMs: number
  readonly resume: 'auto' | 'never'
  readonly resumeStrategy: 'resume-or-load-drop-replay' | 'resume-only'
  readonly authMethodId: string | undefined
  readonly authHint: string | undefined
}

/** Fully normalized plugin configuration. */
export interface ResolvedConfig {
  readonly backends: readonly ResolvedBackend[]
  readonly registerPresets: boolean
  readonly maxConcurrentSessions: number
  readonly debug: boolean
}

const BACKEND_ID_PATTERN = /^[a-z0-9-]+$/

/** Validate and normalize a (possibly parsed) plugin config. @throws BridgeError ACP_CONFIG_INVALID */
export function resolveConfig(config: BridgeConfig | undefined): ResolvedConfig {
  const rawBackends = config?.backends ?? {}
  const backends: ResolvedBackend[] = []
  const presetIds = new Set<string>()
  const diagnostics: string[] = []

  for (const [id, raw] of Object.entries(rawBackends)) {
    if (!BACKEND_ID_PATTERN.test(id)) {
      throw new BridgeError('ACP_CONFIG_INVALID', `backend id "${id}" must match ${BACKEND_ID_PATTERN.source}`)
    }
    const builtin = BUILTIN_BACKENDS[id]
    const command = typeof raw.command === 'string' ? raw.command.trim() : ''
    if (command === '') {
      throw new BridgeError('ACP_CONFIG_INVALID', `backend "${id}" must configure a non-empty command`)
    }
    if (raw.enabled === false) continue
    const args = Array.isArray(raw.args) ? raw.args : builtin?.args ?? []
    if (args.some(argument => typeof argument !== 'string')) {
      throw new BridgeError('ACP_CONFIG_INVALID', `backend "${id}" args must be strings`)
    }
    const env: Record<string, string> = {}
    for (const [key, value] of Object.entries(raw.env ?? {})) {
      if (typeof value !== 'string') {
        throw new BridgeError('ACP_CONFIG_INVALID', `backend "${id}" env "${key}" must be a string`)
      }
      env[key] = value
    }
    const presetId = raw.presetId ?? `acp-${id}`
    if (presetId.trim() === '') {
      throw new BridgeError('ACP_CONFIG_INVALID', `backend "${id}" has an empty preset id`)
    }
    if (presetIds.has(presetId)) {
      throw new BridgeError('ACP_CONFIG_INVALID', `duplicate preset id "${presetId}" across backends`)
    }
    presetIds.add(presetId)
    for (const [field, value] of Object.entries({
      startupTimeoutMs: raw.startupTimeoutMs,
      sessionSetupTimeoutMs: raw.sessionSetupTimeoutMs,
      cancelGraceMs: raw.cancelGraceMs,
      idleTimeoutMs: raw.idleTimeoutMs,
    })) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
        throw new BridgeError('ACP_CONFIG_INVALID', `backend "${id}" ${field} must be a positive integer`)
      }
    }
    if (raw.promptTimeoutMs !== undefined
      && (!Number.isSafeInteger(raw.promptTimeoutMs) || raw.promptTimeoutMs < 0 || raw.promptTimeoutMs > 2_147_483_647)) {
      throw new BridgeError('ACP_CONFIG_INVALID', `backend "${id}" promptTimeoutMs must be an integer from 0 to 2147483647`)
    }
    const label = raw.label?.trim() ?? ''
    if (label === '') diagnostics.push(`backend "${id}" has no label; using the backend id`)
    backends.push({
      id,
      label: label === '' ? builtin?.label ?? id : label,
      command,
      args,
      env,
      icon: raw.icon ?? builtin?.icon ?? id,
      presetId,
      startupTimeoutMs: raw.startupTimeoutMs ?? builtin?.startupTimeoutMs,
      sessionSetupTimeoutMs: raw.sessionSetupTimeoutMs,
      promptTimeoutMs: raw.promptTimeoutMs ?? builtin?.promptTimeoutMs,
      cancelGraceMs: raw.cancelGraceMs,
      idleTimeoutMs: raw.idleTimeoutMs ?? 600_000,
      resume: raw.resume ?? 'auto',
      resumeStrategy: raw.resumeStrategy ?? builtin?.resumeStrategy ?? 'resume-or-load-drop-replay',
      authMethodId: raw.authMethodId,
      authHint: raw.authHint ?? builtin?.authHint,
    })
  }

  const maxConcurrentSessions = config?.maxConcurrentSessions ?? 4
  if (!Number.isSafeInteger(maxConcurrentSessions) || maxConcurrentSessions <= 0) {
    throw new BridgeError('ACP_CONFIG_INVALID', 'maxConcurrentSessions must be a positive integer')
  }

  return {
    backends,
    registerPresets: config?.registerPresets !== false,
    maxConcurrentSessions,
    debug: config?.debug === true,
  }
}

/** Human-readable summary for the plugin's warning when no backend is enabled. */
export function describeEmptyBackends(): string {
  return 'no ACP backend is enabled; the acp provider and its presets stay unavailable until one is configured'
}
