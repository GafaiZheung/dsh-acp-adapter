/**
 * ACP tool-call state machine with structured kind/diff/location extraction.
 *
 * The DSH `acp_tool` mirror depends on three guarantees from this tracker:
 *
 * 1. **stable ids** — the ACP `toolCallId` is used verbatim; a backend that
 *    omits one gets a deterministic synthetic id (`acp_call_<promptSeq>_<n>`);
 * 2. **upsert tolerance** — a `tool_call_update` for an unseen id synthesizes
 *    the missing `tool-start` first, and a `tool_call` that is already terminal
 *    emits `tool-start` + `tool-update` back to back so an early-arriving result
 *    is cached for `acp_tool.execute()` instead of deadlocking it;
 * 3. **guaranteed settlement** — `settleAll()` closes every still-open call when
 *    a prompt ends, is cancelled, or the process dies, so no tool wait can
 *    outlive its prompt.
 *
 * Content rendering is bounded: `rawInput` is serialized (cycle/BigInt-safe) and
 * truncated to 16 KiB, rendered output text to 64 KiB, and structured diffs to
 * 48 KiB / 8 files.
 */
import type { BackendDialect } from '../backends/types'
import {
  extractKindMetadata,
  extractToolLocations,
  inferToolKind,
  safeParseJsonRecord,
} from '../shared/tool-presentation'
import type {
  AcpToolDetails,
  AcpToolFileDiff,
  AcpToolLocation,
} from '../shared/tool-presentation'
import type { AcpEvent, AcpLogger, AcpToolUpdateStatus } from './types'
import { MAX_QUESTION_BYTES } from './interaction'

export const RAW_INPUT_LIMIT = 16 * 1024
export const OUTPUT_TEXT_LIMIT = 64 * 1024
export const STRUCTURED_DIFF_LIMIT = 48 * 1024
export const MAX_DIFF_FILES = 8

type ContentItem = Record<string, unknown>

interface ToolRecord {
  callId: string
  title: string
  kind: string | undefined
  status: AcpToolUpdateStatus
  rawInput: string | undefined
  rawLocations: unknown[]
  diffs: AcpToolFileDiff[]
  diffBytes: number
  rawOutput: unknown
  lastUpdateRaw?: ContentItem
  /** Last rendered content text for this call. */
  text: string
  /** Bounded accumulated content across updates. */
  accumulated: string
  terminal: boolean
  syntheticId: boolean
  detailsChanged?: true
}

export interface ToolCallTrackerOptions {
  /** Monotonic prompt sequence used to build synthetic call ids. */
  readonly promptSeq: number
  readonly emit: (event: Extract<AcpEvent, { type: 'tool-start' | 'tool-update' }>) => void
  readonly logger?: AcpLogger
  readonly dialect?: BackendDialect
}

/** Tracks every tool call observed during one ACP prompt. */
export class ToolCallTracker {
  private readonly records = new Map<string, ToolRecord>()
  private readonly order: string[] = []
  private synthetic = 0
  private readonly options: ToolCallTrackerOptions

  constructor(options: ToolCallTrackerOptions) {
    this.options = options
  }

  /** Number of tracked calls (diagnostics/tests). */
  get size(): number {
    return this.records.size
  }

  /** Look up a tracked call record (read-only view for tests). */
  get(callId: string): Readonly<ToolRecord> | undefined {
    return this.records.get(callId)
  }

  /** Ids still open (no terminal status yet). */
  openCallIds(): readonly string[] {
    return this.order.filter(callId => this.records.get(callId)?.terminal !== true)
  }

