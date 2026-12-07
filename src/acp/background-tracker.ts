/**
 * ACP v2 background-work state machine.
 *
 * Tracks agent-owned terminals (`terminal_update`, `terminal_output_chunk`),
 * background tool calls (`tool_call_update`, `tool_call_content_chunk`), and
 * background subagents (`state_update.background`, `subagent_update`) across
 * foreground turn boundaries so `AcpSessionBinding` can mirror them into DSH's
 * `ctx.jobs` registry without leaking short-lived foreground commands.
 *
 * Promotion rules:
 * - Anything explicitly named in `state_update.background` is promoted
 *   immediately;
 * - Any non-exited terminal that is still alive when the foreground state
 *   becomes `idle` (or is created while foreground is already `idle`) is
 *   promoted so SDK v2 agents that omit `state_update.background` still work;
 * - Output observed before promotion is retained in a bounded 64 KiB tail
 *   buffer and flushed on promotion so zero initial output is lost.
 */
import type { AcpBackgroundEvent, AcpLogger } from './types'
import { OUTPUT_TEXT_LIMIT, renderToolContent, truncateUtf8 } from './tool-tracker'
import type {
  StateUpdatePayload,
  TerminalOutputChunkPayload,
  TerminalUpdatePayload,
  ToolCallContentChunkPayload,
} from './wire-schema'

const PRE_PROMOTION_BUFFER_BYTES = 64 * 1024

interface TerminalRecord {
  readonly key: string
  readonly id: string
  command: string | undefined
  cwd: string | undefined
  cancellable: boolean
  exited: boolean
  exitCode: number | null | undefined
  signal: string | null | undefined
  published: boolean
  settled: boolean
  bufferedOutput: string
  bufferedGap: boolean
  lastSnapshotText: string
}

interface BackgroundToolRecord {
  readonly key: string
  readonly id: string
  title: string
  cancellable: boolean
  status: string | undefined
  terminal: boolean
  published: boolean
  settled: boolean
  bufferedOutput: string
  lastEmittedText: string
}

interface SubagentRecord {
  readonly key: string
  readonly id: string
  label: string
  published: boolean
  settled: boolean
  progress: string | undefined
}

export interface AcpBackgroundTrackerOptions {
  readonly label?: string
  readonly logger?: AcpLogger
  readonly emit: (event: AcpBackgroundEvent) => void
}

export function terminalKey(terminalId: string): string {
  return `terminal:${terminalId}`
}

export function toolCallKey(toolCallId: string): string {
  return `tool_call:${toolCallId}`
}

export function subagentKey(sessionId: string): string {
  return `subagent:${sessionId}`
}

/** Decode base64-encoded ACP v2 terminal output bytes to UTF-8 text. */
export function decodeTerminalBase64(data: string): string {
  if (data === '') return ''
  return Buffer.from(data, 'base64').toString('utf8')
}

export class AcpBackgroundTracker {
  private readonly terminals = new Map<string, TerminalRecord>()
  private readonly toolCalls = new Map<string, BackgroundToolRecord>()
  private readonly subagents = new Map<string, SubagentRecord>()
  private backgroundKeys = new Set<string>()
  private readonly emit: (event: AcpBackgroundEvent) => void
  private readonly label: string
  private readonly logger: AcpLogger | undefined

  constructor(options: AcpBackgroundTrackerOptions) {
    this.emit = options.emit
    this.label = options.label ?? 'ACP'
    this.logger = options.logger
  }

  /** Whether any background job is currently published and active. */
  hasActiveBackground(): boolean {
    for (const rec of this.terminals.values()) if (rec.published && !rec.settled) return true
    for (const rec of this.toolCalls.values()) if (rec.published && !rec.settled) return true
    for (const rec of this.subagents.values()) if (rec.published && !rec.settled) return true
    return false
  }

  /** Whether a terminal currently advertises `capabilities.cancel`. */
  canCancelTerminal(terminalId: string): boolean {
    const rec = this.terminals.get(terminalId)
    return rec !== undefined && rec.cancellable && !rec.exited && !rec.settled
  }

