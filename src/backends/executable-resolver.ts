/**
 * Four-tier executable discovery for Desktop/Web hosts with narrow GUI PATHs.
 *
 * L1: Explicit absolute path → validated directly via host `resolveExecutable`.
 * L2: Bare command name → host `resolveExecutable` (uses ambient scrubbed PATH).
 * L3: Well-known platform directories + backend-declared `probeCandidates`
 *     (Homebrew, ~/.local/bin, pnpm, volta, nvm/fnm, OpenCode.app, etc.).
 * L4: Optional one-shot non-interactive login shell PATH lookup (opt-in via
 *     `shellPathProbe: true`), strictly never used to execute backend CLIs.
 *
 * Also exposes binary fingerprints (`resolvedPath:mtimeMs:size`) so persistent
 * catalog caches automatically invalidate when a CLI is upgraded.
 */
import { accessSync, constants, readdirSync, statSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import type { AcpLogger, AcpProcessSpawner } from '../acp/types'
import type { PlatformProbeCandidates } from './types'

export type ExecutableSource = 'explicit' | 'host-path' | 'well-known' | 'shell-path'

export interface ResolvedExecutableInfo {
  readonly resolvedPath: string
  readonly source: ExecutableSource
  readonly fingerprint: string
  readonly checkedAt: number
}

export interface ExecutableProbeTarget {
  readonly resolveExecutable: AcpProcessSpawner['resolveExecutable']
}

export interface ExecutableResolverOptions {
  readonly probe: ExecutableProbeTarget
  readonly logger?: AcpLogger
  readonly shellPathProbe?: boolean
  readonly platform?: NodeJS.Platform
  readonly homeDir?: string
  readonly extraWellKnownDirs?: readonly string[]
  /** Override candidate lookup for tests. */
  readonly fileExecutable?: (path: string) => boolean
  /** Override shell PATH reader for tests. */
  readonly readLoginShellPath?: (signal?: AbortSignal) => Promise<readonly string[]>
}

const DEFAULT_TIMEOUT_MS = 5_000
const SHELL_PROBE_TIMEOUT_MS = 2_000

export class ExecutableResolver {
  private readonly probe: ExecutableProbeTarget
  private readonly logger: AcpLogger | undefined
  private readonly shellPathProbe: boolean
  private readonly platform: NodeJS.Platform
  private readonly homeDir: string
  private readonly extraDirs: readonly string[]
  private readonly isFileExecutable: (path: string) => boolean
  private readonly readShellDirs: (signal?: AbortSignal) => Promise<readonly string[]>
  private readonly cache = new Map<string, ResolvedExecutableInfo>()
  private loginShellDirsCache: Promise<readonly string[]> | undefined

  constructor(options: ExecutableResolverOptions) {
    this.probe = options.probe
    this.logger = options.logger
    this.shellPathProbe = options.shellPathProbe === true
    this.platform = options.platform ?? process.platform
    this.homeDir = options.homeDir ?? homedir()
    this.extraDirs = options.extraWellKnownDirs ?? []
    this.isFileExecutable = options.fileExecutable ?? defaultIsFileExecutable
    this.readShellDirs = options.readLoginShellPath ?? (signal => probeLoginShellDirs(this.platform, signal))
  }

  /** Read the cached resolution without performing I/O. */
  peek(command: string): ResolvedExecutableInfo | undefined {
    return this.cache.get(command)
  }

  /** Drop cached entries (for a single command or all commands). */
  invalidate(command?: string): void {
    if (command === undefined) {
      this.cache.clear()
      this.loginShellDirsCache = undefined
    } else {
      this.cache.delete(command)
    }
  }

  /** Resolve one command through L1–L4 and cache its canonical path and fingerprint. */
  async resolve(
    command: string,
    options: {
      readonly env?: Readonly<Record<string, string>>
      readonly candidates?: PlatformProbeCandidates
      readonly signal?: AbortSignal
      readonly forceRefresh?: boolean
    } = {},
  ): Promise<ResolvedExecutableInfo> {
    const trimmed = command.trim()
    if (!options.forceRefresh) {
      const cached = this.cache.get(trimmed)
      if (cached !== undefined) return cached
    }

    const explicit = isAbsolute(trimmed)
    const signal = options.signal

    // L1 & L2: Try the host subprocess resolver first.
    let firstError: unknown
    try {
      const resolvedPath = await this.probe.resolveExecutable(trimmed, options.env, signal)
      const info = makeInfo(resolvedPath, explicit ? 'explicit' : 'host-path')
      this.cache.set(trimmed, info)
      return info
    } catch (error) {
      firstError = error
      if (signal?.aborted) throw error
      if (explicit || hasPathSeparator(trimmed)) throw error
    }

    // L3: Well-known platform directories + backend-declared candidates.
    const candidatePaths = this.collectCandidates(trimmed, options.candidates)
    for (const candidate of candidatePaths) {
      signal?.throwIfAborted()
      if (!this.isFileExecutable(candidate)) continue
      try {
        const resolvedPath = await this.probe.resolveExecutable(candidate, options.env, signal)
        if (!this.isFileExecutable(resolvedPath)) continue
        const info = makeInfo(resolvedPath, 'well-known')
        this.cache.set(trimmed, info)
        this.logger?.debug(`acp-bridge: resolved "${trimmed}" via well-known path → ${resolvedPath}`)
        return info
      } catch {
        /* try next candidate */
      }
    }

    // L4: Optional one-shot non-interactive login shell PATH lookup.
    if (this.shellPathProbe) {
      signal?.throwIfAborted()
      const shellDirs = await this.getLoginShellDirs(signal)
      for (const dir of shellDirs) {
        for (const name of executableNames(trimmed, this.platform)) {
          const candidate = join(dir, name)
          if (!this.isFileExecutable(candidate)) continue
          try {
            const resolvedPath = await this.probe.resolveExecutable(candidate, options.env, signal)
            if (!this.isFileExecutable(resolvedPath)) continue
            const info = makeInfo(resolvedPath, 'shell-path')
            this.cache.set(trimmed, info)
            this.logger?.debug(`acp-bridge: resolved "${trimmed}" via login-shell PATH → ${resolvedPath}`)
            return info
          } catch {
            /* try next candidate */
          }
        }
      }
    }

    throw firstError
  }

  /** Wrap a base `AcpProcessSpawner` so `resolveExecutable` uses L1–L4 discovery. */
  wrapSpawner(
    base: AcpProcessSpawner,
    candidatesForCommand?: (command: string) => PlatformProbeCandidates | undefined,
  ): AcpProcessSpawner {
    return {
      resolveExecutable: async (command, env, signal) => {
        const info = await this.resolve(command, {
          env,
          candidates: candidatesForCommand?.(command),
          signal,
        })
        return info.resolvedPath
      },
      spawn: spec => base.spawn(spec),
    }
  }

  private collectCandidates(command: string, backendCandidates?: PlatformProbeCandidates): string[] {
    const paths: string[] = []
    const seen = new Set<string>()
    const add = (path: string) => {
      const expanded = expandHome(path, this.homeDir)
      if (!seen.has(expanded)) {
        seen.add(expanded)
        paths.push(expanded)
      }
    }

    const platformSpecific = this.platform === 'darwin'
      ? backendCandidates?.darwin
      : this.platform === 'win32'
        ? backendCandidates?.win32
        : backendCandidates?.linux
    for (const candidate of platformSpecific ?? []) add(candidate)

    const dirs = [...this.extraDirs, ...wellKnownDirs(this.platform, this.homeDir)]
    const names = executableNames(command, this.platform)
    for (const dir of dirs) {
      for (const name of names) add(join(dir, name))
    }
    return paths
  }

  private getLoginShellDirs(signal?: AbortSignal): Promise<readonly string[]> {
    if (this.loginShellDirsCache === undefined) {
      this.loginShellDirsCache = this.readShellDirs(signal).catch(() => [])
    }
    return this.loginShellDirsCache
  }
}

export function wellKnownDirs(platform: NodeJS.Platform, home: string): string[] {
  const dirs: string[] = []
  if (platform === 'darwin') {
    dirs.push(
      '/opt/homebrew/bin',
      '/usr/local/bin',
      join(home, '.local', 'bin'),
      join(home, 'Library', 'pnpm'),
      join(home, '.volta', 'bin'),
      join(home, '.asdf', 'shims'),
      join(home, '.mise', 'shims'),
      join(home, '.npm-global', 'bin'),
      join(home, '.cargo', 'bin'),
      join(home, '.bun', 'bin'),
      ...newestVersionDirs(join(home, '.nvm', 'versions', 'node'), 'bin'),
      ...newestVersionDirs(join(home, 'Library', 'Application Support', 'fnm', 'node-versions'), join('installation', 'bin')),
      ...newestVersionDirs(join(home, '.fnm', 'node-versions'), join('installation', 'bin')),
    )
  } else if (platform === 'win32') {
    const appData = process.env['APPDATA'] ?? join(home, 'AppData', 'Roaming')
    const localAppData = process.env['LOCALAPPDATA'] ?? join(home, 'AppData', 'Local')
    dirs.push(
      join(appData, 'npm'),
      join(localAppData, 'pnpm'),
      join(home, '.volta', 'bin'),
      join(home, '.local', 'bin'),
      join(home, '.cargo', 'bin'),
    )
  } else {
    dirs.push(
      '/usr/local/bin',
      join(home, '.local', 'bin'),
      join(home, '.local', 'share', 'pnpm'),
      join(home, '.volta', 'bin'),
      join(home, '.asdf', 'shims'),
      join(home, '.mise', 'shims'),
      join(home, '.npm-global', 'bin'),
      join(home, '.cargo', 'bin'),
      join(home, '.bun', 'bin'),
      ...newestVersionDirs(join(home, '.nvm', 'versions', 'node'), 'bin'),
      ...newestVersionDirs(join(home, '.local', 'share', 'fnm', 'node-versions'), join('installation', 'bin')),
    )
  }
  return dirs
}

function newestVersionDirs(root: string, suffix: string): string[] {
  try {
    const entries = readdirSync(root)
      .filter(name => !name.startsWith('.'))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .slice(0, 3)
    return entries.map(entry => join(root, entry, suffix))
  } catch {
    return []
  }
}

function executableNames(command: string, platform: NodeJS.Platform): string[] {
  if (platform !== 'win32') return [command]
  if (/\.(?:exe|cmd|bat|com)$/iu.test(command)) return [command]
  return [`${command}.cmd`, `${command}.exe`, `${command}.bat`, command]
}

function expandHome(path: string, home: string): string {
  if (path === '~') return home
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(home, path.slice(2))
  return path
}

function hasPathSeparator(command: string): boolean {
  return command.includes('/') || command.includes('\\')
}

function defaultIsFileExecutable(filePath: string): boolean {
  try {
    const stats = statSync(filePath)
    if (!stats.isFile()) return false
    accessSync(filePath, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

function makeInfo(resolvedPath: string, source: ExecutableSource): ResolvedExecutableInfo {
  let fingerprint = resolvedPath
  try {
    const stats = statSync(resolvedPath)
    fingerprint = `${resolvedPath}:${String(Math.trunc(stats.mtimeMs))}:${String(stats.size)}`
  } catch {
    /* keep path-only fingerprint for virtual/remote spawners */
  }
  return { resolvedPath, source, fingerprint, checkedAt: Date.now() }
}

function probeLoginShellDirs(platform: NodeJS.Platform, signal?: AbortSignal): Promise<readonly string[]> {
  if (platform === 'win32') return Promise.resolve([])
  const shell = process.env['SHELL'] || (platform === 'darwin' ? '/bin/zsh' : '/bin/sh')
  return new Promise(resolve => {
    const child = execFile(
      shell,
      ['-lc', 'printf "%s" "$PATH"'],
      { timeout: SHELL_PROBE_TIMEOUT_MS, maxBuffer: 64 * 1024, signal },
      (error, stdout) => {
        if (error !== null || typeof stdout !== 'string' || stdout.trim() === '') {
          resolve([])
          return
        }
        const entries = stdout
          .trim()
          .split(delimiter)
          .map(entry => entry.trim())
          .filter(entry => entry !== '' && isAbsolute(entry))
        resolve([...new Set(entries)])
      },
    )
    child.unref?.()
  })
}

export { DEFAULT_TIMEOUT_MS }
