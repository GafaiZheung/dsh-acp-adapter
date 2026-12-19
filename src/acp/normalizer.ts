/**
 * ACP `session/update` → normalized `AcpEvent` translation.
 *
 * Handles every ACP v1 `sessionUpdate` variant. The forward-compatibility rule is
 * load-bearing: an unknown discriminator is logged and ignored, never raised as a
 * protocol error, because backends keep adding non-breaking update kinds.
 *
 * `session/load` replay suppression: while a load request is in flight the agent
 * replays the whole conversation as ordinary `session/update` notifications. Those
 * must not be ingested (the DSH session log already owns the transcript). Live
 * context-occupancy metadata can still be retained during load.
 *
 * `usage_update` deliberately does NOT map to a DSH `usage` chunk: ACP's
 * `{ used, size }` is context-window occupancy, not this call's token delta.
 * Usage is emitted only from `PromptResponse.usage` (see client.ts).
 */
import type { AcpAvailableCommand, AcpContextUsage, AcpEvent, AcpLogger, AcpSessionCost } from './types'
import {
  parseWith,
  sessionUpdateEnvelopeSchema,
  stateUpdateSchema,
  terminalOutputChunkSchema,
  terminalUpdateSchema,
  toolCallContentChunkSchema,
  usageCostSchema,
} from './wire-schema'
import type {
  SessionUpdate,
  StateUpdatePayload,
  TerminalOutputChunkPayload,
  TerminalUpdatePayload,
  ToolCallContentChunkPayload,
} from './wire-schema'
import type { ToolCallTracker } from './tool-tracker'

export interface NormalizerOptions {
  readonly logger?: AcpLogger
  readonly emit: (event: AcpEvent) => void
  /** Tracker for the active prompt; replaced per prompt. */
  tracker: ToolCallTracker
  readonly label?: string
  readonly onConfigOptions?: (options: readonly unknown[]) => void
  readonly onMode?: (mode: string) => void
  readonly onContextUsage?: (sessionId: string, usage: AcpContextUsage) => void
  /** Cumulative session cost from `usage_update.cost`. */
  readonly onSessionCost?: (sessionId: string, cost: AcpSessionCost) => void
  /** Optional extensibility `_meta` object attached to `usage_update`. */
  readonly onUsageMeta?: (sessionId: string, meta: Readonly<Record<string, unknown>>) => void
  /** Backend-generated title from `session_info_update` (also during load replay). */
  readonly onSessionInfo?: (sessionId: string, title: string) => void
  /** Backend-advertised slash commands from `available_commands_update`. */
  readonly onAvailableCommands?: (commands: readonly AcpAvailableCommand[]) => void
  /** ACP v2 `state_update` notifications. */
  readonly onStateUpdate?: (sessionId: string, update: StateUpdatePayload) => void
  /** ACP v2 `terminal_update` notifications. */
  readonly onTerminalUpdate?: (sessionId: string, update: TerminalUpdatePayload) => void
  /** ACP v2 `terminal_output_chunk` notifications. */
  readonly onTerminalOutputChunk?: (sessionId: string, chunk: TerminalOutputChunkPayload) => void
  /** ACP v2 raw `tool_call_update` hook (for background task tracking across turns). */
  readonly onToolCallUpdate?: (sessionId: string, update: Record<string, unknown>) => void
  /** ACP v2 raw `tool_call_content_chunk` hook (for background task output streaming). */
  readonly onToolCallContentChunk?: (sessionId: string, chunk: ToolCallContentChunkPayload) => void
  /** ACP v2 `subagent_update` notifications. */
  readonly onSubagentUpdate?: (sessionId: string, update: Record<string, unknown>) => void
}

type UpdateRecord = SessionUpdate & Record<string, unknown>

/** Translates one ACP session's updates into normalized events. */
export class AcpNormalizer {
  private readonly logger: AcpLogger | undefined
  private readonly emitEvent: (event: AcpEvent) => void
  private readonly label: string
  private tracker: ToolCallTracker
  private suppressing = false
  private lastPlan: readonly unknown[] | undefined
  private configOptions: unknown
  private currentMode: string | undefined
  private availableCommands: readonly AcpAvailableCommand[] = []
  private readonly streamedMessageIds = new Set<string>()
  private readonly streamedThoughtIds = new Set<string>()

  constructor(private readonly options: NormalizerOptions) {
    this.logger = options.logger
    this.emitEvent = options.emit
    this.tracker = options.tracker
    this.label = options.label ?? 'ACP'
  }

  /** Swap the tracker when a new prompt starts. */
  setTracker(tracker: ToolCallTracker): void {
    this.tracker = tracker
    this.streamedMessageIds.clear()
    this.streamedThoughtIds.clear()
  }

  /** Drop (`true`) or resume (`false`) updates while `session/load` replays history. */
  setReplaySuppression(suppressing: boolean): void {
    this.suppressing = suppressing
  }

  get isSuppressing(): boolean {
    return this.suppressing
  }