  /** Handle one `tool_call` session update. */
  handleToolCall(update: ContentItem): void {
    let callId = stringField(update['toolCallId'])
    if (callId === undefined || callId === '') {
      callId = this.syntheticId()
      this.options.logger?.warn(`ACP tool_call without toolCallId; using synthetic id ${callId}`)
    }
    const existing = this.records.get(callId)
    if (existing !== undefined) {
      this.applyUpdate(existing, update, true)
      return
    }

    const title = stringField(update['title']) ?? stringField(update['name']) ?? 'ACP tool'
    const kind = stringField(update['kind'])
    const rawInput = boundedRawInput(update['rawInput'], kind === 'question' ? MAX_QUESTION_BYTES : RAW_INPUT_LIMIT)
    const rawLocations = Array.isArray(update['locations']) ? [...update['locations']] : []
    const record: ToolRecord = {
      callId,
      title,
      kind,
      status: 'pending',
      rawInput,
      rawLocations,
      diffs: [],
      diffBytes: 0,
      rawOutput: undefined,
      lastUpdateRaw: update,
      text: '',
      accumulated: '',
      terminal: false,
      syntheticId: false,
    }
    this.records.set(callId, record)
    this.order.push(callId)
    const inferred = inferToolKind({ kind, title, rawInput })
    const startKind = kind ?? (inferred !== 'other' ? inferred : undefined)
    this.options.emit({
      type: 'tool-start',
      callId,
      title,
      ...startKind === undefined ? {} : { kind: startKind },
      ...record.rawInput === undefined ? {} : { rawInput: record.rawInput },
    })
    this.applyUpdate(record, update, false)
  }

  /** Handle one `tool_call_update` session update (upsert-compatible). */
  handleToolCallUpdate(update: ContentItem): void {
    let callId = stringField(update['toolCallId'])
    if (callId === undefined || callId === '') {
      callId = this.syntheticId()
      this.options.logger?.warn(`ACP tool_call_update without toolCallId; using synthetic id ${callId}`)
    }
    let record = this.records.get(callId)
    if (record === undefined) {
      const title = stringField(update['title']) ?? stringField(update['name']) ?? 'ACP tool'
      const kind = stringField(update['kind'])
      const rawInput = boundedRawInput(update['rawInput'])
      record = {
        callId,
        title,
        kind,
        status: 'pending',
        rawInput,
        rawLocations: Array.isArray(update['locations']) ? [...update['locations']] : [],
        diffs: [],
        diffBytes: 0,
        rawOutput: undefined,
        lastUpdateRaw: update,
        text: '',
        accumulated: '',
        terminal: false,
        syntheticId: false,
      }
      this.records.set(callId, record)
      this.order.push(callId)
      const inferred = inferToolKind({ kind, title, rawInput })
      const startKind = kind ?? (inferred !== 'other' ? inferred : undefined)
      this.options.emit({
        type: 'tool-start',
        callId,
        title: record.title,
        ...startKind === undefined ? {} : { kind: startKind },
        ...record.rawInput === undefined ? {} : { rawInput: record.rawInput },
      })
    }
    this.applyUpdate(record, update, true)
  }

  /** Handle one ACP v2 `tool_call_content_chunk` session update. */
  handleToolCallContentChunk(update: ContentItem): void {
    const callId = stringField(update['toolCallId'])
    if (callId === undefined || callId === '') return
    const contentItem = typeof update['content'] === 'object' && update['content'] !== null
      ? update['content'] as ContentItem
      : undefined
    if (contentItem === undefined) return
    let record = this.records.get(callId)
    if (record === undefined) {
      record = {
        callId,
        title: 'ACP tool',
        kind: undefined,
        status: 'in_progress',
        rawInput: undefined,
        rawLocations: [],
        diffs: [],
        diffBytes: 0,
        rawOutput: undefined,
        lastUpdateRaw: update,
        text: '',
        accumulated: '',
        terminal: false,
        syntheticId: false,
      }
      this.records.set(callId, record)
      this.order.push(callId)
      this.options.emit({ type: 'tool-start', callId, title: record.title })
    }
    if (record.terminal) return
    collectStructuredDiffs([contentItem], record)
    const rendered = renderToolContent([contentItem], OUTPUT_TEXT_LIMIT)
    if (rendered === '') return
    record.text = rendered
    record.accumulated = truncateUtf8(record.accumulated === '' ? rendered : `${record.accumulated}${rendered}`, OUTPUT_TEXT_LIMIT)
    this.options.emit({
      type: 'tool-update',
      callId: record.callId,
      status: record.status,
      text: record.accumulated,
    })
  }

