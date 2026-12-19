/**
 * Agent-scoped ACP backend slash-command registration and conflict isolation.
 *
 * Registers backend-advertised slash commands (such as Antigravity's `/grill-me`,
 * `/boost`, `/teamwork`, workspace skills, or Claude/Codex/OpenCode commands)
 * strictly on the ACP session's `agent.ctx` (`ScopedLayers`), so:
 * - non-ACP DSH sessions and sessions using other ACP backends never see them;
 * - DSH client-owned `commandUi` contributions (`/model`, `/file`) and Host
 *   built-in or third-party commands (`/plan`, `/compact`, `/goal`, `/acp-*`, …)
 *   are NEVER shadowed or broken — colliding backend commands are exposed under
 *   a conflict-free backend-prefixed alias (e.g. `/agy-plan`, `/agy-compact`)
 *   whose handler still sends the backend's original `/plan` or `/compact`;
 * - non-`[a-z0-9_-]` plugin/MCP command names (e.g. `commit-commands:commit`)
 *   are safely sanitized for DSH's `COMMAND_NAME` regex while preserving the
 *   exact wire token when forwarding to ACP.
 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, FileBlock, ImageBlock } from '@deepseek-ai/dsh-llm'
import type { AcpAvailableCommand, AcpLogger } from './acp/types'

/** Exact command-name grammar enforced by `@deepseek-ai/dsh-commands`. */
const DSH_COMMAND_NAME_RE = /^[a-z][a-z0-9_-]*$/u
const MAX_COMMAND_NAME_LENGTH = 64
const MAX_REGISTERED_BACKEND_COMMANDS = 128
const DEFAULT_INPUT_HINT = 'Optional arguments (or press Enter)'

/**
 * Client-owned `ctx.commandUi.register(...)` contributions in DSH.
 * Registering a Host command with any of these names causes DSH's browser `/`
 * menu (`CommandUiRuntime.candidates`) to throw a collision error.
 */
export const RESERVED_CLIENT_COMMAND_NAMES: ReadonlySet<string> = new Set([
  'model',
  'file',
])

/**
 * First-party DSH Host commands that must never be shadowed by backend commands
 * even if our plugin mounts before another Host plugin registers them.
 */
export const RESERVED_HOST_BUILTIN_COMMAND_NAMES: ReadonlySet<string> = new Set([
  'goal',
  'plan',
  'compact',
  'feedback',
  'permission',
  'export',
  'timeline',
])

export interface ResolvedBackendCommand {
  /** Registered DSH slash command name without leading `/`. */
  readonly dshName: string
  /** Original wire command name sent to the ACP backend without leading `/`. */
  readonly wireName: string
  /** Guaranteed non-empty description displayed in DSH's `/` menu. */
  readonly description: string
  /** Guaranteed non-empty hint displayed in DSH's composer command chip. */
  readonly inputHint: string
  /** True when `dshName !== wireName` (collision prefix or character sanitization). */
  readonly aliased: boolean
  /** True when a collision with a reserved DSH command forced prefixing. */
  readonly avoidedCollision: boolean
}

export interface ResolveBackendCommandsInput {
  readonly commands: readonly AcpAvailableCommand[]
  readonly backendId: string
  readonly backendLabel: string
  readonly slashPrefix?: string
  /** Dynamic Host command names already active on the agent outside this registrar. */
  readonly dynamicReserved?: ReadonlySet<string>
}

interface AgentCommandInvocation {
  agent: Agent
  rawInput: string
  attachments: readonly (FileBlock | ImageBlock)[]
  signal: AbortSignal
}

interface AgentCommandResult {
  kind: 'success' | 'error'
  text?: string
}

export interface AgentCommandsFace {
  register(definition: {
    name: string
    description: string
    input?: { hint: string; attachments?: true }
    recordInput?: boolean
    handler: (invocation: AgentCommandInvocation) => Promise<AgentCommandResult> | AgentCommandResult
  }): () => void
  list?(agent: Agent): readonly { readonly name: string }[]
}

export interface BackendCommandBindingFace {
  readonly paused: boolean
  readonly promptOpen: boolean
}

