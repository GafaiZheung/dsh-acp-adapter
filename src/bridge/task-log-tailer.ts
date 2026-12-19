/**
 * Safe, bounded incremental file tailer for ACP v1 background task logs
 * (specifically Antigravity's `.system_generated/tasks/task-<N>.log` files).
 *
 * Security invariants:
 * - Strict path allowlist: only files named `task-<id>.log` inside a
 *   `.system_generated/tasks` directory under `~/.gemini` or OS temp roots
 *   (or explicitly passed test roots) are ever opened.
 * - Symlink defense: verifies `lstat` (`isFile() && !isSymbolicLink()`) AND
 *   re-checks `realpath` against the allowlist before reading bytes.
 * - Bounded I/O: caps per-tick reads to 32 KiB and cumulative forwarded output
 *   per task to 2 MiB; timers are unref'd and cleaned up on settle/dispose.
 */
import { lstat, open, realpath } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, resolve as resolvePath, sep } from 'node:path'

const TASK_LOG_FILENAME_RE = /^task-[A-Za-z0-9_-]+\.log$/u
const PARENT_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/u
const MODEL_TRAILER_RE = /\r?\n?YOU MUST TAKE ONE OF THE FOLLOWING TWO ACTIONS[\s\S]*$/i

const DEFAULT_POLL_INTERVAL_MS = 350
const MAX_READ_BYTES_PER_TICK = 32 * 1024
const MAX_TOTAL_BYTES_PER_TASK = 2 * 1024 * 1024

function tryRealpathSync(target: string): string | undefined {
  try {
    return realpathSync(target)
  } catch {
    return undefined
  }
}

function defaultAllowedRoots(extraRoots?: readonly string[]): readonly string[] {
  const candidates = [
    resolvePath(homedir(), '.gemini'),
    resolvePath(tmpdir()),
    ...(extraRoots ?? []).map(root => resolvePath(root)),
  ]
  const roots = new Set<string>()
  for (const candidate of candidates) {
    roots.add(candidate)
    const real = tryRealpathSync(candidate)
    if (real !== undefined) roots.add(real)
  }
  return [...roots]
}

function isWithinRoot(targetPath: string, rootPath: string): boolean {
  const normalizedRoot = rootPath.endsWith(sep) ? rootPath : `${rootPath}${sep}`
  return targetPath.startsWith(normalizedRoot)
}

function hasTasksSubdirParent(resolvedPath: string): boolean {
  const parent = dirname(resolvedPath).replace(/\\/gu, '/')
  return parent.endsWith('/.system_generated/tasks')
}

/** Check whether `filePath` satisfies the strict `.system_generated/tasks/task-*.log` allowlist. */
export function isAllowedTaskLogPath(
  filePath: string,
  extraAllowedRoots?: readonly string[],
): boolean {
  const trimmed = filePath.trim()
  if (trimmed === '' || trimmed.includes('\0') || PARENT_TRAVERSAL_RE.test(trimmed)) return false
  const resolved = resolvePath(trimmed)
  if (!TASK_LOG_FILENAME_RE.test(basename(resolved))) return false
  if (!hasTasksSubdirParent(resolved)) return false
  const roots = defaultAllowedRoots(extraAllowedRoots)
  return roots.some(root => isWithinRoot(resolved, root))
}

export interface TaskLogTailerOptions {
  readonly pollIntervalMs?: number
  readonly maxTotalBytes?: number
  readonly maxBytesPerTick?: number
  /** Optional additional root directories allowed for isolated unit tests. */
  readonly allowedRoots?: readonly string[]
}

interface TailEntry {
  readonly key: string
  readonly path: string
  readonly onChunk: (text: string) => void
  offset: number
  totalForwarded: number
  inFlight: Promise<void> | undefined
  stopped: boolean
  timer: ReturnType<typeof setInterval> | undefined
}

/** Polls and streams incremental output for one session's ACP v1 background task logs. */
export class TaskLogTailer {
  private readonly pollIntervalMs: number
  private readonly maxTotalBytes: number
  private readonly maxBytesPerTick: number
  private readonly allowedRoots: readonly string[] | undefined
  private readonly entries = new Map<string, TailEntry>()

