import type { AcpSessionOption } from '../../acp/interaction'
import type { AcpAvailableCommand } from '../../acp/types'
import { defaultAuthHint } from '../../backend-guidance'
import type { BackendSetup } from '../../backend-guidance'
import { parseFileUri } from '../../shared/file-links'
import { extractAntigravitySteps } from '../../shared/plan-model'
import { antigravityCompanionRule } from '../../shared/question-model'
import { safeParseJsonRecord } from '../../shared/tool-presentation'
import type { BackendDescriptor, BackendDialect, DialectBackgroundDirective } from '../types'
import { createAntigravityLinkNormalizer } from './antigravity-links'
import { probeAntigravityQuota } from './antigravity-quota'

const ANTIGRAVITY_SETUP: BackendSetup = {
  install: ['curl -fsSL https://antigravity.google/cli/install.sh | bash'],
  login: ['agy acp --login', 'agy'],
  env: ['GEMINI_API_KEY'],
  verify: ['agy --version', 'agy acp --help'],
  docs: 'https://antigravity.google/docs/cli/acp',
  note: 'The official installer places `agy` in ~/.local/bin; Desktop may need that absolute path.',
}

const IN_BAND_EXECUTOR_ERROR_RE = /^⚠\s+(NOT_FOUND|RESOURCE_EXHAUSTED|UNAVAILABLE|INTERNAL|DEADLINE_EXCEEDED|PERMISSION_DENIED|UNAUTHENTICATED)\s+\(code\s+(\d+)\):\s+([^\n]+)$/u
const ORCHESTRATOR_MODEL_ID_RE = /^gemini-[a-z0-9.-]*orchestrator(?:-[a-z0-9.-]+)?$/i
const ORCHESTRATOR_MODEL_NAME_RE = /^orchestrator(?:\s*\([^)]+\))?$/i
const ORCHESTRATOR_CONTROL_OPTION_RE = /(?:orchestrator|planner|executor|execution)/i
const THINKING_LEVEL_UNSUPPORTED_RE = /thinking level .*not offered|thinking level .*unsupported|unsupported thinking level|doesn't support thinking level/i

const ORCHESTRATOR_FIXED_NOTE = 'Server-managed Plan & Execute (Orchestrator): planner/executor models and thinking depth are fixed in agy acp.'
const ORCHESTRATOR_EXECUTOR_FIXED_NOTE = 'Server-managed Plan & Execute (Orchestrator): execution model and its thinking depth are fixed in agy acp.'

export const ANTIGRAVITY_ORCHESTRATOR_EFFORT_UNAVAILABLE = 'Antigravity Orchestrator manages planner/executor models and thinking depth server-side in `agy acp`; switch to a standalone model with /acp-model to control thinking depth.'

/**
 * Verified baseline slash commands offered by `agy` (Antigravity CLI) so fresh
 * sessions populate DSH's `/` menu before spawning the CLI. Live
 * `available_commands_update` (including user/workspace skills) replaces this
 * list as soon as the session connects.
 */
export const ANTIGRAVITY_STATIC_COMMANDS: readonly AcpAvailableCommand[] = Object.freeze([
  { name: 'grill-me', description: 'Align on a plan through an interactive design interview', inputHint: 'Topic or plan to grill' },
  { name: 'boost', description: 'Deep thinking, multi-perspective planning, and rigorous verification', inputHint: 'Complex coding or research task' },
  { name: 'teamwork', description: 'Coordinate a team of autonomous agents on a large project', inputHint: 'Project objective' },
  { name: 'swarm', description: 'Coordinate a multi-agent swarm on the shared message board', inputHint: 'Swarm objective' },
  { name: 'learn', description: 'Persist a correction or complex setup as reusable agent behavior', inputHint: 'Optional lesson focus' },
  { name: 'browser', description: 'Browse, search, or interact with web applications', inputHint: 'URL or web task' },
  { name: 'schedule', description: 'Run an instruction on a recurring cron schedule or one-shot timer', inputHint: 'Schedule and instruction' },
  { name: 'plan', description: 'Create a step-by-step plan before execution in Antigravity', inputHint: 'Task to plan' },
  { name: 'compact', description: 'Compact and summarize Antigravity conversation context', inputHint: 'Optional compaction focus' },
  { name: 'goal', description: 'Run a thorough long-running autonomous goal until achieved', inputHint: 'Goal objective' },
])