export interface BackendCommandRegistrarOptions {
  readonly agent: Agent
  readonly backendId: string
  readonly backendLabel: string
  readonly slashPrefix?: string
  readonly enabled: boolean
  readonly logger: AcpLogger
  readonly getBinding: () => BackendCommandBindingFace | undefined
  readonly supportsImages: () => boolean | undefined
}

/** Check whether a candidate DSH command name is reserved by DSH or this plugin. */
export function isReservedDshCommandName(
  name: string,
  dynamicReserved?: ReadonlySet<string>,
): boolean {
  return name === 'acp'
    || name.startsWith('acp-')
    || RESERVED_CLIENT_COMMAND_NAMES.has(name)
    || RESERVED_HOST_BUILTIN_COMMAND_NAMES.has(name)
    || (dynamicReserved?.has(name) ?? false)
}

/** Normalize a backend prefix (`agy`, `claude`, `codex`, …) into a valid DSH command prefix. */
export function normalizeSlashPrefix(prefix: string | undefined, backendId: string): string {
  const raw = (prefix?.trim() || backendId.trim() || 'ext')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/^[^a-z]+/u, '')
    .replace(/-+$/u, '')
    .slice(0, 20)
  if (raw === '' || raw === 'acp' || raw.startsWith('acp-') || !DSH_COMMAND_NAME_RE.test(raw)) {
    return 'ext'
  }
  return raw
}

function sanitizeSegment(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/-{2,}/gu, '-')
    .replace(/^-+|-+$/gu, '')
}

function trimToMaxLength(candidate: string): string {
  return candidate.slice(0, MAX_COMMAND_NAME_LENGTH).replace(/-+$/u, '')
}

function buildPrefixedCandidate(prefix: string, segment: string, suffix?: string): string {
  const cleanSegment = segment.replace(/^[-_]+/u, '')
  const tail = suffix === undefined ? '' : `-${suffix}`
  const maxBody = Math.max(1, MAX_COMMAND_NAME_LENGTH - prefix.length - 1 - tail.length)
  const body = cleanSegment.slice(0, maxBody).replace(/-+$/u, '')
  return trimToMaxLength(`${prefix}-${body === '' ? 'cmd' : body}${tail}`)
}

/**
 * Pure conflict-free mapping from backend-advertised ACP commands to DSH
 * agent-scoped slash command registrations.
 */
export function resolveBackendCommands(
  input: ResolveBackendCommandsInput,
): readonly ResolvedBackendCommand[] {
  const prefix = normalizeSlashPrefix(input.slashPrefix, input.backendId)
  const dynamicReserved = input.dynamicReserved
  const deduped = new Map<string, AcpAvailableCommand>()

  for (const command of input.commands) {
    const wireName = command.name.trim().replace(/^\/+/u, '')
    if (wireName === '' || /[\s\u0000-\u001f]/u.test(wireName)) continue
    const existing = deduped.get(wireName)
    if (existing === undefined) {
      deduped.set(wireName, {
        name: wireName,
        ...(command.description === undefined ? {} : { description: command.description }),
        ...(command.inputHint === undefined ? {} : { inputHint: command.inputHint }),
      })
    } else if ((existing.description === undefined || existing.description.trim() === '') && command.description?.trim()) {
      deduped.set(wireName, {
        name: wireName,
        description: command.description,
        ...(existing.inputHint !== undefined ? { inputHint: existing.inputHint } : command.inputHint === undefined ? {} : { inputHint: command.inputHint }),
      })
    }
  }

  const usedDshNames = new Set<string>()
  const resolved: ResolvedBackendCommand[] = []

  for (const command of deduped.values()) {
    if (resolved.length >= MAX_REGISTERED_BACKEND_COMMANDS) break
    const wireName = command.name
    const segment = sanitizeSegment(wireName)
    if (segment === '') continue

    const bareValid = DSH_COMMAND_NAME_RE.test(segment)
    const bareCandidate = bareValid ? trimToMaxLength(segment) : ''
    const bareReserved = bareCandidate !== '' && isReservedDshCommandName(bareCandidate, dynamicReserved)

    let dshName: string | undefined
    let avoidedCollision = false

    if (bareCandidate !== '' && !bareReserved && !usedDshNames.has(bareCandidate)) {
      dshName = bareCandidate
    } else {
      avoidedCollision = bareReserved
      const primary = buildPrefixedCandidate(prefix, segment)
      if (DSH_COMMAND_NAME_RE.test(primary) && !isReservedDshCommandName(primary, dynamicReserved) && !usedDshNames.has(primary)) {
        dshName = primary
      } else {
        for (let attempt = 2; attempt <= 9; attempt += 1) {
          const numbered = buildPrefixedCandidate(prefix, segment, String(attempt))
          if (DSH_COMMAND_NAME_RE.test(numbered) && !isReservedDshCommandName(numbered, dynamicReserved) && !usedDshNames.has(numbered)) {
            dshName = numbered
            break
          }
        }
      }
    }

    if (dshName === undefined) continue
    usedDshNames.add(dshName)

    const aliased = dshName !== wireName
    const rawDesc = command.description?.replace(/\s+/gu, ' ').trim() ?? ''
    const tag = aliased ? `[${input.backendLabel} · /${wireName}]` : `[${input.backendLabel}]`
    const description = rawDesc === '' ? `${tag} Run /${wireName}` : `${tag} ${rawDesc}`
    const rawHint = command.inputHint?.replace(/\s+/gu, ' ').trim() ?? ''
    const inputHint = rawHint === '' ? DEFAULT_INPUT_HINT : rawHint

    resolved.push({
      dshName,
      wireName,
      description,
      inputHint,
      aliased,
      avoidedCollision,
    })
  }

  return resolved
}