  /** Close every still-open call with one status; safe to call repeatedly. */
  settleAll(status: AcpToolUpdateStatus, text?: string): void {
    for (const callId of this.openCallIds()) {
      const record = this.records.get(callId)
      if (record === undefined) continue
      record.status = status
      record.terminal = true
      const fallback = text ?? (record.text !== '' ? record.text : record.accumulated !== '' ? record.accumulated : status === 'failed' ? 'Tool failed' : status === 'cancelled' ? 'Cancelled' : '')
      const details = buildDetails(record, this.options.dialect)
      this.options.emit({
        type: 'tool-update',
        callId,
        status,
        ...fallback === '' ? {} : { text: truncateUtf8(fallback, OUTPUT_TEXT_LIMIT) },
        ...(details === undefined ? {} : { details }),
      })
    }
  }

  private applyUpdate(record: ToolRecord, update: ContentItem, allowTitleUpdate: boolean): void {
    if (record.terminal) {
      this.options.logger?.debug(`ACP: ignoring late update for settled tool call ${record.callId}`)
      return
    }
    record.lastUpdateRaw = update
    const previousTitle = record.title
    const previousKind = record.kind
    const previousInput = record.rawInput
    if (allowTitleUpdate) {
      const title = stringField(update['title']) ?? stringField(update['name'])
      if (title !== undefined && title !== '') record.title = title
      const kind = stringField(update['kind'])
      if (kind !== undefined) record.kind = kind
      const rawInput = boundedRawInput(update['rawInput'])
      if (rawInput !== undefined) record.rawInput = rawInput
      if (previousTitle !== record.title || previousKind !== record.kind || previousInput !== record.rawInput) {
        record.detailsChanged = true
      }
      if (Array.isArray(update['locations']) && update['locations'].length > 0) {
        record.rawLocations.push(...update['locations'])
      }
    }

    const content = Array.isArray(update['content']) ? (update['content'] as ContentItem[]) : undefined
    if (content !== undefined) {
      collectStructuredDiffs(content, record)
      const rendered = renderToolContent(content, OUTPUT_TEXT_LIMIT)
      if (rendered !== '') {
        record.text = rendered
        record.accumulated = truncateUtf8(record.accumulated === '' ? rendered : `${record.accumulated}\n${rendered}`, OUTPUT_TEXT_LIMIT)
      }
    }

    if (update['rawOutput'] !== undefined) {
      record.rawOutput = update['rawOutput']
    }

    const rawStatus = stringField(update['status'])
    const status = normalizeStatus(rawStatus) ?? (rawStatus === undefined ? record.status : undefined)
    if (rawStatus !== undefined && status === undefined) {
      this.options.logger?.debug(`ACP: ignoring unknown tool status "${rawStatus}" for ${record.callId}`)
    }
    const nextStatus = status ?? record.status
    record.status = nextStatus

    if (nextStatus === 'completed' || nextStatus === 'failed' || nextStatus === 'cancelled') {
      record.terminal = true
      const rawOutputSerialized = update['rawOutput'] === undefined ? '' : boundedRawInput(update['rawOutput']) ?? ''
      const text = record.text !== '' ? record.text : record.accumulated !== '' ? record.accumulated : rawOutputSerialized
      const effective = text !== '' ? text : nextStatus === 'failed' ? 'Tool failed' : nextStatus === 'cancelled' ? 'Cancelled' : ''
      const details = buildDetails(record, this.options.dialect)
      this.options.emit({
        type: 'tool-update',
        callId: record.callId,
        status: nextStatus,
        ...effective === '' ? {} : { text: truncateUtf8(effective, OUTPUT_TEXT_LIMIT) },
        ...update['rawOutput'] === undefined ? {} : { rawOutput: rawOutputSerialized },
        ...(details === undefined ? {} : { details }),
      })
      return
    }

    // Non-terminal update: surface streaming progress (bounded) to the binding.
    if (record.text !== '' || record.accumulated !== '') {
      this.options.emit({
        type: 'tool-update',
        callId: record.callId,
        status: nextStatus,
        text: truncateUtf8(record.text !== '' ? record.text : record.accumulated, OUTPUT_TEXT_LIMIT),
      })
    }
  }

