/**
 * Host plugin configuration: schemastery schema + defensive normalization.
 *
 * Supports two resolution modes:
 * - `includeBuiltins: true` (default in Settings & `cordis.patch.yml`): starts
 *   from all built-in backend descriptors and applies field-level partial
 *   overrides (including `enabled: false` to disable one built-in) plus custom
 *   backends, eliminating the "whole-dict overwrite" trap.
 * - Explicit mode (`includeBuiltins` omitted/false in raw calls): resolves only
 *   the entries declared in `backends` while still inheriting missing metadata
 *   from built-in descriptors.
 */
import z from '@deepseek-ai/schemastery'
import { BUILTIN_BACKENDS } from './acp/presets'
import { BUILTIN_DESCRIPTORS, findBuiltinDescriptor } from './backends/registry'
import type { PlatformProbeCandidates } from './backends/types'
import { defaultAuthHint, docsUrlOf, installHintOf } from './backend-guidance'
import type { BackendSetup } from './backend-guidance'
import type { BackendSpec } from './acp/types'
import { BridgeError } from './errors'

export type SidebarIconPlacement = 'leading' | 'trailing'

/** One ACP agent backend. */
export interface BackendConfig {
  /** Enable this backend (default true). Disabled backends register nothing. */
  enabled?: boolean
  /** Display label for the preset picker and the sidebar tooltip. */
  label?: string
  /** Executable path or bare PATH name (`which codex-acp`). Optional when overriding a built-in backend. */
  command?: string
  /** Arguments; never shell-interpreted. */
  args?: readonly string[]
  /** Explicit environment overrides merged onto the host's scrubbed base. */
  env?: Readonly<Record<string, string>>
  /** Client icon key: `codex`, `claude`, `antigravity`, `opencode`, or `generic`. */
  icon?: string
  /** Preset id override; defaults to `acp-<backend-id>`. */
  presetId?: string
  /** Dialect override (`auto`, `codex`, `claude-code`, `antigravity`, `opencode`, `generic`). */
  dialect?: string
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
  /** Install command(s) shown when the executable cannot be resolved. */
  installHint?: string
  /** Documentation URL shown in status and diagnostics. */
  docsUrl?: string
}

/** A value that Cordis may wrap in a live `Volatile<T>` reference. */
export type MaybeVolatile<T> = T | { get(): T }

function unwrapVolatile<T>(value: MaybeVolatile<T> | undefined): T | undefined {
  if (typeof value === 'object' && value !== null && 'get' in value && typeof value.get === 'function') {
    return value.get()
  }
  return value as T | undefined
}

/** Plugin configuration. */
export interface BridgeConfig {
  /** Automatically include all built-in backends and merge overrides on top (Schemastery default true). */
  includeBuiltins?: MaybeVolatile<boolean | undefined>
  /** Backends keyed by backend id (`codex`, `claude-code`, `antigravity`, `opencode`, …). */
  backends?: MaybeVolatile<Readonly<Record<string, BackendConfig>> | undefined>
  /** Register one agent preset per runnable backend (default true). */
  registerPresets?: MaybeVolatile<boolean | undefined>
  /** Register active ACP backend slash commands (e.g. /grill-me) into that session's "/" menu without colliding with DSH built-ins (default true). */
  registerBackendCommands?: MaybeVolatile<boolean | undefined>
  /** Sidebar icon placement: `leading` (before title when idle) or `trailing` (after timestamp). */
  sidebarIconPlacement?: MaybeVolatile<SidebarIconPlacement | 'auto' | undefined>
  /** Allow one-shot non-interactive login shell PATH probing if well-known directories miss the CLI. */
  shellPathProbe?: MaybeVolatile<boolean | undefined>
  /** Inherit active macOS system proxy (`scutil --proxy`) when host and backend env omit HTTP(S)_PROXY (default true). */
  systemProxyFallback?: MaybeVolatile<boolean | undefined>
  /** Upper bound of concurrently live ACP CLI processes (default 4). */
  maxConcurrentSessions?: MaybeVolatile<number | undefined>
  /** Persistent catalog cache TTL in ms (default 86400000 = 24h; 0 disables persistent cache). */
  catalogCacheTtlMs?: MaybeVolatile<number | undefined>
  /** Enable experimental ACP v2 protocol negotiation with automatic v1 fallback (default true). */
  experimentalAcpV2?: MaybeVolatile<boolean | undefined>
  /** Verbose diagnostics (default false). */
  debug?: MaybeVolatile<boolean | undefined>
}

