import { defaultAuthHint } from '../../backend-guidance'
import type { BackendSetup } from '../../backend-guidance'
import type { BackendDescriptor, BackendDialect } from '../types'

const CLAUDE_SETUP: BackendSetup = {
  install: ['npm install -g @agentclientprotocol/claude-agent-acp'],
  login: ['claude auth login', 'claude-agent-acp --cli auth login --claudeai'],
  env: ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'],
  verify: ['claude auth status', 'claude-agent-acp --cli auth status --json'],
  docs: 'https://github.com/agentclientprotocol/claude-agent-acp',
  note: 'On macOS the adapter may not reach the Keychain from a GUI process; set CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY in backend env. ANTHROPIC_API_KEY uses API billing; CLAUDE_CODE_OAUTH_TOKEN is an OAuth token.',
}

export const claudeCodeDialect: BackendDialect = {
  id: 'claude-code',
  matches({ backendId, agentInfo }) {
    return backendId === 'claude-code'
      || backendId === 'claude'
      || agentInfo?.name === '@agentclientprotocol/claude-agent-acp'
      || (agentInfo?.name?.toLowerCase().includes('claude') ?? false)
  },
  quirks: {
    recycleAfterCancel: false,
    stderrNoisePatterns: [/UNDICI-EHPA|--trace-warnings/u],
  },
  classifyError(error) {
    if (/402|insufficient balance|credit balance/i.test(error.message)) {
      return {
        hint: 'Check your Anthropic API billing balance or switch to Claude OAuth (`claude auth login`).',
        retryable: false,
      }
    }
    return undefined
  },
}

export const claudeCodeDescriptor: BackendDescriptor = {
  id: 'claude-code',
  aliases: ['claude'],
  label: 'Claude Code',
  command: 'claude-agent-acp',
  args: [],
  v1Env: { CLAUDE_AGENT_ACP_PROTOCOL: 'v1' },
  icon: 'claude',
  authHint: defaultAuthHint(CLAUDE_SETUP) ?? 'Run `claude auth login` in a terminal first.',
  setup: CLAUDE_SETUP,
  resumeStrategy: 'resume-or-load-drop-replay',
  dialect: claudeCodeDialect,
}