  private syntheticId(): string {
    this.synthetic += 1
    return `acp_call_${String(this.options.promptSeq)}_${String(this.synthetic)}`
  }
}

function collectStructuredDiffs(content: readonly ContentItem[], record: ToolRecord): void {
  for (const item of content) {
    if (stringField(item['type']) !== 'diff') continue
    if (record.diffs.length >= MAX_DIFF_FILES) break
    const path = stringField(item['path'])
    if (path === undefined || path === '') continue
    const oldText = typeof item['oldText'] === 'string' ? item['oldText'] : null
    const newText = typeof item['newText'] === 'string' ? item['newText'] : ''
    const entryBytes = Buffer.byteLength(path, 'utf8')
      + (oldText === null ? 0 : Buffer.byteLength(oldText, 'utf8'))
      + Buffer.byteLength(newText, 'utf8')
    if (record.diffBytes + entryBytes > STRUCTURED_DIFF_LIMIT) continue
    record.diffBytes += entryBytes
    record.diffs.push({ path, oldText, newText })
  }
}

function buildDetails(record: ToolRecord, dialect: BackendDialect | undefined): AcpToolDetails | undefined {
  const parsedIn = safeParseJsonRecord(record.rawInput)
  const inferred = inferToolKind({
    kind: record.kind,
    title: record.title,
    rawInput: record.rawInput,
    hasDiffs: record.diffs.length > 0,
  })
  const locations: AcpToolLocation[] | undefined = extractToolLocations(
    record.rawLocations.length > 0 ? record.rawLocations : undefined,
    parsedIn,
    record.diffs.length > 0 ? record.diffs : undefined,
  )
  const outputText = record.text !== '' ? record.text : record.accumulated !== '' ? record.accumulated : undefined
  const meta = extractKindMetadata({
    kind: inferred,
    title: record.title,
    rawInput: record.rawInput,
    rawOutput: record.rawOutput,
    ...(outputText === undefined ? {} : { text: outputText }),
    locations,
    diffs: record.diffs.length > 0 ? record.diffs : undefined,
  })
  const hasStructured = locations !== undefined
    || meta.diffs !== undefined
    || meta.terminal !== undefined
    || meta.read !== undefined
    || meta.search !== undefined
    || meta.web !== undefined
    || meta.plan !== undefined
    || meta.task !== undefined
    || inferred === 'plan'
    || (record.kind === undefined && inferred !== 'other')

  if (!record.detailsChanged && !hasStructured && dialect?.normalizeToolCall === undefined) {
    return undefined
  }
  const effectiveKind = inferred === 'plan'
    ? 'plan'
    : (record.kind ?? (inferred !== 'other' ? inferred : undefined))
  let base: AcpToolDetails = {
    title: record.title,
    ...(effectiveKind === undefined ? {} : { kind: effectiveKind }),
    ...(record.rawInput === undefined ? {} : { rawInput: record.rawInput }),
    ...(locations === undefined ? {} : { locations }),
    ...(meta.diffs === undefined ? {} : { diffs: meta.diffs }),
    ...(meta.terminal === undefined ? {} : { terminal: meta.terminal }),
    ...(meta.read === undefined ? {} : { read: meta.read }),
    ...(meta.search === undefined ? {} : { search: meta.search }),
    ...(meta.web === undefined ? {} : { web: meta.web }),
    ...(meta.plan === undefined ? {} : { plan: meta.plan }),
    ...(meta.task === undefined ? {} : { task: meta.task }),
  }
  if (dialect?.normalizeToolCall !== undefined) {
    base = dialect.normalizeToolCall(record.lastUpdateRaw ?? {}, base)
  }
  return base
}

/** Serialize arbitrary ACP input/output safely and truncate to 16 KiB. */
export function boundedRawInput(value: unknown, maxBytes = RAW_INPUT_LIMIT): string | undefined {
  if (value === undefined) return undefined
  return truncateUtf8(safeStringify(value), maxBytes)
}

