/**
 * Canonical backend setup metadata and user-facing guidance.
 *
 * One table drives the preset description, the model-picker description, the
 * missing-executable / auth-required errors, `/acp-status`, and the Settings
 * status row. Keeping the commands here prevents per-surface drift (notably the
 * historical `claude login` hint, which is not a Claude Code command).
 *
 * The module deliberately depends on no Host or ACP package: it is imported by
 * the config resolver, the ACP preset templates, the bridge, and the status
 * remote.
 */

import type { ExecutableSource } from './backends/executable-resolver'
import { formatPresetDescription } from './shared/preset-descriptions'
import type { AcpQuotaSnapshot, AcpSessionCost } from './shared/quota-model'
import { formatQuotaMeterLine, formatSessionCost } from './shared/quota-model'

/** Install, sign-in, verification, and documentation facts for one backend. */
export interface BackendSetup {
  /** Install commands, most preferred first. */
  readonly install: readonly string[]
  /** Sign-in commands, most preferred first. */
  readonly login: readonly string[]
  /** Environment variables accepted instead of an interactive login. */
  readonly env: readonly string[]
  /** Commands that verify the install/sign-in state. */
  readonly verify: readonly string[]
  /** Official documentation URL. */
  readonly docs?: string
  /** Extra caveat rendered by the setup guide and status output. */
  readonly note?: string
}

/** Result of resolving one backend's executable. */
export type BackendReadinessStatus = 'unknown' | 'ready' | 'missing' | 'error'

export interface BackendReadiness {
  readonly status: BackendReadinessStatus
  /** Absolute executable path reported by the Host resolver. */
  readonly resolvedPath?: string
  /** Where the executable was resolved (`explicit`, `host-path`, `well-known`, `shell-path`). */
  readonly source?: ExecutableSource
  /** Binary identity fingerprint (`resolvedPath:mtimeMs:size`) for catalog cache invalidation. */
  readonly fingerprint?: string
  /** Resolution or handshake failure, when known. */
  readonly error?: string
  /** Unix epoch milliseconds of the last probe. */
  readonly checkedAt: number
}

/** Authentication state reported by the optional ACP auth-status RFD. */
export type BackendAuthState = 'authenticated' | 'unauthenticated' | 'not_required' | 'unknown'

export interface BackendAuthAccount {
  readonly label: string
  readonly description?: string
  readonly active?: boolean
}

export interface BackendAuthStatus {
  readonly state: BackendAuthState
  readonly accounts?: readonly BackendAuthAccount[]
  readonly checkedAt: number
  readonly source: 'initialize' | 'probe' | 'update'
}

/** Minimal backend shape the guidance functions need. */
export interface GuidanceBackend {
  readonly id: string
  readonly label: string
  readonly command: string
  readonly setup?: BackendSetup
  readonly installHint?: string
  readonly docsUrl?: string
  readonly authHint?: string
}

/** One backend as the status surfaces render it. */
export interface BackendStatusView {
  readonly id: string
  readonly label: string
  readonly command: string
  readonly readiness: BackendReadiness
  readonly install: readonly string[]
  readonly login: readonly string[]
  readonly env: readonly string[]
  readonly verify: readonly string[]
  readonly docs?: string
  readonly note?: string
  readonly authHint?: string
  readonly auth?: BackendAuthStatus
  readonly version?: string
  readonly quota?: AcpQuotaSnapshot
}

export interface BackendStatusSnapshot {
  readonly checkedAt: number
  readonly sidebarIconPlacement?: 'leading' | 'trailing'
  readonly backends: readonly BackendStatusView[]
}

/** Resolve the executable-probe face without importing the Host package. */
export interface ExecutableProbeLike {
  resolveExecutable(
    command: string,
    env?: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ): Promise<string>
}

function quote(command: string): string {
  return `\`${command}\``
}

function code(text: string): string {
  return text.startsWith('`') ? text : quote(text)
}

function joinCommands(commands: readonly string[], separator: string): string {
  return commands.map(quote).join(separator)
}

