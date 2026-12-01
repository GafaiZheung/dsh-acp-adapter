import { defaultAuthHint } from '../../backend-guidance'
import type { BackendSetup } from '../../backend-guidance'
import { antigravityCompanionRule } from '../../shared/question-model'
import type { BackendDescriptor, BackendDialect } from '../types'

const ANTIGRAVITY_SETUP: BackendSetup = {
  install: ['curl -fsSL https://antigravity.google/cli/install.sh | bash'],
  login: ['agy acp --login', 'agy'],
  env: ['GEMINI_API_KEY'],
  verify: ['agy --version', 'agy acp --help'],
  docs: 'https://antigravity.google/docs/cli/acp',
  note: 'The official installer places `agy` in ~/.local/bin; Desktop may need that absolute path.',
}

const IN_BAND_EXECUTOR_ERROR_RE = /^⚠\s+(NOT_FOUND|RESOURCE_EXHAUSTED|UNAVAILABLE|INTERNAL|DEADLINE_EXCEEDED|PERMISSION_DENIED|UNAUTHENTICATED)\s+\(code\s+(\d+)\):\s+([^\n]+)$/u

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
  classifyError(error) {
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
      code: status === 'UNAUTHENTICATED' ? 'ACP_AUTH_REQUIRED' : 'ACP_AGENT_ERROR',
      message: hint !== undefined ? `${trimmed} — ${hint}` : trimmed,
      ...(hint === undefined ? {} : { hint }),
      ...(classification?.retryable === undefined ? {} : { retryable: classification.retryable }),
    }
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
  probeCandidates: {
    darwin: ['~/.local/bin/agy', '/usr/local/bin/agy', '/opt/homebrew/bin/agy'],
    linux: ['~/.local/bin/agy', '/usr/local/bin/agy'],
  },
  dialect: antigravityDialect,
}