  /** Most recent ACP plan (v1 records it for diagnostics; no session event is faked). */
  get lastPlanEntries(): readonly unknown[] | undefined {
    return this.lastPlan
  }

  /** Most recent ACP config options (v2 composer integration). */
  get lastConfigOptions(): unknown {
    return this.configOptions
  }

  /** Current ACP mode id, when the backend reports one. */
  get currentModeId(): string | undefined {
    return this.currentMode
  }

  /** Most recent backend-advertised slash commands (`available_commands_update`). */
  get lastAvailableCommands(): readonly AcpAvailableCommand[] {
    return this.availableCommands
  }

  /** Handle an update and return its validated session ID. */
  handleUpdate(params: unknown): string {
    const envelope = parseWith(sessionUpdateEnvelopeSchema, params, this.label)
    if (envelope.update.sessionUpdate === 'session_info_update') {
      // Title updates are live metadata, not replayed transcript content: a
      // `session/load` replay must still restore the backend's current title.
      const title = typeof envelope.update['title'] === 'string' ? envelope.update['title'].trim() : ''
      if (title !== '') {
        try {
          this.options.onSessionInfo?.(envelope.sessionId, title)
        } catch (error) {
          this.logger?.warn(`${this.label}: session title callback failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    if (envelope.update.sessionUpdate === 'usage_update') {
      const { used, size, cost, _meta } = envelope.update
      if (typeof used === 'number' && Number.isSafeInteger(used) && used >= 0
        && typeof size === 'number' && Number.isSafeInteger(size) && size > 0) {
        this.options.onContextUsage?.(envelope.sessionId, { used, size })
      }
      if (cost !== undefined && cost !== null) {
        const parsedCost = usageCostSchema.safeParse(cost)
        if (parsedCost.success) {
          this.options.onSessionCost?.(envelope.sessionId, {
            amount: parsedCost.data.amount,
            currency: parsedCost.data.currency,
          })
        }
      }
      if (!this.suppressing && typeof _meta === 'object' && _meta !== null && !Array.isArray(_meta)) {
        this.options.onUsageMeta?.(envelope.sessionId, _meta as Record<string, unknown>)
      }
    } else if (this.suppressing) {
      this.logger?.debug(`${this.label}: suppressed replayed update ${envelope.update.sessionUpdate}`)
    } else {
      this.dispatch(envelope.sessionId, envelope.update as UpdateRecord)
    }
    return envelope.sessionId
  }

  private dispatch(sessionId: string, update: UpdateRecord): void {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const messageId = typeof update['messageId'] === 'string' ? update['messageId'] : undefined
        if (messageId !== undefined) this.streamedMessageIds.add(messageId)
        const text = extractContentText(update['content'])
        if (text !== '') this.emitEvent({ type: 'text', text })
        return
      }
      case 'agent_message': {
        const messageId = typeof update['messageId'] === 'string' ? update['messageId'] : undefined
        if (messageId !== undefined && this.streamedMessageIds.has(messageId)) return
        const text = extractContentText(update['content'])
        if (text !== '') {
          if (messageId !== undefined) this.streamedMessageIds.add(messageId)
          this.emitEvent({ type: 'text', text })
        }
        return
      }
      case 'agent_thought_chunk': {
        const messageId = typeof update['messageId'] === 'string' ? update['messageId'] : undefined
        if (messageId !== undefined) this.streamedThoughtIds.add(messageId)
        const text = extractContentText(update['content'])
        if (text !== '') this.emitEvent({ type: 'thought', text })
        return
      }
      case 'agent_thought': {
        const messageId = typeof update['messageId'] === 'string' ? update['messageId'] : undefined
        if (messageId !== undefined && this.streamedThoughtIds.has(messageId)) return
        const text = extractContentText(update['content'])
        if (text !== '') {
          if (messageId !== undefined) this.streamedThoughtIds.add(messageId)
          this.emitEvent({ type: 'thought', text })
        }
        return
      }
      case 'tool_call':
        this.tracker.handleToolCall(update)
        return
      case 'tool_call_update':
        this.tracker.handleToolCallUpdate(update)
        this.options.onToolCallUpdate?.(sessionId, update)
        return
      case 'tool_call_content_chunk': {
        this.tracker.handleToolCallContentChunk(update)
        const parsed = toolCallContentChunkSchema.safeParse(update)
        if (parsed.success) this.options.onToolCallContentChunk?.(sessionId, parsed.data)
        return
      }
      case 'state_update': {
        const parsed = stateUpdateSchema.safeParse(update)
        if (parsed.success) {
          this.options.onStateUpdate?.(sessionId, parsed.data)
        } else {
          this.logger?.debug(`${this.label}: ignored malformed state_update`)
        }
        return
      }
      case 'terminal_update': {
        const parsed = terminalUpdateSchema.safeParse(update)
        if (parsed.success) {
          this.options.onTerminalUpdate?.(sessionId, parsed.data)
        } else {
          this.logger?.debug(`${this.label}: ignored malformed terminal_update`)
        }
        return
      }
      case 'terminal_output_chunk': {
        const parsed = terminalOutputChunkSchema.safeParse(update)
        if (parsed.success) {
          this.options.onTerminalOutputChunk?.(sessionId, parsed.data)
        } else {
          this.logger?.debug(`${this.label}: ignored malformed terminal_output_chunk`)
        }
        return
      }
      case 'subagent_update':
        this.options.onSubagentUpdate?.(sessionId, update)
        return
      case 'plan': {
        const entries = Array.isArray(update['entries']) ? update['entries'] as readonly unknown[] : []
        this.lastPlan = entries
        this.emitEvent({ type: 'plan', entries })
        return
      }
      case 'plan_update': {
        const planObj = typeof update['plan'] === 'object' && update['plan'] !== null
          ? update['plan'] as Record<string, unknown>
          : undefined
        if (planObj?.['type'] === 'items' && Array.isArray(planObj['entries'])) {
          const entries = planObj['entries'] as readonly unknown[]
          this.lastPlan = entries
          this.emitEvent({ type: 'plan', entries })
        } else {
          this.logger?.debug(`${this.label}: ignored non-item plan_update`)
        }
        return
      }
      case 'config_option_update':
        this.configOptions = update['configOptions'] ?? update['configOption'] ?? update
        if (Array.isArray(this.configOptions)) this.options.onConfigOptions?.(this.configOptions)
        this.logger?.debug(`${this.label}: recorded config option update`)
        return
      case 'current_mode_update': {
        const mode = typeof update['currentModeId'] === 'string' ? update['currentModeId'] : undefined
        this.currentMode = mode
        if (mode !== undefined) this.options.onMode?.(mode)
        this.logger?.debug(`${this.label}: current mode is now ${mode ?? 'unknown'}`)
        return
      }
      case 'session_info_update':
        // Handled before dispatch (including during load replay).
        return
      case 'available_commands_update': {
        const rawList = Array.isArray(update['availableCommands'])
          ? update['availableCommands']
          : Array.isArray(update['commands'])
            ? update['commands']
            : []
        const commands: AcpAvailableCommand[] = []
        for (const entry of rawList) {
          if (typeof entry !== 'object' || entry === null) continue
          const rec = entry as Record<string, unknown>
          const name = typeof rec['name'] === 'string' ? rec['name'].trim() : ''
          if (name === '') continue
          const desc = typeof rec['description'] === 'string' && rec['description'].trim() !== ''
            ? rec['description'].trim()
            : undefined
          const inputObj = typeof rec['input'] === 'object' && rec['input'] !== null
            ? rec['input'] as Record<string, unknown>
            : undefined
          const inputHint = typeof inputObj?.['hint'] === 'string' && inputObj['hint'].trim() !== ''
            ? inputObj['hint'].trim()
            : undefined
          commands.push({
            name,
            ...(desc === undefined ? {} : { description: desc }),
            ...(inputHint === undefined ? {} : { inputHint }),
          })
        }
        this.availableCommands = commands
        this.options.onAvailableCommands?.(commands)
        this.logger?.debug(`${this.label}: recorded ${String(commands.length)} available commands`)
        return
      }
      case 'user_message':
      case 'user_message_chunk':
      case 'plan_removed':
      case 'compaction_update':
      case 'compaction_summary_chunk':
      case 'replay_complete':
      case 'cursor_update':
        this.logger?.debug(`${this.label}: ignored update ${String(update.sessionUpdate)}`)
        return
      default:
        this.logger?.debug(`${this.label}: unknown session update ${String(update.sessionUpdate)} ignored`)
        return
    }
  }
}

/** Extract display text from one ACP `ContentBlock`. */
export function extractContentText(content: unknown): string {
  if (content === undefined || content === null) return ''
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map(extractContentText).filter(text => text !== '').join('')
  }
  if (typeof content !== 'object') return ''
  const record = content as Record<string, unknown>
  const type = typeof record['type'] === 'string' ? record['type'] : undefined
  switch (type) {
    case 'text':
      return typeof record['text'] === 'string' ? record['text'] : ''
    case 'resource_link': {
      const name = typeof record['name'] === 'string' ? record['name'] : typeof record['title'] === 'string' ? record['title'] : 'resource'
      const uri = typeof record['uri'] === 'string' ? record['uri'] : ''
      return `[resource: ${name} (${uri})]`
    }
    case 'resource': {
      const resource = typeof record['resource'] === 'object' && record['resource'] !== null
        ? record['resource'] as Record<string, unknown>
        : {}
      if (typeof resource['text'] === 'string') return resource['text']
      const uri = typeof resource['uri'] === 'string' ? resource['uri'] : ''
      return `[binary resource: ${uri}]`
    }
    case 'image':
      return '[image content omitted in v1]'
    case 'audio':
      return '[audio content omitted in v1]'
    default:
      return ''
  }
}