/** Build the default actionable sign-in hint from a setup table. */
export function defaultAuthHint(setup: BackendSetup | undefined): string | undefined {
  if (setup === undefined) return undefined
  const login = setup.login.length === 0
    ? undefined
    : `Run ${joinCommands(setup.login, ' or ')}`
  const env = setup.env.length === 0
    ? undefined
    : `set ${setup.env.map(name => `\`${name}\``).join(' / ')} in the backend env`
  if (login !== undefined && env !== undefined) return `${login}, or ${env}.`
  if (login !== undefined) return `${login}.`
  if (env !== undefined) return `Set ${setup.env.map(name => `\`${name}\``).join(' / ')} in the backend env.`
  return undefined
}

/** Install command(s) for a configured backend, built-in or custom. */
export function installHintOf(backend: GuidanceBackend): string | undefined {
  const explicit = backend.installHint?.trim()
  if (explicit !== undefined && explicit !== '') return explicit
  const commands = backend.setup?.install ?? []
  if (commands.length === 0) return undefined
  return joinCommands(commands, ' or ')
}

/** Documentation URL for a configured backend. */
export function docsUrlOf(backend: GuidanceBackend): string | undefined {
  return backend.docsUrl ?? backend.setup?.docs
}

function installSentence(backend: GuidanceBackend): string {
  const hint = installHintOf(backend)
  return hint === undefined ? 'Install the CLI and make sure it is on PATH.' : `Install it with ${hint}.`
}

function signInSentence(backend: GuidanceBackend): string {
  return backend.authHint ?? defaultAuthHint(backend.setup) ?? 'Sign in with the backend CLI first.'
}

/** One concise localized sentence for the New Session preset picker. */
export function presetDescription(
  backend: GuidanceBackend,
  readiness: BackendReadiness | undefined,
  locale?: string,
): string {
  return formatPresetDescription(backend, readiness?.status, locale)
}

/** Model-picker description; readiness is part of discovery before selection. */
export function modelDescription(backend: GuidanceBackend, readiness: BackendReadiness | undefined): string {
  const base = `External ACP agent CLI (${backend.command})`
  if (readiness?.status === 'missing') return `${base} — not installed; run /acp-status`
  if (readiness?.status === 'error') return `${base} — startup failed; run /acp-status`
  return base
}

/** Actionable ACP_BINARY_NOT_FOUND message. */
export function missingExecutableMessage(backend: GuidanceBackend, cause?: unknown): string {
  const reason = cause === undefined ? '' : ` (${errorMessage(cause)})`
  const docs = docsUrlOf(backend)
  return `${backend.label}: cannot find executable "${backend.command}"${reason}. `
    + `${installSentence(backend)} Or set \`backends.${backend.id}.command\` to an absolute path `
    + `(\`which ${backend.command}\`). ${signInSentence(backend)}`
    + (docs === undefined ? '' : ` Docs: ${docs}`)
}

/** Startup warning for an enabled backend whose CLI cannot be resolved. */
export function backendMissingWarning(backend: GuidanceBackend, readiness: BackendReadiness): string {
  return `acp-bridge: backend ${backend.id} is enabled but "${backend.command}" cannot be resolved`
    + (readiness.error === undefined ? '' : ` (${readiness.error})`)
    + `; its preset is still listed so the New Session picker can show it. ${installSentence(backend)} `
    + 'Run /acp-status for every backend and its sign-in command.'
}

/** Build the immutable status view for one backend. */
export function statusView(
  backend: GuidanceBackend,
  readiness: BackendReadiness | undefined,
  auth?: BackendAuthStatus,
  version?: string,
  quota?: AcpQuotaSnapshot,
): BackendStatusView {
  const setup = backend.setup
  return {
    id: backend.id,
    label: backend.label,
    command: backend.command,
    readiness: readiness ?? { status: 'unknown', checkedAt: Date.now() },
    install: setup?.install ?? (backend.installHint === undefined ? [] : [backend.installHint]),
    login: setup?.login ?? [],
    env: setup?.env ?? [],
    verify: setup?.verify ?? [],
    ...docsUrlOf(backend) === undefined ? {} : { docs: docsUrlOf(backend) },
    ...setup?.note === undefined ? {} : { note: setup.note },
    ...backend.authHint === undefined ? {} : { authHint: backend.authHint },
    ...auth === undefined ? {} : { auth },
    ...version === undefined ? {} : { version },
    ...quota === undefined ? {} : { quota },
  }
}

