import type { AcpSessionOption } from '../../acp/interaction'
import { defaultAuthHint } from '../../backend-guidance'
import type { BackendSetup } from '../../backend-guidance'
import { antigravityCompanionRule } from '../../shared/question-model'
import type { BackendDescriptor, BackendDialect } from '../types'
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
  normalizeSessionOptions(options) {
    if (hasDedicatedOrchestratorControls(options)) return options
    const modelIndex = options.findIndex(option => option.category === 'model')
    if (modelIndex < 0) return options
    const modelOption = options[modelIndex]!
    if (!modelOption.options.some(choice => isAntigravityOrchestratorModel(choice.value, choice.name))) {
      return options
    }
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
      return description === choice.description ? choice : { ...choice, description }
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