  constructor(options: TaskLogTailerOptions = {}) {
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
    this.maxTotalBytes = options.maxTotalBytes ?? MAX_TOTAL_BYTES_PER_TASK
    this.maxBytesPerTick = options.maxBytesPerTick ?? MAX_READ_BYTES_PER_TICK
    this.allowedRoots = options.allowedRoots
  }

  get activeCount(): number {
    return this.entries.size
  }

  /**
   * Start tailing `filePath` for `key`. Returns `false` if the path is rejected
   * by the allowlist.
   */
  start(
    key: string,
    filePath: string,
    onChunk: (text: string) => void,
    initialByteOffset = 0,
  ): boolean {
    if (!isAllowedTaskLogPath(filePath, this.allowedRoots)) return false
    this.stop(key)
    const entry: TailEntry = {
      key,
      path: resolvePath(filePath.trim()),
      onChunk,
      offset: Math.max(0, initialByteOffset),
      totalForwarded: 0,
      inFlight: undefined,
      stopped: false,
      timer: undefined,
    }
    this.entries.set(key, entry)
    void this.pollEntry(entry)
    const timer = setInterval(() => {
      void this.pollEntry(entry)
    }, this.pollIntervalMs)
    timer.unref?.()
    entry.timer = timer
    return true
  }

  /** Perform one final read pass for a task before settling it. */
  async flush(key: string): Promise<void> {
    const entry = this.entries.get(key)
    if (entry === undefined || entry.stopped) return
    if (entry.inFlight !== undefined) {
      await entry.inFlight
    }
    if (!entry.stopped) {
      await this.pollEntry(entry)
    }
  }

  /** Stop tailing one task (idempotent). */
  stop(key: string): void {
    const entry = this.entries.get(key)
    if (entry === undefined) return
    entry.stopped = true
    if (entry.timer !== undefined) {
      clearInterval(entry.timer)
      entry.timer = undefined
    }
    this.entries.delete(key)
  }

  /** Stop all active tailers (idempotent). */
  stopAll(): void {
    for (const key of [...this.entries.keys()]) {
      this.stop(key)
    }
  }

  private pollEntry(entry: TailEntry): Promise<void> {
    if (entry.stopped || entry.inFlight !== undefined) return entry.inFlight ?? Promise.resolve()
    if (entry.totalForwarded >= this.maxTotalBytes) {
      this.stop(entry.key)
      return Promise.resolve()
    }
    const task = this.readOnce(entry).finally(() => {
      if (entry.inFlight === task) entry.inFlight = undefined
    })
    entry.inFlight = task
    return task
  }

  private async readOnce(entry: TailEntry): Promise<void> {
    try {
      const stats = await lstat(entry.path)
      if (!stats.isFile() || stats.isSymbolicLink()) {
        this.stop(entry.key)
        return
      }
      const real = await realpath(entry.path)
      if (!isAllowedTaskLogPath(real, this.allowedRoots)) {
        this.stop(entry.key)
        return
      }
      if (stats.size <= entry.offset) return
      const remainingBudget = this.maxTotalBytes - entry.totalForwarded
      const toRead = Math.min(stats.size - entry.offset, this.maxBytesPerTick, remainingBudget)
      if (toRead <= 0) return

      const handle = await open(real, 'r')
      try {
        const buffer = Buffer.allocUnsafe(toRead)
        const { bytesRead } = await handle.read(buffer, 0, toRead, entry.offset)
        if (bytesRead <= 0 || entry.stopped) return
        entry.offset += bytesRead
        entry.totalForwarded += bytesRead
        const text = buffer.subarray(0, bytesRead).toString('utf8').replace(MODEL_TRAILER_RE, '')
        if (text !== '') entry.onChunk(text)
      } finally {
        await handle.close()
      }
    } catch {
      // File may not exist yet or may have rotated/closed; retry on next tick until stopped.
    }
  }
}