/** Human-readable summary counts for the Settings row. */
export function summarizeStatus(snapshot: BackendStatusSnapshot): {
  readonly total: number
  readonly ready: number
  readonly missing: number
  readonly failed: number
  readonly needsLogin: number
} {
  let ready = 0
  let missing = 0
  let failed = 0
  let needsLogin = 0
  for (const backend of snapshot.backends) {
    if (backend.readiness.status === 'ready') ready += 1
    else if (backend.readiness.status === 'missing') missing += 1
    else if (backend.readiness.status === 'error') failed += 1
    if (backend.auth?.state === 'unauthenticated') needsLogin += 1
  }
  return { total: snapshot.backends.length, ready, missing, failed, needsLogin }
}

function readinessSymbol(status: BackendReadinessStatus): string {
  if (status === 'ready') return '✓'
  if (status === 'missing') return '✗'
  if (status === 'error') return '!'
  return '?'
}

function authLine(auth: BackendAuthStatus | undefined): string | undefined {
  if (auth === undefined) return undefined
  const accounts = auth.accounts?.filter(account => account.active !== false).map(account => account.label).join(', ')
  const suffix = accounts === undefined || accounts === '' ? '' : ` (${accounts})`
  return `auth: ${auth.state}${suffix}`
}

function quotaLines(quota: AcpQuotaSnapshot | undefined, nowMs = Date.now()): string[] {
  if (quota === undefined) return []
  const multiPool = quota.pools.length > 1
  const items: string[] = []
  for (const pool of quota.pools) {
    for (const meter of pool.meters) {
      items.push(formatQuotaMeterLine(pool, meter, { multiPool, nowMs }))
    }
  }
  if (items.length > 0) return [`  quota: ${items.join(' · ')}`]
  if (quota.note !== undefined && quota.note.trim() !== '') return [`  quota: ${quota.note.trim()}`]
  return []
}

/** Multi-line `/acp-usage` report for one or all backends plus active session metrics. */
export function formatUsageReport(input: {
  readonly backends: readonly BackendStatusView[]
  readonly activeSession?: {
    readonly backendId: string
    readonly backendLabel: string
    readonly contextUsage?: { readonly used: number; readonly size: number }
    readonly sessionCost?: AcpSessionCost
    readonly quota?: AcpQuotaSnapshot
  }
  readonly nowMs?: number
}): string {
  const nowMs = input.nowMs ?? Date.now()
  const lines: string[] = []
  if (input.activeSession !== undefined) {
    const active = input.activeSession
    lines.push(`${active.backendLabel} (${active.backendId}) — session & plan usage`)
    if (active.contextUsage !== undefined) {
      const pct = Math.round((active.contextUsage.used / active.contextUsage.size) * 100)
      lines.push(`  context: ${active.contextUsage.used.toLocaleString('en-US')} / ${active.contextUsage.size.toLocaleString('en-US')} tokens (${String(pct)}%)`)
    }
    const costStr = formatSessionCost(active.sessionCost)
    if (costStr !== undefined) {
      lines.push(`  session cost: ${costStr}`)
    }
    const quota = active.quota
    if (quota !== undefined && quota.pools.length > 0) {
      const multiPool = quota.pools.length > 1
      for (const pool of quota.pools) {
        for (const meter of pool.meters) {
          lines.push(`  quota: ${formatQuotaMeterLine(pool, meter, { multiPool, nowMs })}`)
        }
      }
    } else if (quota?.note !== undefined && quota.note.trim() !== '') {
      lines.push(`  quota: ${quota.note.trim()}`)
    } else {
      lines.push('  quota: not reported by this backend yet (API-key billing or idle before first turn)')
    }
    return lines.join('\n')
  }

  if (input.backends.length === 0) {
    return 'No ACP backends are enabled.'
  }
  lines.push('ACP plan quota & usage')
  for (const backend of input.backends) {
    lines.push('')
    lines.push(`• ${backend.label} (${backend.id})`)
    const qLines = quotaLines(backend.quota, nowMs)
    if (qLines.length > 0) {
      lines.push(...qLines)
    } else if (backend.readiness.status === 'missing') {
      lines.push('  quota: CLI not installed')
    } else {
      lines.push('  quota: no plan quota data available')
    }
  }
  return lines.join('\n')
}