interface OwnedEntry {
  readonly resolved: ResolvedBackendCommand
  readonly dispose: () => void
}

/** Manages one ACP session's dynamically registered agent-scoped slash commands. */
export class BackendCommandRegistrar {
  private readonly agent: Agent
  private readonly backendId: string
  private readonly backendLabel: string
  private readonly slashPrefix: string | undefined
  private readonly logger: AcpLogger
  private readonly getBinding: BackendCommandRegistrarOptions['getBinding']
  private readonly supportsImages: BackendCommandRegistrarOptions['supportsImages']
  private readonly owned = new Map<string, OwnedEntry>()
  private enabled: boolean
  private lastSourceCommands: readonly AcpAvailableCommand[] = []
  private currentResolved: readonly ResolvedBackendCommand[] = []
  private disposed = false

  constructor(options: BackendCommandRegistrarOptions) {
    this.agent = options.agent
    this.backendId = options.backendId
    this.backendLabel = options.backendLabel
    this.slashPrefix = options.slashPrefix
    this.enabled = options.enabled
    this.logger = options.logger
    this.getBinding = options.getBinding
    this.supportsImages = options.supportsImages
  }

  /** Effective DSH slash-command mappings for diagnostics and `/acp-cmd list`. */
  get resolvedCommands(): readonly ResolvedBackendCommand[] {
    return this.currentResolved
  }

  /** Enable or disable registration live (e.g. from volatile plugin settings). */
  setEnabled(nextEnabled: boolean): void {
    if (this.disposed || this.enabled === nextEnabled) return
    this.enabled = nextEnabled
    if (!nextEnabled) {
      this.unregisterAll()
      return
    }
    this.sync(this.lastSourceCommands)
  }

