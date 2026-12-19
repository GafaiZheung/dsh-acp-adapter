import { defaultAuthHint } from '../../backend-guidance'
import type { BackendSetup } from '../../backend-guidance'
import { extractTodoWriteSteps } from '../../shared/plan-model'
import { safeParseJsonRecord } from '../../shared/tool-presentation'
import type { BackendDescriptor, BackendDialect, DialectBackgroundDirective } from '../types'

const CLAUDE_SETUP: BackendSetup = {
  install: ['npm install -g @agentclientprotocol/claude-agent-acp'],
  login: ['claude auth login', 'claude-agent-acp --cli auth login --claudeai'],
  env: ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'],
  verify: ['claude auth status', 'claude-agent-acp --cli auth status --json'],
  docs: 'https://github.com/agentclientprotocol/claude-agent-acp',
  note: 'On macOS the adapter may not reach the Keychain from a GUI process; set CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY in backend env. ANTHROPIC_API_KEY uses API billing; CLAUDE_CODE_OAUTH_TOKEN is an OAuth token.',
}

const CLAUDE_BASH_TOOL_RE = /(?:^|[:./])bash$/i
const CLAUDE_STOP_TASK_TOOL_RE = /(?:^|[:./])(?:task_?stop|kill_?shell)$/i
const CLAUDE_BG_ID_RE = /(?:backgroundTaskId|shell_id|task_id|background\s+(?:task|shell)\s+(?:id)?)\s*[:=]\s*"?([A-Za-z0-9._:/-]+)"?/i

function parseRecord(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw === 'string') return safeParseJsonRecord(raw)
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) return raw as Record<string, unknown>
  return undefined
}

function observeClaudeBackgroundTool(input: {
  readonly phase: 'start' | 'settled'
  readonly callId: string
  readonly title: string
  readonly rawInput?: unknown
  readonly text?: string
  readonly rawOutput?: unknown
  readonly status?: string
}): readonly DialectBackgroundDirective[] | undefined {
  if (input.phase !== 'settled') return undefined
  const parsedInput = parseRecord(input.rawInput)
  const parsedOutput = parseRecord(input.rawOutput)

  if (CLAUDE_STOP_TASK_TOOL_RE.test(input.title.trim())) {
    const taskId = typeof parsedInput?.['task_id'] === 'string'
      ? parsedInput['task_id'].trim()
      : typeof parsedInput?.['shell_id'] === 'string'
        ? parsedInput['shell_id'].trim()
        : typeof parsedInput?.['id'] === 'string'
          ? parsedInput['id'].trim()
          : ''
    if (taskId === '') return undefined
    return [{
      action: 'settled',
      taskId,
      status: 'killed',
      detail: `stopped via ${input.title}`,
    }]
  }

  if (input.status === 'completed' && CLAUDE_BASH_TOOL_RE.test(input.title.trim()) && parsedInput?.['run_in_background'] === true) {
    const fromOutput = typeof parsedOutput?.['backgroundTaskId'] === 'string'
      ? parsedOutput['backgroundTaskId']
      : typeof parsedOutput?.['shell_id'] === 'string'
        ? parsedOutput['shell_id']
        : typeof parsedOutput?.['task_id'] === 'string'
          ? parsedOutput['task_id']
          : undefined
    const fromText = CLAUDE_BG_ID_RE.exec(input.text ?? '')?.[1]
    const taskId = (fromOutput ?? fromText ?? input.callId).trim()
    const command = typeof parsedInput['command'] === 'string' ? parsedInput['command'].trim() : ''
    const description = typeof parsedInput['description'] === 'string' ? parsedInput['description'].trim() : ''
    const label = description !== '' && command !== '' ? `${description}: ${command}` : (command || description || 'Background shell')
    return [{
      action: 'started',
      taskId,
      kind: 'terminal',
      label,
      ...(input.text !== undefined && input.text.trim() !== '' ? { initialOutput: input.text.trimEnd() } : {}),
    }]
  }
  return undefined
}

export const claudeCodeDialect: BackendDialect = {
  id: 'claude-code',
  slashPrefix: 'claude',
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
  extractPlanFromToolCall(input) {
    return extractTodoWriteSteps(input)
  },
  observeBackgroundTool(input) {
    return observeClaudeBackgroundTool(input)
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