/** Multi-line `/acp-status` output. */
export function formatStatusSnapshot(snapshot: BackendStatusSnapshot): string {
  if (snapshot.backends.length === 0) return 'No ACP backends are enabled. Configure one in the acp-bridge plugin settings.'
  const summary = summarizeStatus(snapshot)
  const lines: string[] = [
    `ACP backends · ${String(summary.ready)}/${String(summary.total)} ready`
      + (summary.missing === 0 ? '' : ` · ${String(summary.missing)} not installed`)
      + (summary.failed === 0 ? '' : ` · ${String(summary.failed)} failed`)
      + (summary.needsLogin === 0 ? '' : ` · ${String(summary.needsLogin)} needs sign-in`),
  ]
  for (const backend of snapshot.backends) {
    const symbol = readinessSymbol(backend.readiness.status)
    const state = backend.readiness.status === 'ready' ? 'ready'
      : backend.readiness.status === 'missing' ? 'not installed'
        : backend.readiness.status === 'error' ? 'startup failed'
          : 'not checked'
    lines.push('')
    lines.push(`${symbol} ${backend.label} (${backend.id}) — ${state}`)
    const path = backend.readiness.resolvedPath
    lines.push(path === undefined || path === backend.command
      ? `  command: ${backend.command}`
      : `  command: ${backend.command} → ${path}`)
    if (backend.version !== undefined) lines.push(`  version: ${backend.version}`)
    if (backend.readiness.status === 'missing' || backend.readiness.status === 'error') {
      if (backend.install.length > 0) {
        lines.push(`  install: ${backend.install.map(code).join(' or ')}`)
      }
      if (backend.readiness.error !== undefined) lines.push(`  error: ${backend.readiness.error}`)
    }
    const signIn = backend.login.length > 0
      ? backend.login.map(code).join(' or ')
      : backend.authHint
    if (signIn !== undefined) lines.push(`  sign-in: ${signIn}`)
    if (backend.env.length > 0) lines.push(`  env: ${backend.env.join(', ')}`)
    const auth = authLine(backend.auth)
    if (auth !== undefined) lines.push(`  ${auth}`)
    lines.push(...quotaLines(backend.quota))
    if (backend.verify.length > 0) lines.push(`  verify: ${backend.verify.map(code).join(' · ')}`)
    if (backend.docs !== undefined) lines.push(`  docs: ${backend.docs}`)
    if (backend.note !== undefined) lines.push(`  note: ${backend.note}`)
  }
  lines.push('')
  lines.push('Run `/acp-status refresh` to re-check executables, or use Settings → General → ACP backends.')
  return lines.join('\n')
}

/** Probe one executable with a bounded timeout. */
export async function probeBackend(
  probe: ExecutableProbeLike | undefined,
  backend: GuidanceBackend,
  options: { readonly timeoutMs?: number; readonly env?: Readonly<Record<string, string>> } = {},
): Promise<BackendReadiness> {
  const checkedAt = Date.now()
  if (probe === undefined) {
    return { status: 'missing', error: 'the Host subprocess service is unavailable', checkedAt }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('probe timed out')), options.timeoutMs ?? 5_000)
  timer.unref?.()
  try {
    const resolvedPath = await probe.resolveExecutable(backend.command, options.env, controller.signal)
    return { status: 'ready', resolvedPath, checkedAt }
  } catch (error) {
    return {
      status: controller.signal.aborted ? 'error' : 'missing',
      error: errorMessage(error),
      checkedAt,
    }
  } finally {
    clearTimeout(timer)
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
