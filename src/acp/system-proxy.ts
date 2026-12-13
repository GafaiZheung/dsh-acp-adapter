/**
 * Best-effort macOS system proxy fallback for spawned ACP CLIs.
 *
 * When DeepSeek Harness launches as a macOS GUI app (Finder/Dock), LaunchServices
 * does not load interactive shell proxy variables (`HTTP_PROXY`/`HTTPS_PROXY`),
 * and DSH's `dsh-http-proxy` only reads `process.env` / `.env`. Go and Node CLIs
 * (such as `agy acp`, `codex-acp`, `claude-agent-acp`) honor environment proxy
 * variables rather than macOS System Proxy (`scutil --proxy`).
 *
 * When neither `process.env` nor explicit backend `env` defines a proxy, this
 * module reads `/usr/sbin/scutil --proxy` (with a short TTL cache) and returns
 * a standard proxy overlay with loopback exclusions.
 */
import { spawnSync } from 'node:child_process'

const PROXY_ENV_KEYS = [
  'HTTP_PROXY',
  'http_proxy',
  'HTTPS_PROXY',
  'https_proxy',
  'ALL_PROXY',
  'all_proxy',
] as const

const LOOPBACK_NO_PROXY = ['localhost', '127.0.0.1', '::1', '[::1]'] as const
const DEFAULT_TTL_MS = 15_000
const SCUTIL_TIMEOUT_MS = 1_000

function hasAnyProxy(env: Readonly<Record<string, string | undefined>> | undefined): boolean {
  if (env === undefined) return false
  for (const key of PROXY_ENV_KEYS) {
    const value = env[key]
    if (typeof value === 'string' && value.trim() !== '') return true
  }
  return false
}

function formatProxyHost(rawHost: string): string | undefined {
  const host = rawHost.trim()
  if (host === '' || /\s/u.test(host)) return undefined
  if (host.includes(':') && !host.startsWith('[')) return `[${host}]`
  return host
}

function parseProxyPort(rawPort: string | undefined): number | undefined {
  if (rawPort === undefined) return undefined
  const port = Number(rawPort.trim())
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) return undefined
  return port
}

/**
 * Parse `scutil --proxy` output into an outbound proxy environment overlay.
 *
 * Note: macOS `HTTPSProxy`/`HTTPSPort` specifies an HTTP CONNECT proxy for HTTPS
 * targets, so its proxy URL uses the `http://` scheme expected by Go, Node, and curl.
 */