  /** Whether a tool call currently advertises `capabilities.cancel`. */
  canCancelToolCall(toolCallId: string): boolean {
    const rec = this.toolCalls.get(toolCallId)
    return rec !== undefined && rec.cancellable && !rec.terminal && !rec.settled
  }

  /** Handle one ACP v2 `terminal_update` notification. */
  handleTerminalUpdate(update: TerminalUpdatePayload, foregroundIdle: boolean): void {
    const rec = this.ensureTerminal(update.terminalId)
    const prevCommand = rec.command
    const prevCancellable = rec.cancellable

    if ('command' in update) {
      rec.command = typeof update.command === 'string' && update.command.trim() !== ''
        ? update.command.trim()
        : undefined
    }
    if ('cwd' in update) {
      rec.cwd = typeof update.cwd === 'string' && update.cwd.trim() !== ''
        ? update.cwd.trim()
        : undefined
    }
    if ('capabilities' in update) {
      rec.cancellable = update.capabilities !== undefined
        && update.capabilities !== null
        && update.capabilities.cancel !== undefined
        && update.capabilities.cancel !== null
    }

    if ('output' in update && update.output !== undefined && update.output !== null) {
      const text = decodeTerminalBase64(update.output.data)
      this.applyTerminalSnapshot(rec, text)
    }

    if ('exitStatus' in update && update.exitStatus !== undefined && update.exitStatus !== null) {
      rec.exited = true
      rec.exitCode = update.exitStatus.exitCode
      rec.signal = update.exitStatus.signal
      rec.cancellable = false
      if (rec.published && !rec.settled) {
        this.settleTerminal(rec)
      }
      return
    }

    if (!rec.exited && !rec.published && !rec.settled && (this.backgroundKeys.has(rec.key) || foregroundIdle)) {
      this.promoteTerminal(rec)
      return
    }

    if (rec.published && !rec.settled && (prevCommand !== rec.command || prevCancellable !== rec.cancellable)) {
      this.emit({
        type: 'updated',
        key: rec.key,
        ...(rec.command === undefined ? {} : { label: rec.command }),
        cancellable: rec.cancellable,
      })
    }
  }

  /** Handle one ACP v2 `terminal_output_chunk` notification. */
  handleTerminalOutputChunk(chunk: TerminalOutputChunkPayload): void {
    const text = decodeTerminalBase64(chunk.data)
    if (text === '') return
    const rec = this.ensureTerminal(chunk.terminalId)
    rec.lastSnapshotText = tailUtf8(rec.lastSnapshotText + text, PRE_PROMOTION_BUFFER_BYTES)
    if (rec.published && !rec.settled) {
      this.emit({ type: 'output', key: rec.key, text, channel: 'stdout' })
      return
    }
    if (!rec.settled) {
      const next = rec.bufferedOutput + text
      const trimmed = tailUtf8(next, PRE_PROMOTION_BUFFER_BYTES)
      if (trimmed.length < next.length) rec.bufferedGap = true
      rec.bufferedOutput = trimmed
    }
  }

  /** Observe an ACP v2 `tool_call_update` for background promotion/tracking. */
  handleToolCallUpdate(update: Record<string, unknown>, foregroundIdle: boolean): void {
    const toolCallId = typeof update['toolCallId'] === 'string' ? update['toolCallId'] : ''
    if (toolCallId === '') return
    const rec = this.ensureToolCall(toolCallId)
    const prevTitle = rec.title
    const prevCancellable = rec.cancellable

    const nextTitle = typeof update['title'] === 'string' && update['title'].trim() !== ''
      ? update['title'].trim()
      : typeof update['name'] === 'string' && update['name'].trim() !== ''
        ? update['name'].trim()
        : undefined
    if (nextTitle !== undefined) rec.title = nextTitle

    if ('capabilities' in update) {
      const caps = typeof update['capabilities'] === 'object' && update['capabilities'] !== null
        ? update['capabilities'] as Record<string, unknown>
        : null
      rec.cancellable = caps !== null && caps['cancel'] !== undefined && caps['cancel'] !== null
    }

    const content = Array.isArray(update['content']) ? (update['content'] as Record<string, unknown>[]) : undefined
    if (content !== undefined) {
      const rendered = renderToolContent(content, OUTPUT_TEXT_LIMIT)
      if (rendered !== '') this.appendToolText(rec, rendered)
    }

    const status = typeof update['status'] === 'string' ? update['status'] : undefined
    if (status !== undefined) rec.status = status

    if (status === 'completed' || status === 'failed' || status === 'cancelled') {
      rec.terminal = true
      rec.cancellable = false
      if (rec.published && !rec.settled) {
        this.settleToolCall(rec, status)
      }
      return
    }

    if (!rec.terminal && !rec.published && !rec.settled && (this.backgroundKeys.has(rec.key) || (foregroundIdle && rec.cancellable))) {
      this.promoteToolCall(rec)
      return
    }

    if (rec.published && !rec.settled && (prevTitle !== rec.title || prevCancellable !== rec.cancellable)) {
      this.emit({
        type: 'updated',
        key: rec.key,
        label: rec.title,
        cancellable: rec.cancellable,
        ...(status === undefined ? {} : { progress: status }),
      })
    }
  }