const AGY_BG_TASK_ID_RE = /Tool is running as a background task with task id:\s*([^\s\r\n]+)/i
const AGY_BG_TASK_LOG_RE = /Task logs are available at:\s*(file:\/\/[^\s\r\n]+|\/[^\s\r\n]+)/i
const AGY_MODEL_TRAILER_RE = /\r?\n?YOU MUST TAKE ONE OF THE FOLLOWING TWO ACTIONS[\s\S]*$/i
const AGY_MANAGE_TASK_TOOL_RE = /(?:^|[:./])manage_task$/i
const AGY_RUN_COMMAND_TOOL_RE = /(?:^|[:./])run_command$/i
const AGY_SCHEDULE_TOOL_RE = /(?:^|[:./])schedule$/i
const AGY_TASK_CANCELLED_RE = /Task\s+"?([^"\s]+)"?\s+(?:cancelled|canceled|killed|stopped)\b/i
const AGY_NO_TASKS_RE = /No (?:background |active )?tasks\b/i
const AGY_TABLE_ROW_RE = /^\|\s*([^|]+?)\s*\|\s*`?([^|`\s]+)`?\s*\|\s*`?([^|`]+?)`?\s*\|\s*([^|]*?)\s*\|$/u
const AGY_STATUS_LINE_RE = /^Status:\s*([^\r\n]+)/im
const AGY_PROGRESS_LINE_RE = /^Last progress:\s*([^\r\n]+)/im

function stripModelTrailer(text: string): string {
  return text.replace(AGY_MODEL_TRAILER_RE, '').trimEnd()
}

function extractLogOutputBlock(text: string): string | undefined {
  const cleaned = stripModelTrailer(text)
  const marker = /Log output:\r?\n/i.exec(cleaned)
  if (marker === null) return undefined
  const body = cleaned.slice(marker.index + marker[0].length).trimEnd()
  return body === '' ? undefined : body
}

function parseInputRecord(rawInput: unknown): Record<string, unknown> | undefined {
  if (typeof rawInput === 'string') return safeParseJsonRecord(rawInput)
  if (typeof rawInput === 'object' && rawInput !== null && !Array.isArray(rawInput)) {
    return rawInput as Record<string, unknown>
  }
  return undefined
}

function mapAgyTaskStatus(raw: string): 'running' | 'completed' | 'killed' | 'failed' {
  switch (raw.trim().toLowerCase()) {
    case 'completed':
    case 'done':
    case 'finished':
    case 'succeeded':
    case 'exited':
      return 'completed'
    case 'cancelled':
    case 'canceled':
    case 'killed':
    case 'stopped':
      return 'killed'
    case 'failed':
    case 'error':
    case 'errored':
      return 'failed'
    default:
      return 'running'
  }
}

function buildAgyBackgroundLabel(title: string, input: Record<string, unknown> | undefined): {
  readonly label: string
  readonly kind: 'terminal' | 'tool_call'
  readonly isDaemon: boolean
} {
  const isDaemon = input?.['IsDaemon'] === true
  const commandLine = typeof input?.['CommandLine'] === 'string' ? input['CommandLine'].trim() : ''
  const summary = typeof input?.['toolSummary'] === 'string' ? input['toolSummary'].trim() : ''
  const cron = typeof input?.['CronExpression'] === 'string' ? input['CronExpression'].trim() : ''
  const durationSeconds = typeof input?.['DurationSeconds'] === 'number' ? input['DurationSeconds'] : undefined
  const prompt = typeof input?.['Prompt'] === 'string' ? input['Prompt'].trim() : ''

  if (commandLine !== '') {
    const label = summary !== '' && summary.toLowerCase() !== commandLine.toLowerCase()
      ? `${summary}: ${commandLine}`
      : commandLine
    return { label, kind: 'terminal', isDaemon }
  }
  if (cron !== '') {
    return { label: prompt === '' ? `Cron (${cron})` : `Cron (${cron}): ${prompt}`, kind: 'tool_call', isDaemon }
  }
  if (durationSeconds !== undefined) {
    return { label: prompt === '' ? `Timer (${String(durationSeconds)}s)` : `Timer (${String(durationSeconds)}s): ${prompt}`, kind: 'tool_call', isDaemon }
  }
  if (summary !== '') {
    return { label: summary, kind: AGY_RUN_COMMAND_TOOL_RE.test(title) ? 'terminal' : 'tool_call', isDaemon }
  }
  return {
    label: AGY_SCHEDULE_TOOL_RE.test(title) ? (prompt || 'Scheduled task') : title,
    kind: AGY_RUN_COMMAND_TOOL_RE.test(title) ? 'terminal' : 'tool_call',
    isDaemon,
  }
}

function observeAntigravityBackgroundTool(input: {
  readonly phase: 'start' | 'settled'
  readonly callId: string
  readonly title: string
  readonly kind?: string
  readonly rawInput?: unknown
  readonly text?: string
  readonly rawOutput?: unknown
  readonly status?: string
}): readonly DialectBackgroundDirective[] | undefined {
  if (input.phase !== 'settled') return undefined
  const text = input.text ?? ''
  const parsedInput = parseInputRecord(input.rawInput)

  // 1. Backgrounded `run_command` / `schedule` launch
  if (input.status === 'completed') {
    const taskMatch = AGY_BG_TASK_ID_RE.exec(text)
    if (taskMatch !== null && taskMatch[1] !== undefined) {
      const taskId = taskMatch[1].trim()
      const logMatch = AGY_BG_TASK_LOG_RE.exec(text)
      const rawLogRef = logMatch?.[1]?.trim()
      const logFilePath = rawLogRef === undefined
        ? undefined
        : rawLogRef.startsWith('file://')
          ? parseFileUri(rawLogRef)?.path
          : rawLogRef
      const initialOutput = extractLogOutputBlock(text)
      const { label, kind, isDaemon } = buildAgyBackgroundLabel(input.title, parsedInput)
      return [{
        action: 'started',
        taskId,
        kind,
        label,
        ...(isDaemon ? { isDaemon: true } : {}),
        ...(logFilePath === undefined ? {} : { logFilePath }),
        ...(initialOutput === undefined ? {} : { initialOutput }),
      }]
    }
  }

  // 2. `manage_task` reconciliation (`list`, `status`, `kill`)
  if (!AGY_MANAGE_TASK_TOOL_RE.test(input.title.trim())) return undefined
  const action = typeof parsedInput?.['Action'] === 'string'
    ? parsedInput['Action'].trim().toLowerCase()
    : ''
  const inputTaskId = typeof parsedInput?.['TaskId'] === 'string'
    ? parsedInput['TaskId'].trim()
    : ''

  if (action === 'kill' || AGY_TASK_CANCELLED_RE.test(text)) {
    const match = AGY_TASK_CANCELLED_RE.exec(text)
    const taskId = (match?.[1] ?? inputTaskId).trim()
    if (taskId === '') return undefined
    return [{
      action: 'settled',
      taskId,
      status: 'killed',
      detail: 'cancelled via manage_task',
    }]
  }

  if (action === 'list') {
    if (AGY_NO_TASKS_RE.test(text)) {
      return [{ action: 'reconcile_active', activeTaskIds: [] }]
    }
    const directives: DialectBackgroundDirective[] = []
    const activeTaskIds: string[] = []
    for (const rawLine of text.split(/\r?\n/u)) {
      const line = rawLine.trim()
      if (!line.startsWith('|')) continue
      const row = AGY_TABLE_ROW_RE.exec(line)
      if (row === null) continue
      const rawStatus = (row[1] ?? '').trim()
      const taskId = (row[2] ?? '').trim()
      const summary = (row[4] ?? '').trim()
      if (taskId === '' || /^[-:]+$/u.test(rawStatus) || rawStatus.toLowerCase() === 'status') continue
      const mapped = mapAgyTaskStatus(rawStatus)
      if (mapped === 'running') {
        activeTaskIds.push(taskId)
        directives.push({
          action: 'updated',
          taskId,
          ...(summary === '' ? {} : { label: summary }),
        })
      } else {
        directives.push({
          action: 'settled',
          taskId,
          status: mapped,
          ...(summary === '' ? {} : { detail: summary }),
        })
      }
    }
    if (directives.length > 0) {
      directives.push({ action: 'reconcile_active', activeTaskIds })
      return directives
    }
    return undefined
  }

  if (action === 'status' && inputTaskId !== '') {
    const statusMatch = AGY_STATUS_LINE_RE.exec(text)
    const progressMatch = AGY_PROGRESS_LINE_RE.exec(text)
    const progress = progressMatch?.[1]?.trim()
    const output = extractLogOutputBlock(text)
    if (statusMatch?.[1] !== undefined) {
      const mapped = mapAgyTaskStatus(statusMatch[1])
      if (mapped !== 'running') {
        return [{
          action: 'settled',
          taskId: inputTaskId,
          status: mapped,
          ...(progress === undefined || progress === '' ? {} : { detail: progress }),
        }]
      }
    }
    if ((progress !== undefined && progress !== '') || output !== undefined) {
      return [{
        action: 'updated',
        taskId: inputTaskId,
        ...(progress === undefined || progress === '' ? {} : { progress }),
        ...(output === undefined ? {} : { output }),
      }]
    }
  }

  return undefined
}

function stripModelPrefix(value: string): string {
  const trimmed = value.trim()
  return trimmed.toLowerCase().startsWith('model:') ? trimmed.slice('model:'.length) : trimmed
}

/**
 * Identify Antigravity Orchestrator model entries advertised by `agy acp`
 * (e.g. `gemini-pro-orchestrator`, `gemini-pro-orchestrator-neon`,
 * `gemini-pro-orchestrator-argon`, `gemini-pro-orchestrator-g1-pro`).
 */
export function isAntigravityOrchestratorModel(value: string, name?: string): boolean {
  const normalizedId = stripModelPrefix(value)
  if (ORCHESTRATOR_MODEL_ID_RE.test(normalizedId)) return true
  return name !== undefined && ORCHESTRATOR_MODEL_NAME_RE.test(name.trim())
}

function explicitOrchestratorPlannerLabel(value: string): string | undefined {
  const normalizedId = stripModelPrefix(value).toLowerCase()
  if (normalizedId.endsWith('-neon')) return 'Neon'
  if (normalizedId.endsWith('-argon')) return 'Argon'
  return undefined
}

function orchestratorDisplayVariantLabel(value: string): string | undefined {
  const explicit = explicitOrchestratorPlannerLabel(value)
  if (explicit !== undefined) return explicit
  const normalizedId = stripModelPrefix(value).toLowerCase()
  if (normalizedId.endsWith('-g1-pro') || normalizedId.endsWith('-pro')) return 'Pro'
  return undefined
}

function hasDedicatedOrchestratorControls(options: readonly AcpSessionOption[]): boolean {
  return options.some(option =>
    option.category !== 'model'
    && option.category !== 'mode'
    && option.category !== 'thought_level'
    && (ORCHESTRATOR_CONTROL_OPTION_RE.test(option.id)
      || ORCHESTRATOR_CONTROL_OPTION_RE.test(option.category ?? '')),
  )
}

function annotateOrchestratorDescription(
  existing: string | null | undefined,
  note: string,
  plannerLabel: string | undefined,
  name: string,
): string {
  const trimmed = existing?.trim() ?? ''
  if (trimmed.includes(note) || /\bagy acp\b/i.test(trimmed)) return trimmed
  const includePlanner = plannerLabel !== undefined
    && !name.toLowerCase().includes(plannerLabel.toLowerCase())
    && !trimmed.toLowerCase().includes(plannerLabel.toLowerCase())
  const detail = includePlanner ? `Planner: ${plannerLabel} · ${note}` : note
  return trimmed === '' ? detail : `${trimmed} — ${detail}`
}

export const antigravityDialect: BackendDialect = {
  id: 'antigravity',
  slashPrefix: 'agy',
  staticCommands: ANTIGRAVITY_STATIC_COMMANDS,
  matches({ backendId, agentInfo }) {
    return backendId === 'antigravity'
      || backendId === 'agy'
      || (agentInfo?.name?.toLowerCase().includes('antigravity') ?? false)
      || (agentInfo?.name?.toLowerCase() === 'agy')
  },
  quirks: {
    recycleAfterCancel: false,
  },
  companionFieldRule: antigravityCompanionRule,
  extractPlanFromToolCall(input) {
    return extractAntigravitySteps(input)
  },
  observeBackgroundTool(input) {
    return observeAntigravityBackgroundTool(input)
  },
  normalizeSessionOptions(options) {
    if (hasDedicatedOrchestratorControls(options)) return options
    const modelIndex = options.findIndex(option => option.category === 'model')
    if (modelIndex < 0) return options
    const modelOption = options[modelIndex]!
    const orchestratorCount = modelOption.options.filter(choice => isAntigravityOrchestratorModel(choice.value, choice.name)).length
    if (orchestratorCount === 0) {
      return options
    }
    const bareOrchestratorCount = modelOption.options.filter(
      choice => isAntigravityOrchestratorModel(choice.value, choice.name) && choice.name.trim().toLowerCase() === 'orchestrator',
    ).length
    const hasActiveThoughtLevel = options.some(
      option => option.category === 'thought_level' && option.mutable !== false && option.options.length > 0,
    )
    const updatedChoices = modelOption.options.map((choice) => {
      if (!isAntigravityOrchestratorModel(choice.value, choice.name)) return choice
      const isActiveWithEffort = choice.value === modelOption.currentValue && hasActiveThoughtLevel
      const note = isActiveWithEffort ? ORCHESTRATOR_EXECUTOR_FIXED_NOTE : ORCHESTRATOR_FIXED_NOTE
      const description = annotateOrchestratorDescription(
        choice.description,
        note,
        explicitOrchestratorPlannerLabel(choice.value),
        choice.name,
      )
      const variantLabel = orchestratorDisplayVariantLabel(choice.value)
      const nextName = bareOrchestratorCount > 1
        && variantLabel !== undefined
        && choice.name.trim().toLowerCase() === 'orchestrator'
        ? `${choice.name.trim()} (${variantLabel})`
        : choice.name
      return description === choice.description && nextName === choice.name
        ? choice
        : { ...choice, name: nextName, description }
    })
    if (!updatedChoices.some((choice, index) => choice !== modelOption.options[index])) {
      return options
    }
    const next = [...options]
    next[modelIndex] = { ...modelOption, options: updatedChoices }
    return next
  },
  describeUnavailableOption(category, options) {
    if (category !== 'thought_level') return undefined
    const modelOption = options.find(option => option.category === 'model')
    if (modelOption === undefined) return undefined
    const activeChoice = modelOption.options.find(choice => choice.value === modelOption.currentValue)
    if (!isAntigravityOrchestratorModel(modelOption.currentValue, activeChoice?.name)) return undefined
    return ANTIGRAVITY_ORCHESTRATOR_EFFORT_UNAVAILABLE
  },
  classifyError(error) {
    if (THINKING_LEVEL_UNSUPPORTED_RE.test(error.message)) {
      return {
        hint: /orchestrator/i.test(error.message)
          ? ANTIGRAVITY_ORCHESTRATOR_EFFORT_UNAVAILABLE
          : 'The active Antigravity model does not offer the requested thinking depth. Pick an offered level or switch models with /acp-model.',
        retryable: false,
      }
    }
    if (/NOT_FOUND.*404|Requested entity was not found/i.test(error.message)) {
      return {
        hint: 'Upstream Antigravity/CloudCode API returned 404 NOT_FOUND (transient preview-model/cache error or unavailable model). Retry the turn or switch models with /acp-model.',
        retryable: true,
      }
    }
    if (/RESOURCE_EXHAUSTED|429|quota/i.test(error.message)) {
      return {
        hint: 'Antigravity quota or rate limit reached. Wait briefly, retry, or switch to another model with /acp-model.',
        retryable: true,
      }
    }
    if (/UNAUTHENTICATED|not logged into Antigravity/i.test(error.message)) {
      return {
        hint: 'Run `agy acp --login` in a terminal to refresh your Google session.',
        retryable: true,
      }
    }
    return undefined
  },
  detectTurnError(lastTextChunk) {
    const trimmed = lastTextChunk.trim()
    const match = IN_BAND_EXECUTOR_ERROR_RE.exec(trimmed)
    if (match === null) return undefined
    const status = match[1]
    const classification = antigravityDialect.classifyError?.({ message: trimmed })
    const hint = classification?.hint
    return {
      code: status === 'UNAUTHENTICATED'
        ? 'ACP_AUTH_REQUIRED'
        : status === 'RESOURCE_EXHAUSTED'
          ? 'ACP_QUOTA_EXCEEDED'
          : 'ACP_AGENT_ERROR',
      message: hint !== undefined ? `${trimmed} — ${hint}` : trimmed,
      ...(hint === undefined ? {} : { hint }),
      ...(classification?.retryable === undefined ? {} : { retryable: classification.retryable }),
    }
  },
  createAssistantTextNormalizer(context) {
    return createAntigravityLinkNormalizer(context)
  },
  probeQuota(context) {
    return probeAntigravityQuota(context)
  },
}

export const antigravityDescriptor: BackendDescriptor = {
  id: 'antigravity',
  aliases: ['agy'],
  label: 'Antigravity',
  command: 'agy',
  args: ['acp'],
  icon: 'antigravity',
  authHint: defaultAuthHint(ANTIGRAVITY_SETUP) ?? 'Run `agy acp --login` in a terminal first.',
  setup: ANTIGRAVITY_SETUP,
  resumeStrategy: 'resume-or-load-drop-replay',
  sessionSetupTimeoutMs: 35_000,
  probeCandidates: {
    darwin: ['~/.local/bin/agy', '/usr/local/bin/agy', '/opt/homebrew/bin/agy'],
    linux: ['~/.local/bin/agy', '/usr/local/bin/agy'],
  },
  dialect: antigravityDialect,
}
