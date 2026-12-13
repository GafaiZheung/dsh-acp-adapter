/**
 * Built-in backend templates and auth diagnostics.
 *
 * Re-exported from the single-source-of-truth backend registry under
 * `src/backends/` so existing imports remain stable.
 */
import { BUILTIN_DESCRIPTOR_MAP } from '../backends/builtins/index'
import type { BackendDescriptor } from '../backends/types'
import type { BackendSpec } from './types'

export type BuiltinBackendTemplate = BackendDescriptor

/** Canonical built-in backends, keyed by backend id. */
export const BUILTIN_BACKENDS: Readonly<Record<string, BuiltinBackendTemplate>> = BUILTIN_DESCRIPTOR_MAP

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
  const mergedEnv = {
    ...builtin?.env,
    ...(backend.experimentalAcpV2 === true ? {} : builtin?.v1Env),
    ...backend.env,
  }
  return {
    id: backend.id,
    label: backend.label ?? builtin?.label ?? backend.id,
    command: backend.command,
    args: backend.args ?? builtin?.args ?? [],
    ...Object.keys(mergedEnv).length === 0 ? {} : { env: sanitizeBackendEnv(mergedEnv) },
    ...backend.experimentalAcpV2 === undefined ? {} : { experimentalAcpV2: backend.experimentalAcpV2 },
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
    ...backend.sessionSetupTimeoutMs === undefined ? (builtin?.sessionSetupTimeoutMs === undefined ? {} : { sessionSetupTimeoutMs: builtin.sessionSetupTimeoutMs }) : { sessionSetupTimeoutMs: backend.sessionSetupTimeoutMs },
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
