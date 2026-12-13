/**
 * `@deepseek-ai/dsh-subprocess` → `AcpProcessSpawner` adapter.
 *
 * This is the only file in `src/acp/` that knows DSH types. It maps the ACP
 * client's minimal spawner seam onto the host subprocess service:
 *
 * - `spawn()` requires the fully explicit nested `stdio` shape
 *   (`stdin: 'pipe'`, `stdout: 'pipe'`, `stderr: { maxBytes }`),
 * - stderr is collected in tail mode so it remains readable after exit for
 *   diagnostics (`readStderrTail()`),
 * - `terminate()`/`waitForExit()` keep the provider's managed-range semantics,
 *   so the teardown ladder observes real quiescence.
 *
 * The host subprocess service already scrubs `DSH_*` and credential-shaped
 * environment variables from the inherited base environment; backend-specific
 * overrides arrive explicitly through `spec.env`.
 */
import type { Readable, Writable } from 'node:stream'
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { createSystemProxyResolver } from './system-proxy'
import type { AcpProcessHandle, AcpProcessSpawner, AcpSpawnSpec } from './types'

/** The subset of the host service this adapter needs (tests may pass a fake). */
export type DshSubprocessLike = Pick<SubprocessRuntime, 'resolveExecutable' | 'spawn'>

/** Wrap a process handle with the ACP client's narrow accessors. */
function adaptHandle(handle: SubprocessHandle): AcpProcessHandle {
  const stdin = handle.stdin
  const stdout = handle.stdout
  if (stdin === undefined || stdout === undefined) {
    throw new Error('dsh-subprocess: ACP transport requires piped stdin and stdout')
  }
  return {
    stdin: stdin as Writable,
    stdout: stdout as Readable,
    done: handle.done.then(outcome => ({ exitCode: outcome.exitCode, signal: outcome.signal })),
    readStderrTail(): string {
      return handle.collected.stderr?.readFrom(0).text ?? ''
    },
    terminate(): void {
      handle.terminate()
    },
    waitForExit(signal?: AbortSignal): Promise<boolean> {
      return handle.waitForExit(signal)
    },
    processId: () => handle.collected === undefined ? undefined : processIdOf(handle),
  }
}

function processIdOf(handle: SubprocessHandle): number | undefined {
  const candidate = (handle as unknown as { pid?: unknown }).pid
  return typeof candidate === 'number' ? candidate : undefined
}

export interface DshProcessSpawnerOptions {
  /** Inherit macOS system proxy when host & backend env omit HTTP_PROXY/HTTPS_PROXY (default true). */
  readonly systemProxyFallback?: boolean | (() => boolean)
  /** Injectable resolver for tests. */
  readonly resolveSystemProxy?: (extraEnv?: Readonly<Record<string, string | undefined>>) => Record<string, string>
}

/** Create the ACP spawner seam backed by the host subprocess service. */
export function createDshProcessSpawner(
  subprocess: DshSubprocessLike,
  options: DshProcessSpawnerOptions = {},
): AcpProcessSpawner {
  const resolveSystemProxy = options.resolveSystemProxy ?? createSystemProxyResolver()
  const useSystemProxy = (): boolean => (
    typeof options.systemProxyFallback === 'function'
      ? options.systemProxyFallback()
      : options.systemProxyFallback !== false
  )

  return {
    resolveExecutable(command, env, signal) {
      return subprocess.resolveExecutable(command, env, signal)
    },
    spawn(spec: AcpSpawnSpec): AcpProcessHandle {
      const proxyEnv = useSystemProxy() ? resolveSystemProxy(spec.env) : {}
      const mergedEnv = Object.keys(proxyEnv).length === 0
        ? spec.env
        : { ...proxyEnv, ...spec.env }
      const handle = subprocess.spawn({
        argv: spec.argv,
        cwd: spec.cwd,
        ...mergedEnv === undefined ? {} : { env: mergedEnv },
        stdio: {
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: { maxBytes: spec.stdio.stderr.maxBytes },
        },
        graceMs: spec.graceMs,
        ...spec.signal === undefined ? {} : { signal: spec.signal },
      })
      return adaptHandle(handle)
    },
  }
}