  /** Observe an ACP v2 `tool_call_content_chunk` for background output streaming. */
  handleToolCallContentChunk(chunk: ToolCallContentChunkPayload): void {
    const rec = this.toolCalls.get(chunk.toolCallId)
    if (rec === undefined || rec.settled) return
    const rendered = renderToolContent([chunk.content as Record<string, unknown>], OUTPUT_TEXT_LIMIT)
    if (rendered === '') return
    if (rec.published) {
      this.emit({ type: 'output', key: rec.key, text: rendered, channel: 'log' })
      rec.lastEmittedText = tailUtf8(`${rec.lastEmittedText}${rendered}`, PRE_PROMOTION_BUFFER_BYTES)
    } else {
      rec.bufferedOutput = tailUtf8(rec.bufferedOutput === '' ? rendered : `${rec.bufferedOutput}\n${rendered}`, PRE_PROMOTION_BUFFER_BYTES)
    }
  }

  /** Reconcile active background items from an ACP v2 `state_update`. */
  handleStateUpdate(update: StateUpdatePayload): void {
    const foregroundIdle = update.state === 'idle'

    if (Array.isArray(update.background)) {
      const nextKeys = new Set<string>()
      for (const item of update.background) {
        if (item.type === 'terminal' && typeof item.terminalId === 'string' && item.terminalId !== '') {
          const rec = this.ensureTerminal(item.terminalId)
          nextKeys.add(rec.key)
          if (!rec.exited && !rec.published && !rec.settled) this.promoteTerminal(rec)
        } else if (item.type === 'tool_call' && typeof item.toolCallId === 'string' && item.toolCallId !== '') {
          const rec = this.ensureToolCall(item.toolCallId)
          nextKeys.add(rec.key)
          if (!rec.terminal && !rec.published && !rec.settled) this.promoteToolCall(rec)
        } else if (item.type === 'subagent' && typeof item.sessionId === 'string' && item.sessionId !== '') {
          const rec = this.ensureSubagent(item.sessionId)
          nextKeys.add(rec.key)
          if (!rec.published && !rec.settled) this.promoteSubagent(rec)
        }
      }

      for (const previousKey of this.backgroundKeys) {
        if (nextKeys.has(previousKey)) continue
        this.settleRemovedKey(previousKey)
      }
      this.backgroundKeys = nextKeys
    }

    if (foregroundIdle) {
      // Promote any still-live terminal that survived past the foreground turn,
      // even if the agent does not populate `state_update.background`.
      for (const rec of this.terminals.values()) {
        if (!rec.exited && !rec.published && !rec.settled) {
          this.promoteTerminal(rec)
        }
      }
    }
  }

  /** Observe an ACP v2 `subagent_update` for live progress on background subagents. */
  handleSubagentUpdate(update: Record<string, unknown>): void {
    const sessionId = typeof update['sessionId'] === 'string' ? update['sessionId'] : ''
    if (sessionId === '') return
    const rec = this.subagents.get(sessionId)
    if (rec === undefined || !rec.published || rec.settled) return
    const stateObj = typeof update['state'] === 'object' && update['state'] !== null
      ? update['state'] as Record<string, unknown>
      : undefined
    const state = typeof stateObj?.['state'] === 'string' ? stateObj['state'] : undefined
    if (state !== undefined && state !== rec.progress) {
      rec.progress = state
      this.emit({ type: 'updated', key: rec.key, progress: state })
    }
  }

