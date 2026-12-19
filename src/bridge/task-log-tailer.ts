/**
 * Safe, bounded incremental file tailer for ACP v1 background task logs
 * (specifically Antigravity's `.system_generated/tasks/task-<N>.log` files).
 *
 * Security & streaming invariants:
 * - Strict path allowlist: only files named `task-<id>.log` inside a
 *   `.system_generated/tasks` directory under `~/.gemini` or OS temp roots
 *   (or explicitly passed test roots) are ever opened.
 * - Symlink & TOCTOU defense: verifies `lstat` (`isFile() && !isSymbolicLink()`),
 *   re-checks `realpath` against the allowlist, opens with `O_NOFOLLOW` where
 *   supported, and verifies `handle.stat().isFile()` on the opened descriptor.
 * - Multi-byte & boundary safety: decodes incremental chunks via per-task
 *   `StringDecoder('utf8')`, deduplicates any already-emitted `initialOutput`
 *   prefix, and holds back partial line-start prefixes of Antigravity's internal
 *   `YOU MUST TAKE ONE OF THE FOLLOWING TWO ACTIONS` prompt trailer across ticks.
 * - Bounded I/O: caps per-tick reads to 32 KiB and cumulative forwarded output
 *   per task to 2 MiB; timers are unref'd and cleaned up on settle/dispose.
 */
import { lstat, open, realpath } from 'node:fs/promises'
import { constants as fsConstants, realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, resolve as resolvePath, sep } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

const TASK_LOG_FILENAME_RE = /^task-[A-Za-z0-9_-]+\.log$/u
const PARENT_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/u
const MODEL_TRAILER_MARKER = 'YOU MUST TAKE ONE OF THE FOLLOWING TWO ACTIONS'
const MODEL_TRAILER_RE = /\r?\n?YOU MUST TAKE ONE OF THE FOLLOWING TWO ACTIONS[\s\S]*$/i

const OPEN_READ_FLAGS = fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0)

const DEFAULT_POLL_INTERVAL_MS = 350
const DEFAULT_FLUSH_TIMEOUT_MS = 1_500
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

/**
 * Find the start index of a trailing partial prefix of `MODEL_TRAILER_MARKER`
 * anchored at the beginning of a line, so split writes across poll ticks never
 * leak the internal model instruction trailer.
 */
function findTrailingTrailerPrefixIndex(text: string, startsAtLineBoundary: boolean): number {
  const maxWindow = Math.min(text.length, MODEL_TRAILER_MARKER.length + 2)
  const searchFrom = text.length - maxWindow
  for (let i = searchFrom; i < text.length; i += 1) {
    let prefixStart = i
    if (text[prefixStart] === '\r' && prefixStart + 1 < text.length && text[prefixStart + 1] === '\n') {
      prefixStart += 2
    } else if (text[prefixStart] === '\n') {
      prefixStart += 1
    } else if (!(i === 0 && startsAtLineBoundary)) {
      const prev = i > 0 ? text[i - 1] : undefined
      if (prev !== '\n') continue
    }
    if (prefixStart >= text.length) continue
    const candidate = text.slice(prefixStart)
    if (candidate.length < MODEL_TRAILER_MARKER.length && MODEL_TRAILER_MARKER.startsWith(candidate.toUpperCase())) {
      return i
    }
  }
  return -1
}

export interface TaskLogTailerOptions {
  readonly pollIntervalMs?: number
  readonly maxTotalBytes?: number
  readonly maxBytesPerTick?: number
  /** Optional additional root directories allowed for isolated unit tests. */
  readonly allowedRoots?: readonly string[]
}

