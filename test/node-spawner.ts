/**
 * Test-only `AcpProcessSpawner` built directly on `node:child_process`.
 *
 * It mirrors the DSH subprocess seam closely enough for the ACP core contract
 * tests to run without the host: scrubbed parent environment, piped stdio, a
 * bounded stderr tail, and a SIGTERM → grace → SIGKILL termination procedure.
 * Never import this from plugin runtime code.
 */
import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { AcpError } from '../src/acp/errors'
import { formatStderrTail } from '../src/acp/errors'
import type { AcpProcessHandle, AcpProcessSpawner, AcpSpawnSpec } from '../src/acp/types'

const SENSITIVE_ENV_PATTERN = /KEY|PASSWORD|SECRET|TOKEN/i

/** Ambient environment minus credentials and `DSH_*` identity, like the host seam. */
export function scrubbedParentEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (SENSITIVE_ENV_PATTERN.test(key)) continue
    if (key.toUpperCase().startsWith('DSH_')) continue
    env[key] = value
  }
  return env
}

async function resolveExecutable(
  command: string,
  env: Readonly<Record<string, string>> | undefined,
  signal: AbortSignal | undefined,
): Promise<string> {
  if (signal?.aborted === true) throw new AcpError('ACP_TIMEOUT', 'executable resolution aborted')
  const lookupEnv = { ...scrubbedParentEnv(), ...env }
  const isExecutable = async (candidate: string): Promise<boolean> => {
    try {
      const info = await stat(candidate)
      if (!info.isFile()) return false
      await access(candidate, constants.X_OK)
      return true
    } catch {
      return false
    }
  }
  if (command.includes('/') || isAbsolute(command)) {
    const candidate = isAbsolute(command) ? command : resolve(process.cwd(), command)
    if (await isExecutable(candidate)) return candidate
    throw new AcpError('ACP_BINARY_NOT_FOUND', `cannot resolve executable "${command}"`)
  }
  const pathValue = lookupEnv['PATH'] ?? '/usr/local/bin:/usr/bin:/bin'
  for (const dir of pathValue.split(':')) {
    if (dir === '') continue
    const candidate = resolve(dir, command)
    if (await isExecutable(candidate)) return candidate
  }
  throw new AcpError('ACP_BINARY_NOT_FOUND', `cannot find "${command}" on PATH`)
}

/** Create a spawner suitable for ACP contract tests. */
export function createNodeProcessSpawner(): AcpProcessSpawner {
  return {
    resolveExecutable,
    spawn(spec: AcpSpawnSpec): AcpProcessHandle {
      const env = { ...scrubbedParentEnv(), ...spec.env }
      const [program, ...args] = spec.argv
      if (program === undefined) throw new Error('node-spawner: empty argv')
      const child = spawn(program, args, {
        cwd: spec.cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      })

      let stderrTail = ''
      const stderrLimit = spec.stdio.stderr.maxBytes
      child.stderr?.setEncoding('utf8')
      child.stderr?.on('data', (chunk: string) => {
        stderrTail += chunk
        if (stderrTail.length > stderrLimit * 2) stderrTail = stderrTail.slice(-stderrLimit * 2)
      })

      const done = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolveDone, rejectDone) => {
        child.once('error', error => {
          rejectDone(new AcpError('ACP_BINARY_NOT_FOUND', `failed to spawn "${program}": ${error.message}`, { cause: error }))
        })
        child.once('close', (exitCode, signal) => {
          resolveDone({ exitCode, signal })
        })
      })

      let terminated = false
      const terminate = (): void => {
        if (terminated) return
        terminated = true
        try {
          child.kill('SIGTERM')
        } catch {
          /* already gone */
        }
        const timer = setTimeout(() => {
          try {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
          } catch {
            /* already gone */
          }
        }, spec.graceMs)
        timer.unref?.()
      }

      return {
        stdin: child.stdin!,
        stdout: child.stdout!,
        done,
        readStderrTail: () => formatStderrTail(stderrTail),
        terminate,
        async waitForExit(signal?: AbortSignal): Promise<boolean> {
          if (child.exitCode !== null || child.signalCode !== null) return true
          if (signal?.aborted === true) return false
          return new Promise<boolean>((resolveWait) => {
            let onAbort: (() => void) | undefined
            const finish = (value: boolean): void => {
              child.removeListener('exit', onExit)
              if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort)
              resolveWait(value)
            }
            const onExit = (): void => finish(true)
            child.once('exit', onExit)
            if (signal !== undefined) {
              onAbort = () => finish(false)
              signal.addEventListener('abort', onAbort, { once: true })
            }
          })
        },
        processId: () => child.pid,
      }
    },
  }
}