  /** Settle every active background item (connection closed or unexpected exit). */
  settleAll(status: 'killed' | 'failed', detail: string): void {
    for (const rec of this.terminals.values()) {
      if (rec.published && !rec.settled) {
        rec.settled = true
        rec.exited = true
        rec.cancellable = false
        this.emit({ type: 'settled', key: rec.key, status, detail })
      }
    }
    for (const rec of this.toolCalls.values()) {
      if (rec.published && !rec.settled) {
        rec.settled = true
        rec.terminal = true
        rec.cancellable = false
        this.emit({ type: 'settled', key: rec.key, status, detail })
      }
    }
    for (const rec of this.subagents.values()) {
      if (rec.published && !rec.settled) {
        rec.settled = true
        this.emit({ type: 'settled', key: rec.key, status, detail })
      }
    }
    this.backgroundKeys.clear()
  }

  private ensureTerminal(terminalId: string): TerminalRecord {
    const existing = this.terminals.get(terminalId)
    if (existing !== undefined) return existing
    const created: TerminalRecord = {
      key: terminalKey(terminalId),
      id: terminalId,
      command: undefined,
      cwd: undefined,
      cancellable: false,
      exited: false,
      exitCode: undefined,
      signal: undefined,
      published: false,
      settled: false,
      bufferedOutput: '',
      bufferedGap: false,
      lastSnapshotText: '',
    }
    this.terminals.set(terminalId, created)
    return created
  }

  private ensureToolCall(toolCallId: string): BackgroundToolRecord {
    const existing = this.toolCalls.get(toolCallId)
    if (existing !== undefined) return existing
    const created: BackgroundToolRecord = {
      key: toolCallKey(toolCallId),
      id: toolCallId,
      title: 'ACP background task',
      cancellable: false,
      status: undefined,
      terminal: false,
      published: false,
      settled: false,
      bufferedOutput: '',
      lastEmittedText: '',
    }
    this.toolCalls.set(toolCallId, created)
    return created
  }

  private ensureSubagent(sessionId: string): SubagentRecord {
    const existing = this.subagents.get(sessionId)
    if (existing !== undefined) return existing
    const created: SubagentRecord = {
      key: subagentKey(sessionId),
      id: sessionId,
      label: `Subagent ${sessionId.slice(0, 12)}`,
      published: false,
      settled: false,
      progress: undefined,
    }
    this.subagents.set(sessionId, created)
    return created
  }

  private applyTerminalSnapshot(rec: TerminalRecord, text: string): void {
    if (!rec.published) {
      rec.bufferedOutput = tailUtf8(text, PRE_PROMOTION_BUFFER_BYTES)
      rec.bufferedGap = rec.bufferedOutput.length < text.length
      rec.lastSnapshotText = rec.bufferedOutput
      return
    }
    if (rec.settled || text === '') return
    if (rec.lastSnapshotText !== '' && text.startsWith(rec.lastSnapshotText)) {
      const delta = text.slice(rec.lastSnapshotText.length)
      rec.lastSnapshotText = tailUtf8(text, PRE_PROMOTION_BUFFER_BYTES)
      if (delta !== '') this.emit({ type: 'output', key: rec.key, text: delta, channel: 'stdout' })
      return
    }
    if (text === rec.lastSnapshotText) return
    rec.lastSnapshotText = tailUtf8(text, PRE_PROMOTION_BUFFER_BYTES)
    this.emit({ type: 'output', key: rec.key, text, channel: 'stdout', gapBefore: true })
  }

  private appendToolText(rec: BackgroundToolRecord, rendered: string): void {
    if (!rec.published) {
      rec.bufferedOutput = truncateUtf8(rendered, PRE_PROMOTION_BUFFER_BYTES)
      return
    }
    if (rec.settled || rendered === rec.lastEmittedText) return
    const delta = rec.lastEmittedText !== '' && rendered.startsWith(rec.lastEmittedText)
      ? rendered.slice(rec.lastEmittedText.length)
      : rendered
    rec.lastEmittedText = rendered
    if (delta !== '') this.emit({ type: 'output', key: rec.key, text: delta, channel: 'log' })
  }