export interface TaskLogFlushOptions {
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

export interface TaskLogStartOptions {
  readonly initialByteOffset?: number
  /** Optional initial output already appended to the job so byte-0 log reads do not duplicate it. */
  readonly dedupePrefix?: string
}

interface TailEntry {
  readonly key: string
  readonly path: string
  readonly onChunk: (text: string) => void
  readonly decoder: StringDecoder
  offset: number
  totalForwarded: number
  remainingDedupePrefix: string
  pendingText: string
  atLineStart: boolean
  trailerSuppressed: boolean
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
    optionsOrOffset: number | TaskLogStartOptions = 0,
  ): boolean {
    if (!isAllowedTaskLogPath(filePath, this.allowedRoots)) return false
    this.stop(key)
    const startOpts: TaskLogStartOptions = typeof optionsOrOffset === 'number'
      ? { initialByteOffset: optionsOrOffset }
      : optionsOrOffset
    const entry: TailEntry = {
      key,
      path: resolvePath(filePath.trim()),
      onChunk,
      decoder: new StringDecoder('utf8'),
      offset: Math.max(0, startOpts.initialByteOffset ?? 0),
      totalForwarded: 0,
      remainingDedupePrefix: startOpts.dedupePrefix ?? '',
      pendingText: '',
      atLineStart: true,
      trailerSuppressed: false,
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

  /**
   * Perform a bounded final read pass up to the current on-disk file size
   * snapshot and flush any buffered decoder/holdback bytes before settling, so
   * a child process that keeps writing after `end_turn` never stalls turn delivery.
   */
  async flush(key: string, options?: TaskLogFlushOptions): Promise<void> {
    const entry = this.entries.get(key)
    const signal = options?.signal
    const isAborted = (): boolean => signal?.aborted === true
    if (entry === undefined || entry.stopped || isAborted()) return
    if (entry.timer !== undefined) {
      clearInterval(entry.timer)
      entry.timer = undefined
    }
    if (entry.inFlight !== undefined) {
      await entry.inFlight
    }
    if (entry.stopped || isAborted()) return
    const targetOffset = await this.snapshotFileSize(entry.path)
    const deadline = Date.now() + Math.max(1, options?.timeoutMs ?? DEFAULT_FLUSH_TIMEOUT_MS)
    while (!entry.stopped && entry.offset < targetOffset && Date.now() < deadline) {
      if (isAborted()) return
      const before = entry.offset
      await this.pollEntry(entry, targetOffset)
      if (entry.offset <= before || entry.totalForwarded >= this.maxTotalBytes) break
    }
    if (!entry.stopped && !isAborted()) {
      this.flushBufferedTail(entry)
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

  private async snapshotFileSize(filePath: string): Promise<number> {
    try {
      const stats = await lstat(filePath)
      if (!stats.isFile() || stats.isSymbolicLink()) return 0
      return stats.size
    } catch {
      return 0
    }
  }

  private pollEntry(entry: TailEntry, maxOffset?: number): Promise<void> {
    if (entry.stopped || entry.inFlight !== undefined) return entry.inFlight ?? Promise.resolve()
    if (entry.totalForwarded >= this.maxTotalBytes) {
      this.stop(entry.key)
      return Promise.resolve()
    }
    const task = this.readOnce(entry, maxOffset).finally(() => {
      if (entry.inFlight === task) entry.inFlight = undefined
    })
    entry.inFlight = task
    return task
  }

  private async readOnce(entry: TailEntry, maxOffset?: number): Promise<void> {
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
      const upperOffset = maxOffset === undefined ? stats.size : Math.min(stats.size, maxOffset)
      if (upperOffset <= entry.offset) return
      const remainingBudget = this.maxTotalBytes - entry.totalForwarded
      const toRead = Math.min(upperOffset - entry.offset, this.maxBytesPerTick, remainingBudget)
      if (toRead <= 0) return

      const handle = await open(real, OPEN_READ_FLAGS)
      try {
        const openedStats = await handle.stat()
        if (!openedStats.isFile()) {
          this.stop(entry.key)
          return
        }
        const buffer = Buffer.allocUnsafe(toRead)
        const { bytesRead } = await handle.read(buffer, 0, toRead, entry.offset)
        if (bytesRead <= 0 || entry.stopped) return
        entry.offset += bytesRead
        entry.totalForwarded += bytesRead
        const decoded = entry.decoder.write(buffer.subarray(0, bytesRead))
        if (decoded !== '') {
          this.processDecodedChunk(entry, decoded, false)
        }
      } finally {
        await handle.close()
      }
    } catch {
      // File may not exist yet or may have rotated/closed; retry on next tick until stopped.
    }
  }

  private flushBufferedTail(entry: TailEntry): void {
    if (entry.trailerSuppressed) {
      entry.pendingText = ''
      return
    }
    const decoderTail = entry.decoder.end()
    if (decoderTail !== '' || entry.pendingText !== '') {
      this.processDecodedChunk(entry, decoderTail, true)
    }
  }

  private processDecodedChunk(entry: TailEntry, decoded: string, isFinalFlush: boolean): void {
    if (entry.trailerSuppressed) return
    const combined = entry.pendingText + decoded
    entry.pendingText = ''
    if (combined === '') return

    const trailerMatch = MODEL_TRAILER_RE.exec(combined)
    if (trailerMatch !== null) {
      entry.trailerSuppressed = true
      const clean = combined.slice(0, trailerMatch.index)
      this.emitDeduplicated(entry, clean)
      return
    }

    if (!isFinalFlush) {
      const holdIdx = findTrailingTrailerPrefixIndex(combined, entry.atLineStart)
      if (holdIdx >= 0) {
        const safePrefix = combined.slice(0, holdIdx)
        entry.pendingText = combined.slice(holdIdx)
        this.emitDeduplicated(entry, safePrefix)
        return
      }
    }

    this.emitDeduplicated(entry, combined)
  }

  private emitDeduplicated(entry: TailEntry, text: string): void {
    if (text === '') return
    entry.atLineStart = text.endsWith('\n')
    let out = text
    if (entry.remainingDedupePrefix !== '') {
      if (out.startsWith(entry.remainingDedupePrefix)) {
        out = out.slice(entry.remainingDedupePrefix.length)
        entry.remainingDedupePrefix = ''
      } else if (entry.remainingDedupePrefix.startsWith(out)) {
        entry.remainingDedupePrefix = entry.remainingDedupePrefix.slice(out.length)
        out = ''
      } else {
        entry.remainingDedupePrefix = ''
      }
    }
    if (out !== '') {
      entry.onChunk(out)
    }
  }
}