/** Cycle/BigInt-safe JSON serialization, falling back to `String(value)`. */
export function safeStringify(value: unknown): string {
  const seen = new WeakSet<object>()
  try {
    const text = JSON.stringify(value, (_key, current: unknown) => {
      if (typeof current === 'bigint') return `${current.toString()}n`
      if (typeof current === 'object' && current !== null) {
        if (seen.has(current)) return '[circular]'
        seen.add(current)
      }
      return current
    })
    return text ?? String(value)
  } catch {
    try {
      return String(value)
    } catch {
      return '[unserializable]'
    }
  }
}

/** Truncate a UTF-8 string to a byte budget without splitting a code point. */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  const buffer = Buffer.from(text, 'utf8')
  if (buffer.length <= maxBytes) return text
  let end = maxBytes
  while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end -= 1
  return `${buffer.subarray(0, end).toString('utf8')}\n[truncated: ${String(buffer.length)} bytes total]`
}

/** Render ACP tool-call content items to bounded plain text. */
export function renderToolContent(content: readonly ContentItem[], maxBytes: number): string {
  const parts: string[] = []
  let used = 0
  for (const item of content) {
    const rendered = renderContentItem(item, Math.max(0, maxBytes - used))
    if (rendered === '') continue
    parts.push(rendered)
    used += Buffer.byteLength(rendered, 'utf8')
    if (used >= maxBytes) break
  }
  return truncateUtf8(parts.join('\n'), maxBytes)
}

function renderContentItem(item: ContentItem, budget: number): string {
  if (budget <= 0) return ''
  const type = stringField(item['type'])
  if (type === 'content') {
    return renderContentBlock(item['content'], budget)
  }
  if (type === 'diff') {
    const path = stringField(item['path']) ?? 'file'
    const oldText = typeof item['oldText'] === 'string' ? item['oldText'] : null
    const newText = typeof item['newText'] === 'string' ? item['newText'] : ''
    const header = oldText === null ? `--- /dev/null\n+++ ${path}` : `--- ${path}\n+++ ${path}`
    const snippet = truncateUtf8(renderDiffSnippet(oldText, newText), Math.max(0, budget - header.length - 1))
    return snippet === '' ? header : `${header}\n${snippet}`
  }
  if (type === 'terminal') {
    return `[terminal output: ${stringField(item['terminalId']) ?? 'unknown'}]`
  }
  return boundedRawInput(item) ?? ''
}

function renderContentBlock(block: unknown, budget: number): string {
  if (typeof block !== 'object' || block === null) return boundedRawInput(block) ?? ''
  const record = block as ContentItem
  const type = stringField(record['type'])
  switch (type) {
    case 'text':
      return truncateUtf8(String(record['text'] ?? ''), budget)
    case 'resource_link': {
      const name = stringField(record['name']) ?? stringField(record['title']) ?? 'resource'
      return truncateUtf8(`[resource: ${name} (${stringField(record['uri']) ?? ''})]`, budget)
    }
    case 'resource': {
      const resource = typeof record['resource'] === 'object' && record['resource'] !== null
        ? record['resource'] as ContentItem
        : {}
      const uri = stringField(resource['uri']) ?? ''
      if (typeof resource['text'] === 'string') return truncateUtf8(resource['text'], budget)
      return truncateUtf8(`[binary resource: ${uri}]`, budget)
    }
    case 'image':
      return '[image content omitted in v1]'
    case 'audio':
      return '[audio content omitted in v1]'
    default:
      return truncateUtf8(boundedRawInput(block) ?? '', budget)
  }
}

function renderDiffSnippet(oldText: string | null, newText: string): string {
  const before = oldText === null ? [] : oldText.split('\n').slice(0, 40).map(line => `-${line}`)
  const after = newText.split('\n').slice(0, 40).map(line => `+${line}`)
  return [...before, ...after].join('\n')
}

function normalizeStatus(value: string | undefined): AcpToolUpdateStatus | undefined {
  switch (value) {
    case 'pending':
    case 'in_progress':
    case 'paused':
    case 'completed':
    case 'failed':
    case 'cancelled':
      return value
    default:
      return undefined
  }
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}