  private promoteTerminal(rec: TerminalRecord): void {
    rec.published = true
    const initial = rec.bufferedOutput
    rec.bufferedOutput = ''
    this.logger?.debug(`${this.label}: promoted ACP v2 terminal ${rec.id} to background job`)
    this.emit({
      type: 'started',
      key: rec.key,
      kind: 'terminal',
      id: rec.id,
      label: rec.command ?? `Terminal ${rec.id.slice(0, 12)}`,
      ...(rec.cwd === undefined ? {} : { cwd: rec.cwd }),
      cancellable: rec.cancellable,
      ...(initial === '' ? {} : { initialOutput: initial }),
    })
  }

  private promoteToolCall(rec: BackgroundToolRecord): void {
    rec.published = true
    const initial = rec.bufferedOutput
    rec.bufferedOutput = ''
    rec.lastEmittedText = initial
    this.logger?.debug(`${this.label}: promoted ACP v2 tool call ${rec.id} to background job`)
    this.emit({
      type: 'started',
      key: rec.key,
      kind: 'tool_call',
      id: rec.id,
      label: rec.title,
      cancellable: rec.cancellable,
      ...(initial === '' ? {} : { initialOutput: initial }),
    })
  }

  private promoteSubagent(rec: SubagentRecord): void {
    rec.published = true
    this.logger?.debug(`${this.label}: promoted ACP v2 subagent ${rec.id} to background job`)
    this.emit({
      type: 'started',
      key: rec.key,
      kind: 'subagent',
      id: rec.id,
      label: rec.label,
      cancellable: false,
    })
  }

  private settleTerminal(rec: TerminalRecord): void {
    rec.settled = true
    const status: 'completed' | 'killed' | 'failed' = rec.signal !== undefined && rec.signal !== null && rec.signal !== ''
      ? 'killed'
      : rec.exitCode === undefined || rec.exitCode === null || rec.exitCode === 0
        ? 'completed'
        : 'failed'
    const detail = rec.signal !== undefined && rec.signal !== null && rec.signal !== ''
      ? `signal: ${rec.signal}`
      : rec.exitCode !== undefined && rec.exitCode !== null
        ? `exit code: ${String(rec.exitCode)}`
        : undefined
    this.emit({
      type: 'settled',
      key: rec.key,
      status,
      ...(detail === undefined ? {} : { detail }),
    })
  }

  private settleToolCall(rec: BackgroundToolRecord, rawStatus: 'completed' | 'failed' | 'cancelled'): void {
    rec.settled = true
    const status = rawStatus === 'cancelled' ? 'killed' : rawStatus
    this.emit({
      type: 'settled',
      key: rec.key,
      status,
      ...(rawStatus === 'cancelled' ? { detail: 'cancelled' } : {}),
    })
  }

  private settleRemovedKey(key: string): void {
    if (key.startsWith('terminal:')) {
      const rec = this.terminals.get(key.slice('terminal:'.length))
      if (rec !== undefined && rec.published && !rec.settled) {
        rec.exited = true
        rec.cancellable = false
        this.settleTerminal(rec)
      }
      return
    }
    if (key.startsWith('tool_call:')) {
      const rec = this.toolCalls.get(key.slice('tool_call:'.length))
      if (rec !== undefined && rec.published && !rec.settled) {
        rec.terminal = true
        rec.cancellable = false
        this.settleToolCall(rec, rec.status === 'failed' ? 'failed' : rec.status === 'cancelled' ? 'cancelled' : 'completed')
      }
      return
    }
    if (key.startsWith('subagent:')) {
      const rec = this.subagents.get(key.slice('subagent:'.length))
      if (rec !== undefined && rec.published && !rec.settled) {
        rec.settled = true
        this.emit({ type: 'settled', key: rec.key, status: 'completed' })
      }
    }
  }
}

function tailUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return text
  let start = buf.length - maxBytes
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start += 1
  return buf.subarray(start).toString('utf8')
}
