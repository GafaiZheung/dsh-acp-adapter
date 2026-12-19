import { defaultAuthHint } from '../../backend-guidance'
import type { BackendSetup } from '../../backend-guidance'
import { extractTodoWriteSteps } from '../../shared/plan-model'
import { codexCompanionRule } from '../../shared/question-model'
import type { BackendDescriptor, BackendDialect } from '../types'
import { extractCodexUsageMeta, probeCodexLocalQuota } from './codex-quota'

const CODEX_SETUP: BackendSetup = {
  install: ['npm install -g @agentclientprotocol/codex-acp'],
  login: ['codex login', 'codex login --device-auth'],
  env: ['CODEX_API_KEY', 'OPENAI_API_KEY'],
  verify: ['codex login status', 'codex-acp --version'],
  docs: 'https://github.com/agentclientprotocol/codex-acp',
  note: 'codex-acp bridges the installed Codex CLI; `codex-acp` is a separate package from `codex`.',
}

export const codexDialect: BackendDialect = {
  id: 'codex',
  slashPrefix: 'codex',
  matches({ backendId, agentInfo }) {
    return backendId === 'codex' || agentInfo?.name === '@agentclientprotocol/codex-acp'
  },
  quirks: {
    // codex-acp 2.10.x can wedge subsequent prompts after session/cancel.
    recycleAfterCancel: true,
    stderrNoisePatterns: [/UNDICI-EHPA|--trace-warnings|ExperimentalWarning.*EnvHttpProxyAgent/u],
    supportsSessionOptions(agentInfo) {
      if (agentInfo?.name !== '@agentclientprotocol/codex-acp') return false
      const version = agentInfo.version.match(/^2\.(\d+)\.\d+/u)
      return version !== null && Number(version[1]) >= 12
    },
  },
  companionFieldRule: codexCompanionRule,
  extractPlanFromToolCall(input) {
    return extractTodoWriteSteps(input)
  },
  extractQuotaFromUsageMeta(meta) {
    return extractCodexUsageMeta(meta)
  },
  probeQuota(context) {
    return probeCodexLocalQuota(context)
  },
}

export const codexDescriptor: BackendDescriptor = {
  id: 'codex',
  label: 'Codex CLI',
  command: 'codex-acp',
  args: [],
  env: { NO_BROWSER: '1' },
  icon: 'codex',
  authHint: defaultAuthHint(CODEX_SETUP) ?? 'Run `codex login` in a terminal first.',
  setup: CODEX_SETUP,
  resumeStrategy: 'resume-or-load-drop-replay',
  dialect: codexDialect,
}