const DEFAULT_CATALOG_CACHE_TTL_MS = 24 * 60 * 60 * 1000
const MAX_CATALOG_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000

/** Schemastery schema exported as the plugin `Config` (volatile fields live-edit in DSH Plugin Settings). */
export const Config = z.object({
  includeBuiltins: z.boolean().default(true).volatile()
    .description('Automatically include built-in backends (Codex, Claude Code, Antigravity, OpenCode) and merge per-backend overrides.'),
  backends: z.dict(z.object({
    enabled: z.boolean().default(true).description('Enable this backend and list its preset.'),
    label: z.string().description('Display name in the preset picker and sidebar.'),
    command: z.string().description('Executable or absolute path (`which <command>`). Optional when overriding a built-in backend.'),
    args: z.array(z.string()).description('Arguments passed to the CLI; never shell-interpreted.'),
    env: z.dict(z.string()).default({})
      .description('Explicit environment overrides. API keys must be set here because DSH scrubs inherited credentials.'),
    icon: z.string().description('Sidebar icon key: codex, claude, antigravity, opencode, or generic.'),
    presetId: z.string().description('Global preset id; defaults to acp-<backend-id>.'),
    dialect: z.string().description('Optional dialect override (auto, codex, claude-code, antigravity, opencode, generic).'),
    startupTimeoutMs: z.natural().min(1).description('ACP initialize handshake timeout in milliseconds.'),
    sessionSetupTimeoutMs: z.natural().min(1).description('session/new, session/resume, and session/load timeout in milliseconds.'),
    promptTimeoutMs: z.natural().max(2_147_483_647)
      .description('Maximum time without a session update while the backend works; 0 disables the inactivity timeout.'),
    cancelGraceMs: z.natural().min(1).description('Grace period for session/cancel before the process is recycled.'),
    idleTimeoutMs: z.natural().min(1).description('Idle process recycle time in milliseconds.'),
    resume: z.union(['auto', 'never'] as const).default('auto').description('Resume the ACP context when the backend supports it.'),
    resumeStrategy: z.union(['resume-or-load-drop-replay', 'resume-only'] as const)
      .description('Use session/resume, session/load with suppressed replay, or resume only.'),
    authMethodId: z.string().description('Optional ACP auth method id called with authenticate after initialize.'),
    authHint: z.string().description('Actionable sign-in hint included in ACP_AUTH_REQUIRED errors and status.'),
    installHint: z.string().description('Install command(s) shown when the executable cannot be resolved.'),
    docsUrl: z.string().description('Official backend documentation URL.'),
  })).default({}).volatile().description('ACP backend overrides (when includeBuiltins is true) or full backend definitions keyed by id.'),
  registerPresets: z.boolean().default(true).volatile().description('Register one ACP identity preset per enabled backend.'),
  registerBackendCommands: z.boolean().default(true).volatile()
    .description('Register active ACP backend slash commands (such as /grill-me) into that session\'s "/" menu without conflicting with DSH built-in commands.'),
  sidebarIconPlacement: z.union(['leading', 'trailing', 'auto'] as const).default('trailing').volatile()
    .description('Sidebar session row icon placement: leading (before title when idle) or trailing (after time).'),
  shellPathProbe: z.boolean().default(false).volatile()
    .description('Probe login shell PATH once when Desktop GUI PATH and standard directories cannot find a CLI.'),
  systemProxyFallback: z.boolean().default(true).volatile()
    .description('Inherit active macOS system proxy settings (scutil --proxy) for spawned ACP CLIs when HTTP_PROXY/HTTPS_PROXY are unset in the host environment.'),
  maxConcurrentSessions: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(4).volatile()
    .description('Maximum concurrently live ACP CLI processes.'),
  catalogCacheTtlMs: z.number().step(1).min(0).max(MAX_CATALOG_CACHE_TTL_MS).default(DEFAULT_CATALOG_CACHE_TTL_MS).volatile()
    .description('Persistent model/mode catalog cache TTL in milliseconds (0 disables persistent catalog caching).'),
  experimentalAcpV2: z.boolean().default(true).volatile()
    .description('Enable experimental ACP v2 protocol negotiation (automatically falls back to ACP v1 for v1-only CLIs) and DSH background job integration.'),
  debug: z.boolean().default(false).volatile().description('Enable verbose ACP protocol and lifecycle logs.'),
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
  readonly dialect?: string
  readonly probeCandidates?: PlatformProbeCandidates
  readonly startupTimeoutMs: number | undefined
  readonly sessionSetupTimeoutMs: number | undefined
  readonly promptTimeoutMs: number | undefined
  readonly cancelGraceMs: number | undefined
  readonly idleTimeoutMs: number
  readonly resume: 'auto' | 'never'
  readonly resumeStrategy: 'resume-or-load-drop-replay' | 'resume-only'
  readonly authMethodId: string | undefined
  readonly authHint: string | undefined
  readonly setup?: BackendSetup
  readonly installHint?: string
  readonly docsUrl?: string
}

/** Fully normalized plugin configuration. */
export interface ResolvedConfig {
  readonly includeBuiltins: boolean
  readonly backends: readonly ResolvedBackend[]
  readonly registerPresets: boolean
  readonly registerBackendCommands: boolean
  readonly sidebarIconPlacement: SidebarIconPlacement
  readonly shellPathProbe: boolean
  readonly systemProxyFallback: boolean
  readonly maxConcurrentSessions: number
  readonly catalogCacheTtlMs: number
  readonly experimentalAcpV2: boolean
  readonly debug: boolean
}

const BACKEND_ID_PATTERN = /^[a-z0-9-]+$/

/** Validate and normalize a (possibly parsed) plugin config. @throws BridgeError ACP_CONFIG_INVALID */
export function resolveConfig(config: BridgeConfig | undefined): ResolvedConfig {
  const includeBuiltins = unwrapVolatile(config?.includeBuiltins) === true
  const experimentalAcpV2 = unwrapVolatile(config?.experimentalAcpV2) !== false
  const rawBackends = unwrapVolatile(config?.backends) ?? {}
  const entries = new Map<string, BackendConfig>()

  if (includeBuiltins) {
    for (const descriptor of BUILTIN_DESCRIPTORS) {
      entries.set(descriptor.id, {})
    }
    for (const [id, raw] of Object.entries(rawBackends)) {
      if (!BACKEND_ID_PATTERN.test(id)) {
        throw new BridgeError('ACP_CONFIG_INVALID', `backend id "${id}" must match ${BACKEND_ID_PATTERN.source}`)
      }
      const matched = BUILTIN_BACKENDS[id] ?? findBuiltinDescriptor(id)
      const targetId = matched !== undefined && (id === matched.id || !Object.hasOwn(rawBackends, matched.id))
        ? matched.id
        : id
      const prev = entries.get(targetId)
      entries.set(targetId, prev === undefined ? raw : { ...prev, ...raw })
    }
  } else {
    for (const [id, raw] of Object.entries(rawBackends)) {
      entries.set(id, raw)
    }
  }

  const backends: ResolvedBackend[] = []
  const presetIds = new Set<string>()
  const diagnostics: string[] = []

  for (const [id, raw] of entries.entries()) {
    if (!BACKEND_ID_PATTERN.test(id)) {
      throw new BridgeError('ACP_CONFIG_INVALID', `backend id "${id}" must match ${BACKEND_ID_PATTERN.source}`)
    }
    const builtin = BUILTIN_BACKENDS[id] ?? findBuiltinDescriptor(id)
    const command = raw.command !== undefined
      ? (typeof raw.command === 'string' ? raw.command.trim() : '')
      : (builtin !== undefined ? builtin.command : '')
    if (command === '') {
      throw new BridgeError('ACP_CONFIG_INVALID', `backend "${id}" must configure a non-empty command`)
    }
    if (raw.enabled === false) continue
    const args = Array.isArray(raw.args) ? raw.args : builtin?.args ?? []
    if (args.some(argument => typeof argument !== 'string')) {
      throw new BridgeError('ACP_CONFIG_INVALID', `backend "${id}" args must be strings`)
    }
    const env: Record<string, string> = {
      ...(includeBuiltins && builtin?.env !== undefined ? builtin.env : {}),
      ...(includeBuiltins && !experimentalAcpV2 && builtin?.v1Env !== undefined ? builtin.v1Env : {}),
    }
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
    const resolvedLabel = label === '' ? builtin?.label ?? id : label
    const guidance = { id, label: resolvedLabel, command, setup: builtin?.setup, installHint: raw.installHint, docsUrl: raw.docsUrl }
    const installHint = installHintOf(guidance)
    const docsUrl = docsUrlOf(guidance)
    const resolved: ResolvedBackend = {
      id,
      label: resolvedLabel,
      command,
      args,
      env,
      icon: raw.icon ?? builtin?.icon ?? id,
      presetId,
      ...(raw.dialect === undefined || raw.dialect.trim() === '' ? {} : { dialect: raw.dialect.trim() }),
      ...(builtin?.probeCandidates === undefined ? {} : { probeCandidates: builtin.probeCandidates }),
      startupTimeoutMs: raw.startupTimeoutMs ?? builtin?.startupTimeoutMs,
      sessionSetupTimeoutMs: raw.sessionSetupTimeoutMs ?? builtin?.sessionSetupTimeoutMs,
      promptTimeoutMs: raw.promptTimeoutMs ?? builtin?.promptTimeoutMs,
      cancelGraceMs: raw.cancelGraceMs,
      idleTimeoutMs: raw.idleTimeoutMs ?? 600_000,
      resume: raw.resume ?? 'auto',
      resumeStrategy: raw.resumeStrategy ?? builtin?.resumeStrategy ?? 'resume-or-load-drop-replay',
      authMethodId: raw.authMethodId,
      authHint: raw.authHint ?? builtin?.authHint ?? defaultAuthHint(builtin?.setup),
      ...builtin?.setup === undefined ? {} : { setup: builtin.setup },
      ...installHint === undefined ? {} : { installHint },
      ...docsUrl === undefined ? {} : { docsUrl },
    }
    backends.push(resolved)
  }

  const maxConcurrentSessions = unwrapVolatile(config?.maxConcurrentSessions) ?? 4
  if (!Number.isSafeInteger(maxConcurrentSessions) || maxConcurrentSessions <= 0) {
    throw new BridgeError('ACP_CONFIG_INVALID', 'maxConcurrentSessions must be a positive integer')
  }

  const catalogCacheTtlMs = unwrapVolatile(config?.catalogCacheTtlMs) ?? DEFAULT_CATALOG_CACHE_TTL_MS
  if (!Number.isSafeInteger(catalogCacheTtlMs) || catalogCacheTtlMs < 0) {
    throw new BridgeError('ACP_CONFIG_INVALID', 'catalogCacheTtlMs must be a non-negative integer')
  }

  const sidebarIconPlacement: SidebarIconPlacement = unwrapVolatile(config?.sidebarIconPlacement) === 'leading' ? 'leading' : 'trailing'

  return {
    includeBuiltins,
    backends,
    registerPresets: unwrapVolatile(config?.registerPresets) !== false,
    registerBackendCommands: unwrapVolatile(config?.registerBackendCommands) !== false,
    sidebarIconPlacement,
    shellPathProbe: unwrapVolatile(config?.shellPathProbe) === true,
    systemProxyFallback: unwrapVolatile(config?.systemProxyFallback) !== false,
    maxConcurrentSessions,
    catalogCacheTtlMs,
    experimentalAcpV2,
    debug: unwrapVolatile(config?.debug) === true,
  }
}

/** Human-readable summary for the plugin's warning when no backend is enabled. */
export function describeEmptyBackends(): string {
  return 'no ACP backend is enabled; the acp provider and its presets stay unavailable until one is configured'
}

/** Map a resolved plugin backend to the ACP client's launch/diagnostic spec. */
export function toBackendSpec(
  backend: ResolvedBackend,
  options?: { readonly experimentalAcpV2?: boolean },
): BackendSpec {
  return {
    id: backend.id,
    label: backend.label,
    command: backend.command,
    args: backend.args,
    ...Object.keys(backend.env).length === 0 ? {} : { env: backend.env },
    ...options?.experimentalAcpV2 === undefined ? {} : { experimentalAcpV2: options.experimentalAcpV2 },
    ...backend.dialect === undefined ? {} : { dialect: backend.dialect },
    ...backend.authMethodId === undefined ? {} : { authMethodId: backend.authMethodId },
    ...backend.authHint === undefined ? {} : { authHint: backend.authHint },
    ...backend.installHint === undefined ? {} : { installHint: backend.installHint },
    ...backend.docsUrl === undefined ? {} : { docsUrl: backend.docsUrl },
    ...backend.startupTimeoutMs === undefined ? {} : { startupTimeoutMs: backend.startupTimeoutMs },
    ...backend.sessionSetupTimeoutMs === undefined ? {} : { sessionSetupTimeoutMs: backend.sessionSetupTimeoutMs },
    ...backend.promptTimeoutMs === undefined ? {} : { promptTimeoutMs: backend.promptTimeoutMs },
    ...backend.cancelGraceMs === undefined ? {} : { cancelGraceMs: backend.cancelGraceMs },
    resume: backend.resume,
    resumeStrategy: backend.resumeStrategy,
  }
}