  /** Reconcile the session's agent-scoped slash commands against the latest backend catalog. */
  sync(commands: readonly AcpAvailableCommand[]): void {
    if (this.disposed) return
    this.lastSourceCommands = commands
    const agentCommands = this.commandsService()
    const dynamicReserved = this.collectDynamicReserved(agentCommands)
    const nextList = resolveBackendCommands({
      commands,
      backendId: this.backendId,
      backendLabel: this.backendLabel,
      ...(this.slashPrefix === undefined ? {} : { slashPrefix: this.slashPrefix }),
      dynamicReserved,
    })
    this.currentResolved = nextList

    if (!this.enabled || agentCommands === undefined) {
      this.unregisterAll()
      return
    }

    const nextByName = new Map(nextList.map(entry => [entry.dshName, entry] as const))

    // Remove stale or changed entries first so replacement names register cleanly.
    for (const [dshName, owned] of [...this.owned.entries()]) {
      const replacement = nextByName.get(dshName)
      if (replacement !== undefined && sameRegistration(owned.resolved, replacement)) continue
      this.owned.delete(dshName)
      try {
        owned.dispose()
      } catch (error) {
        this.logger.debug?.(`acp-bridge: could not dispose backend command /${dshName}: ${errorMessage(error)}`)
      }
    }

    for (const entry of nextList) {
      if (this.owned.has(entry.dshName)) continue
      try {
        const dispose = agentCommands.register({
          name: entry.dshName,
          description: entry.description,
          input: { hint: entry.inputHint, attachments: true },
          recordInput: false,
          handler: invocation => this.execute(entry, invocation),
        })
        this.owned.set(entry.dshName, { resolved: entry, dispose })
      } catch (error) {
        this.logger.debug?.(`acp-bridge: skipped registering backend command /${entry.dshName} (wire /${entry.wireName}): ${errorMessage(error)}`)
      }
    }
  }

  /** Dispose every command registered by this session (idempotent). */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.unregisterAll()
    this.lastSourceCommands = []
    this.currentResolved = []
  }

  private unregisterAll(): void {
    for (const [dshName, owned] of [...this.owned.entries()]) {
      this.owned.delete(dshName)
      try {
        owned.dispose()
      } catch (error) {
        this.logger.debug?.(`acp-bridge: could not dispose backend command /${dshName}: ${errorMessage(error)}`)
      }
    }
  }

  private commandsService(): AgentCommandsFace | undefined {
    try {
      const service = (this.agent.ctx as { get?(name: string, required?: boolean): unknown } | undefined)?.get?.('commands', false)
      if (service !== undefined && typeof (service as AgentCommandsFace).register === 'function') {
        return service as AgentCommandsFace
      }
    } catch {
      /* agent context disposed or commands service unavailable */
    }
    return undefined
  }

  private collectDynamicReserved(agentCommands: AgentCommandsFace | undefined): ReadonlySet<string> {
    const reserved = new Set<string>()
    if (agentCommands?.list === undefined) return reserved
    try {
      for (const descriptor of agentCommands.list(this.agent)) {
        if (!this.owned.has(descriptor.name)) {
          reserved.add(descriptor.name)
        }
      }
    } catch {
      /* best-effort inspection; static reserved sets remain enforced */
    }
    return reserved
  }

  private execute(entry: ResolvedBackendCommand, invocation: AgentCommandInvocation): AgentCommandResult {
    const binding = this.getBinding()
    if (binding === undefined) {
      return { kind: 'error', text: 'Select an ACP backend for this session first' }
    }
    if (binding.paused) {
      return { kind: 'error', text: 'ACP session is paused. Run /acp-resume before invoking backend commands.' }
    }
    if (invocation.attachments.some(block => block.type === 'image') && this.supportsImages() === false) {
      return { kind: 'error', text: `${this.backendLabel} does not support image attachments.` }
    }
    const args = invocation.rawInput.trim()
    const wireText = args === '' ? `/${entry.wireName}` : `/${entry.wireName} ${args}`
    // Place the leading `/<wireName>` text block first so ACP backends like
    // `agy acp` (`slashcmd.LeadingName`) always detect and expand the command
    // even when files or images are attached.
    const content: ContentBlock[] = [
      { type: 'text', text: wireText },
      ...invocation.attachments,
    ]
    const queued = invocation.agent.status === 'running' || binding.promptOpen
    invocation.agent.followup(createUserMessage({ content, source: { kind: 'user' } }))
    return queued
      ? { kind: 'success', text: `Queued /${entry.wireName} for the next ${this.backendLabel} turn` }
      : { kind: 'success' }
  }
}

function sameRegistration(left: ResolvedBackendCommand, right: ResolvedBackendCommand): boolean {
  return left.dshName === right.dshName
    && left.wireName === right.wireName
    && left.description === right.description
    && left.inputHint === right.inputHint
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