export function parseScutilProxy(output: string): Record<string, string> {
  const scalars = new Map<string, string>()
  const exceptions: string[] = []
  let inExceptions = false

  for (const rawLine of output.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line === '') continue
    if (inExceptions) {
      if (line === '}') {
        inExceptions = false
        continue
      }
      const itemMatch = /^\d+\s*:\s*(.+)$/u.exec(line)
      if (itemMatch?.[1] !== undefined) {
        const entry = itemMatch[1].trim()
        if (entry !== '' && entry !== '<local>') exceptions.push(entry)
      }
      continue
    }
    if (/^ExceptionsList\s*:\s*<array>\s*\{$/u.test(line)) {
      inExceptions = true
      continue
    }
    const kv = /^([A-Za-z0-9_]+)\s*:\s*(.+)$/u.exec(line)
    if (kv?.[1] !== undefined && kv[2] !== undefined) {
      scalars.set(kv[1], kv[2].trim())
    }
  }

  const httpHost = scalars.get('HTTPEnable') === '1' ? formatProxyHost(scalars.get('HTTPProxy') ?? '') : undefined
  const httpPort = httpHost === undefined ? undefined : parseProxyPort(scalars.get('HTTPPort'))
  const httpProxy = httpHost !== undefined && httpPort !== undefined ? `http://${httpHost}:${String(httpPort)}` : undefined

  const httpsHost = scalars.get('HTTPSEnable') === '1' ? formatProxyHost(scalars.get('HTTPSProxy') ?? '') : undefined
  const httpsPort = httpsHost === undefined ? undefined : parseProxyPort(scalars.get('HTTPSPort'))
  const httpsProxy = httpsHost !== undefined && httpsPort !== undefined ? `http://${httpsHost}:${String(httpsPort)}` : undefined

  const socksHost = scalars.get('SOCKSEnable') === '1' ? formatProxyHost(scalars.get('SOCKSProxy') ?? '') : undefined
  const socksPort = socksHost === undefined ? undefined : parseProxyPort(scalars.get('SOCKSPort'))
  const socksProxy = socksHost !== undefined && socksPort !== undefined ? `socks5://${socksHost}:${String(socksPort)}` : undefined

  const noProxySet = new Set<string>(LOOPBACK_NO_PROXY)
  for (const entry of exceptions) noProxySet.add(entry)
  const noProxy = [...noProxySet].join(',')

  if (httpProxy !== undefined || httpsProxy !== undefined) {
    const effectiveHttp = httpProxy ?? httpsProxy!
    const effectiveHttps = httpsProxy ?? httpProxy!
    return {
      HTTP_PROXY: effectiveHttp,
      http_proxy: effectiveHttp,
      HTTPS_PROXY: effectiveHttps,
      https_proxy: effectiveHttps,
      NO_PROXY: noProxy,
      no_proxy: noProxy,
      NODE_USE_ENV_PROXY: '1',
    }
  }

  if (socksProxy !== undefined) {
    return {
      ALL_PROXY: socksProxy,
      all_proxy: socksProxy,
      NO_PROXY: noProxy,
      no_proxy: noProxy,
    }
  }

  return {}
}

function readDarwinScutilProxy(): string | undefined {
  try {
    const result = spawnSync('/usr/sbin/scutil', ['--proxy'], {
      encoding: 'utf8',
      timeout: SCUTIL_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    if (result.error !== undefined || result.status !== 0 || typeof result.stdout !== 'string') {
      return undefined
    }
    return result.stdout
  } catch {
    return undefined
  }
}

export interface SystemProxyResolverOptions {
  readonly platform?: NodeJS.Platform
  readonly ttlMs?: number
  readonly now?: () => number
  readonly baseEnv?: () => Readonly<Record<string, string | undefined>>
  readonly readScutil?: () => string | undefined
}

/**
 * Create a cached system-proxy environment resolver.
 * Returns `{}` whenever `baseEnv` or `extraEnv` already defines any proxy variable,
 * on non-macOS platforms, or when no macOS system proxy is active.
 */
export function createSystemProxyResolver(
  options: SystemProxyResolverOptions = {},
): (extraEnv?: Readonly<Record<string, string | undefined>>) => Record<string, string> {
  const platform = options.platform ?? process.platform
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
  const now = options.now ?? (() => Date.now())
  const baseEnv = options.baseEnv ?? (() => process.env)
  const readScutil = options.readScutil ?? readDarwinScutilProxy

  let cached: { readonly at: number; readonly env: Record<string, string> } | undefined

  return (extraEnv?: Readonly<Record<string, string | undefined>>): Record<string, string> => {
    if (platform !== 'darwin') return {}
    const inherited = baseEnv()
    if (hasAnyProxy(extraEnv) || hasAnyProxy(inherited)) return {}
    const current = now()
    if (cached === undefined || current - cached.at >= ttlMs) {
      const raw = readScutil()
      cached = {
        at: current,
        env: raw === undefined ? {} : parseScutilProxy(raw),
      }
    }
    if (Object.keys(cached.env).length === 0) return {}
    const overlay = { ...cached.env }
    if (inherited['NODE_USE_ENV_PROXY'] !== undefined || extraEnv?.['NODE_USE_ENV_PROXY'] !== undefined) {
      delete overlay['NODE_USE_ENV_PROXY']
    }
    return overlay
  }
}
