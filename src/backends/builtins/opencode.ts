import { defaultAuthHint } from '../../backend-guidance'
import type { BackendSetup } from '../../backend-guidance'
import { extractTodoWriteSteps } from '../../shared/plan-model'
import { opencodeCompanionRule } from '../../shared/question-model'
import type { BackendDescriptor, BackendDialect } from '../types'

const OPENCODE_SETUP: BackendSetup = {
  install: ['curl -fsSL https://opencode.ai/v2/install | bash', 'npm install -g @opencode/cli'],
  login: ['opencode auth login'],
  env: [],
  verify: ['opencode auth list', 'opencode --version', 'opencode acp --help'],
  docs: 'https://opencode.ai/docs/',
  note: 'Use OpenCode 2.x (`@opencode/cli`); the old npm package `opencode-ai` installs OpenCode 1.',
}

export const opencodeDialect: BackendDialect = {
  id: 'opencode',
  slashPrefix: 'opencode',
  matches({ backendId, agentInfo }) {
    return backendId === 'opencode'
      || (agentInfo?.name?.toLowerCase().includes('opencode') ?? false)
  },
  quirks: {
    recycleAfterCancel: false,
  },
  companionFieldRule: opencodeCompanionRule,
  extractPlanFromToolCall(input) {
    return extractTodoWriteSteps(input)
  },
}

export const opencodeDescriptor: BackendDescriptor = {
  id: 'opencode',
  label: 'OpenCode',
  command: 'opencode',
  args: ['acp'],
  icon: 'opencode',
  authHint: defaultAuthHint(OPENCODE_SETUP) ?? 'Run `opencode auth login` in a terminal first.',
  setup: OPENCODE_SETUP,
  resumeStrategy: 'resume-or-load-drop-replay',
  startupTimeoutMs: 30_000,
  probeCandidates: {
    darwin: [
      '~/.opencode/bin/opencode',
      '~/.local/bin/opencode',
      '/opt/homebrew/bin/opencode',
      '/usr/local/bin/opencode',
      '/Applications/OpenCode.app/Contents/Resources/opencode-cli',
    ],
    linux: ['~/.opencode/bin/opencode', '~/.local/bin/opencode', '/usr/local/bin/opencode'],
  },
  dialect: opencodeDialect,
}
