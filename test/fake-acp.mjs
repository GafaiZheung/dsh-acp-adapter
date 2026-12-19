#!/usr/bin/env node
/**
 * Zero-dependency fake ACP v1 agent used by the contract and integration tests.
 *
 * It speaks NDJSON JSON-RPC 2.0 on stdio and implements the T1–T16 contract
 * scenarios verified by `test/acp-contract/contract.test.ts`.
 *
 * Driving:
 * - `FAKE_ACP_MODE=<scenario>` selects the scenario for every prompt when the
 *   prompt text carries no `/scenario <name>` directive;
 * - a prompt whose text starts with `/scenario <name>` runs that scenario for
 *   this turn only, so one session can walk through several scenarios;
 * - `FAKE_ACP_CAPS=<json>` merges into `agentCapabilities`;
 * - `FAKE_ACP_STARTUP_DELAY_MS=<n>` delays the initialize response;
 * - `FAKE_ACP_NOISE_LINES=<n>` prints non-JSON stdout noise before the handshake.
 *
 * Server-side observations are written to **stderr** as `FAKE_ACP:EVENT:<name>`
 * lines, which clients surface through their redacted stderr tail (used by
 * tests that need to prove, e.g., that a pending permission was answered
 * `cancelled`).
 */
import readline from 'node:readline'
import { unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const MODE = process.env.FAKE_ACP_MODE ?? 'text-and-thought'
const PROTOCOL_MODE = process.env.FAKE_ACP_PROTOCOL ?? '1'
const STARTUP_DELAY_MS = Number(process.env.FAKE_ACP_STARTUP_DELAY_MS ?? 0)
const NOISE_LINES = Number(process.env.FAKE_ACP_NOISE_LINES ?? (MODE === 'startup-noise' ? 2 : MODE === 'startup-noise-excess' ? 6 : 0))
const CAPS_RAW = process.env.FAKE_ACP_CAPS

// Optional liveness markers: the integration runner cannot inspect the process
// table from inside its sandbox, so this server proves its own life with a
// heartbeat file (`FAKE_ACP_STATE_DIR/alive-<pid>.json`).
const STATE_DIR = process.env.FAKE_ACP_STATE_DIR
const aliveFile = STATE_DIR === undefined || STATE_DIR === ''
  ? undefined
  : join(STATE_DIR, `alive-${String(process.pid)}.json`)
let heartbeatTimer

function beat() {
  if (aliveFile === undefined) return
  try {
    writeFileSync(aliveFile, `${JSON.stringify({ pid: process.pid, hb: Date.now() })}\n`)
  } catch {
    /* state dir disappeared */
  }
}

function stopBeat() {
  if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer)
  heartbeatTimer = undefined
  if (aliveFile !== undefined) {
    try {
      unlinkSync(aliveFile)
    } catch {
      /* already gone */
    }
  }
}

const state = {
  sessionId: null,
  protocolVersion: 1,
  promptCount: 0,
  cancelled: false,
  activePrompt: null,
  cancelResolvers: [],
  permissionSeq: 0,
  reverseSeq: 0,
  model: MODE === 'antigravity-orchestrator' || MODE === 'antigravity-orchestrator-controls' ? 'model:gemini-4-neon' : 'small',
  mode: MODE === 'antigravity-orchestrator' || MODE === 'antigravity-orchestrator-controls' ? 'auto' : 'ask',
  effort: MODE === 'antigravity-orchestrator' || MODE === 'antigravity-orchestrator-controls' ? 'high' : 'low',
  plannerModel: 'gemini-4-neon',
  plannerEffort: 'high',
  executorModel: 'gemini-4-hydrogen',
  executorEffort: 'medium',
  title: undefined,
  exiting: false,
  bgTerminals: new Map(),
  bgTools: new Map(),
}

const pendingReverse = new Map()
let nextRequestId = 1

function emitLine(text) {
  try {
    process.stdout.write(text)
  } catch {
    /* client went away */
  }
}

process.stdout.on('error', () => {})

function send(message) {
  emitLine(`${JSON.stringify(message)}\n`)
}

function marker(name) {
  try {
    process.stderr.write(`FAKE_ACP:EVENT:${name}\n`)
  } catch {
    /* client went away */
  }
}

function respond(id, result) {
  send({ jsonrpc: '2.0', id, result })
}

function respondError(id, code, message, data) {
  send({ jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } })
}

function sendUpdate(update) {
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: state.sessionId, update } })
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function isCancelled() {
  return state.cancelled
}

function waitCancelled() {
  if (state.cancelled) return Promise.resolve()
  return new Promise(resolve => state.cancelResolvers.push(resolve))
}

function requestPermission(options, toolCall) {
  const id = `perm_${++state.permissionSeq}`
  return new Promise((resolve, reject) => {
    pendingReverse.set(id, {
      // Scenarios consume the inner ACP outcome (`{ outcome, optionId? }`).
      resolve: (result) => resolve(result?.outcome ?? result),
      reject,
      kind: 'permission',
      options,
    })
    send({
      jsonrpc: '2.0',
      id,
      method: 'session/request_permission',
      params: { sessionId: state.sessionId, toolCall, options },
    })
  })
}

function requestReverse(method, params) {
  const id = `rev_${++state.reverseSeq}`
  return new Promise((resolve, reject) => {
    pendingReverse.set(id, {
      resolve: (value) => {
        if (value !== null && typeof value === 'object' && '__error' in value) {
          const error = new Error(value.__error?.message ?? 'reverse request failed')
          error.code = value.__error?.code
          reject(error)
          return
        }
        resolve(value)
      },
      reject,
      kind: 'reverse',
    })
    send({ jsonrpc: '2.0', id, method, params })
  })
}

function text(content) {
  sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: content } })
}

function thought(content) {
  sendUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: content } })
}

function toolCall(id, title, extra = {}) {
  sendUpdate({ sessionUpdate: 'tool_call', toolCallId: id, title, kind: 'execute', status: 'pending', ...extra })
}

function toolUpdate(id, status, extra = {}) {
  sendUpdate({ sessionUpdate: 'tool_call_update', toolCallId: id, status, ...extra })
}

function toolContentText(value) {
  return [{ type: 'content', content: { type: 'text', text: value } }]
}

function defaultCaps() {
  return {
    loadSession: true,
    sessionCapabilities: { resume: {}, close: {} },
    promptCapabilities: { image: false, audio: false, embeddedContext: false },
  }
}

function mergeCaps(base) {
  if (CAPS_RAW === undefined || CAPS_RAW === '') return base
  try {
    return { ...base, ...JSON.parse(CAPS_RAW) }
  } catch {
    return base
  }
}

const effortOptions = {
  small: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }],
  large: [{ value: 'medium', name: 'Medium' }, { value: 'xhigh', name: 'Extra high' }],
  'model:gemini-4-neon': [
    { value: 'low', name: 'Low' },
    { value: 'high', name: 'High' },
    { value: 'xhigh', name: 'Extra' },
  ],
}

function configOptions() {
  if (MODE === 'antigravity-orchestrator-controls') {
    const options = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: state.model,
        options: [
          { value: 'model:gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-pro-orchestrator', name: 'Orchestrator' },
        ],
      },
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: state.mode,
        options: [
          { value: 'default', name: 'Default' },
          { value: 'auto', name: 'Auto' },
        ],
      },
    ]
    if (state.model === 'gemini-pro-orchestrator') {
      const plannerEfforts = state.plannerModel === 'gemini-4-carbon'
        ? [{ value: 'medium', name: 'Medium' }, { value: 'max', name: 'Max' }]
        : [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }]
      const executorEfforts = state.executorModel === 'gemini-4-neon'
        ? [{ value: 'low', name: 'Low' }, { value: 'xhigh', name: 'Extra High' }]
        : [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }]
      options.push(
        {
          id: 'orchestrator_planner_model',
          name: 'Planner Model',
          category: 'planner_model',
          type: 'select',
          currentValue: state.plannerModel,
          options: [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
          ],
        },
        {
          id: 'orchestrator_planner_effort',
          name: 'Planner Thinking Level',
          category: 'planner_effort',
          type: 'select',
          currentValue: state.plannerEffort,
          options: plannerEfforts,
        },
        {
          id: 'orchestrator_executor_model',
          name: 'Executor Model',
          category: 'executor_model',
          type: 'select',
          currentValue: state.executorModel,
          options: [
            { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          ],
        },
        {
          id: 'orchestrator_executor_effort',
          name: 'Executor Thinking Level',
          category: 'executor_effort',
          type: 'select',
          currentValue: state.executorEffort,
          options: executorEfforts,
        },
      )
    } else {
      const efforts = effortOptions[state.model]
      if (efforts !== undefined) {
        options.push({
          id: 'thought_level',
          name: 'Thinking Level',
          category: 'thought_level',
          type: 'select',
          currentValue: state.effort,
          options: efforts,
        })
      }
    }
    return options
  }
  if (MODE === 'antigravity-orchestrator') {
    const options = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: state.model,
        options: [
          { value: 'model:gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-pro-orchestrator', name: 'Orchestrator' },
          { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
        ],
      },
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: state.mode,
        options: [
          { value: 'default', name: 'Default' },
          { value: 'auto', name: 'Auto' },
        ],
      },
    ]
    const efforts = effortOptions[state.model]
    if (efforts !== undefined) {
      options.push({
        id: 'thought_level',
        name: 'Thinking Level',
        category: 'thought_level',
        type: 'select',
        currentValue: state.effort,
        options: efforts,
      })
    }
    return options
  }
  return [
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: state.model,
      options: [{ value: 'small', name: 'Small' }, { value: 'large', name: 'Large' }] },
    { id: 'mode', name: 'Permission mode', category: 'mode', type: 'select', currentValue: state.mode,
      options: [{ value: 'ask', name: 'Ask' }, { value: 'review', name: 'Review only' }] },
    { id: 'reasoning_effort', name: 'Reasoning effort', category: 'thought_level', type: 'select',
      currentValue: state.effort, options: effortOptions[state.model] },
  ]
}

function scenarioName(textValue) {
  const match = /^\/scenario\s+([a-z0-9-]+)/i.exec(textValue ?? '')
  return match ? match[1] : MODE
}

const scenarios = {
  async 'session-title'(h) {
    sendUpdate({ sessionUpdate: 'session_info_update', title: 'Backend generated title' })
    h.text('ok')
    h.finish('end_turn')
  },
  async 'list-title'(h) {
    state.title = 'List generated title'
    h.text('ok')
    h.finish('end_turn')
  },
  async 'reasoning-context'(h) {
    const size = state.model === 'small' ? 100_000 : 200_000
    sendUpdate({ sessionUpdate: 'usage_update', used: size / 4, size })
    h.text(`model=${state.model} effort=${state.effort}`)
    await h.delay(1500)
    sendUpdate({ sessionUpdate: 'usage_update', used: size / 2, size })
    h.finish('end_turn', { inputTokens: 12, outputTokens: 34, totalTokens: 46 })
  },
  async 'attachments'(h) {
    const summary = h.prompt.map(block => block.type + (block.type === 'resource' ? `=${block.resource.text}` : ''))
    h.text(summary.join(','))
    h.finish('end_turn')
  },
  async 'interrupt-wait'(h) {
    h.text('waiting for interrupt')
    await h.waitCancelled()
    h.finish('cancelled')
  },
  async 'agy-steps-and-bg-task'(h) {
    h.toolCall('call_steps_1', 'update_steps', {
      kind: 'other',
      rawInput: {
        steps: [
          { title: 'Inspect workspace', status: 'done' },
          { title: 'Start background task', status: 'in_progress' },
          { title: 'Verify logs', status: 'pending' },
        ],
      },
    })
    h.toolUpdate('call_steps_1', 'completed', {
      content: toolContentText('- [x] Inspect workspace\n- [/] Start background task\n- [ ] Verify logs'),
    })
    const isDaemon = process.env.FAKE_AGY_DAEMON === '1'
    const logPath = process.env.FAKE_AGY_LOG_PATH || ''
    const logLine = logPath ? `\nTask logs are available at: file://${logPath}` : ''
    h.toolCall('call_bg_cmd', 'run_command', {
      kind: 'execute',
      rawInput: {
        CommandLine: isDaemon ? 'npm run dev' : 'pnpm test',
        toolSummary: isDaemon ? 'Dev server' : 'Test runner',
        IsDaemon: isDaemon,
      },
    })
    h.toolUpdate('call_bg_cmd', 'completed', {
      content: toolContentText(
        `Tool is running as a background task with task id: conv-1/task-42${logLine}\nLog output:\nbooting...\n\nYOU MUST TAKE ONE OF THE FOLLOWING TWO ACTIONS:\n1. Wait for notification.`,
      ),
    })
    if (process.env.FAKE_AGY_HOLD_MS) {
      await h.delay(Number(process.env.FAKE_AGY_HOLD_MS))
    }
    const manageAction = process.env.FAKE_AGY_MANAGE_ACTION
    if (manageAction === 'status') {
      h.toolCall('call_manage_status', 'manage_task', {
        kind: 'other',
        rawInput: { Action: 'status', TaskId: 'conv-1/task-42' },
      })
      h.toolUpdate('call_manage_status', 'completed', {
        content: toolContentText('Task: conv-1/task-42\nStatus: running\nLast progress: listening on :3000'),
      })
    } else if (manageAction === 'kill') {
      h.toolCall('call_manage_kill', 'manage_task', {
        kind: 'other',
        rawInput: { Action: 'kill', TaskId: 'conv-1/task-42' },
      })
      h.toolUpdate('call_manage_kill', 'completed', {
        content: toolContentText('Task "conv-1/task-42" cancelled.'),
      })
    } else if (manageAction === 'list-empty') {
      h.toolCall('call_manage_list', 'manage_task', {
        kind: 'other',
        rawInput: { Action: 'list' },
      })
      h.toolUpdate('call_manage_list', 'completed', {
        content: toolContentText('No background tasks are currently running.'),
      })
    }
    if (process.env.FAKE_AGY_FINISH_STEPS === '1') {
      h.toolCall('call_steps_2', 'update_steps', {
        kind: 'other',
        rawInput: {
          steps: [
            { title: 'Inspect workspace', status: 'done' },
            { title: 'Start background task', status: 'done' },
            { title: 'Verify logs', status: 'skipped' },
          ],
        },
      })
      h.toolUpdate('call_steps_2', 'completed', {
        content: toolContentText('- [x] Inspect workspace\n- [x] Start background task\n- [-] Verify logs'),
      })
    }
    h.text('background workflow ready')
    h.finish(isCancelled() ? 'cancelled' : 'end_turn')
  },
  async 'agy-slash-commands'(h) {
    sendUpdate({
      sessionUpdate: 'available_commands_update',
      availableCommands: [
        { name: 'grill-me', description: 'Challenge the plan', input: { hint: 'Topic' } },
        { name: 'plan', description: 'Antigravity plan mode', input: { hint: 'Goal' } },
        { name: 'compact', description: 'Antigravity compact' },
        { name: 'model', description: 'Backend model command' },
        { name: 'commit-commands:commit', description: 'Plugin commit command', input: { hint: 'Message' } },
      ],
    })
    const firstText = h.prompt.find(block => block.type === 'text')?.text ?? ''
    const nonTextCount = h.prompt.filter(block => block.type !== 'text').length
    h.text(`received:${firstText}|attachments:${String(nonTextCount)}`)
    h.finish('end_turn')
  },
  async 'slow-progress'(h) {
    for (let index = 0; index < 9; index += 1) {
      h.text(`progress-${index} `)
      await h.delay(60)
    }
    h.finish('end_turn')
  },
  async 'question'(h) {
    const answer = await requestReverse('elicitation/create', {
      sessionId: state.sessionId, mode: 'form', message: 'Which approach should I use?',
      requestedSchema: {
        type: 'object', required: ['approach'],
        properties: {
          approach: { type: 'string', title: 'Approach', oneOf: [
            { const: 'review', title: 'review', description: 'Review the changes' },
            { const: 'edit', title: 'edit', description: 'Edit the files' },
            { const: 'None of the above', title: 'None of the above', description: 'Provide a different answer in the note field.' },
          ] },
          approach_note: { type: 'string', title: 'Additional answer or note', _meta: { codex: { questionId: 'approach', role: 'user_note' } } },
        },
      },
    })
    h.text(`answer=${answer.action}:${answer.content?.approach ?? ''}`)
    h.finish(isCancelled() ? 'cancelled' : 'end_turn')
  },
  async 'withdrawn-question'(h) {
    requestReverse('elicitation/create', {
      sessionId: state.sessionId, mode: 'form', message: 'Question to withdraw',
      requestedSchema: { type: 'object', properties: {} },
    })
    const requestId = `rev_${state.reverseSeq}`
    await h.delay(25)
    h.send({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId } })
    await h.waitCancelled()
    h.finish('cancelled')
  },
  async 'antigravity-question'(h) {
    const choices = [{ const: '1', title: '(Recommended) A' }, { const: '2', title: 'B' }]
    const answer = await requestReverse('elicitation/create', {
      sessionId: state.sessionId, mode: 'form', message: 'The agent has 2 questions.',
      requestedSchema: {
        type: 'object', properties: {
          q1: { type: 'string', title: 'Pick one', oneOf: choices },
          q1_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Pick one' },
          q2: { type: 'array', title: 'Pick several', items: { anyOf: choices } },
          q2_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Pick several' },
        },
      },
    })
    const content = answer.content ?? {}
    h.text(answer.action === 'accept' && !Object.hasOwn(content, 'q1') && content.q1_other === 'Custom choice'
      && Array.isArray(content.q2) && content.q2.join(',') === '1,2' && content.q2_other === 'Additional detail'
      ? 'Antigravity answers received' : 'Unexpected Antigravity answer')
    h.finish('end_turn')
  },
  async 'late-title'(h) {
    h.toolUpdate('late_title', 'pending')
    h.toolUpdate('late_title', 'in_progress', { title: 'Check project settings', rawInput: { name: 'workspace' } })
    h.toolUpdate('late_title', 'completed', { content: toolContentText('Settings checked') })
    h.finish('end_turn')
  },
  async 'text-and-thought'(h) {
    h.thought('I should think about this.')
    h.thought(' A little more thought.')
    h.text('Hello')
    h.text(' from')
    h.text(' fake ACP.')
    h.finish('end_turn', { inputTokens: 12, outputTokens: 34, totalTokens: 46 })
  },

  async 'tool-single'(h) {
    h.toolCall('call_1', 'Read file')
    h.toolUpdate('call_1', 'in_progress')
    h.toolUpdate('call_1', 'completed', { content: toolContentText('file content') })
    h.text('done reading')
    h.finish('end_turn')
  },

  async 'tool-repeat-boundary'(h) {
    const exactInput = h.prompt.length === 1 && h.prompt[0].text === '/scenario tool-repeat-boundary'
    for (let i = 0; i < 3; i += 1) {
      const id = `repeated_${i}`
      h.toolCall(id, 'Read same input', { rawInput: { file: 'example.txt' } })
      h.toolUpdate(id, 'completed', { content: toolContentText('same result') })
      await h.delay(30)
    }
    h.text(exactInput ? 'completed on original input' : 'unexpected host context')
    h.finish('end_turn')
  },

  async 'tool-immediate-done'(h) {
    h.toolCall('call_instant', 'Instant tool', {
      status: 'completed',
      content: toolContentText('immediate result'),
    })
    h.text('instant done')
    h.finish('end_turn')
  },

  async 'tool-upsert-only'(h) {
    h.toolUpdate('call_up', 'in_progress', { title: 'Upsert tool' })
    h.toolUpdate('call_up', 'completed', { content: toolContentText('upsert result') })
    h.text('upsert done')
    h.finish('end_turn')
  },

  async 'tool-multi-serial'(h) {
    h.toolCall('call_a', 'First tool')
    h.toolUpdate('call_a', 'completed', { content: toolContentText('first result') })
    h.toolCall('call_b', 'Second tool')
    h.toolUpdate('call_b', 'completed', { content: toolContentText('second result') })
    h.text('both tools done')
    h.finish('end_turn')
  },

  async 'tool-diff-and-large'(h) {
    h.toolCall('call_big', 'Large tool', { rawInput: { blob: 'x'.repeat(32 * 1024) } })
    h.toolUpdate('call_big', 'completed', {
      content: [
        { type: 'diff', path: 'src/example.ts', oldText: 'const a = 1\n', newText: 'const a = 2\n' },
        { type: 'content', content: { type: 'text', text: 'y'.repeat(128 * 1024) } },
      ],
    })
    h.finish('end_turn')
  },

  async 'tool-failed-and-unclosed'(h) {
    h.toolCall('call_fail', 'Failing tool')
    h.toolUpdate('call_fail', 'failed', { content: toolContentText('boom') })
    h.toolCall('call_open', 'Unclosed tool')
    h.toolUpdate('call_open', 'in_progress', { content: toolContentText('still going') })
    h.text('final text')
    h.finish('end_turn')
  },

  async 'perm-allow-reject'(h) {
    h.toolCall('call_perm', 'Needs permission')
    const outcome = await h.permission(
      [
        { optionId: 'allow_1', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'allow_always_1', name: 'Always allow', kind: 'allow_always' },
        { optionId: 'reject_1', name: 'Reject', kind: 'reject_once' },
      ],
      { toolCallId: 'call_perm', title: 'Needs permission' },
    )
    const chosen = outcome?.outcome === 'selected' ? outcome.optionId : 'cancelled'
    h.marker(`perm-option:${chosen}`)
    h.toolUpdate('call_perm', 'completed', { content: toolContentText(`permission:${chosen}`) })
    h.text(`permission:${chosen}`)
    h.finish('end_turn')
  },

  async 'perm-only-allow-always'(h) {
    h.toolCall('call_always', 'Only always')
    const outcome = await h.permission(
      [{ optionId: 'always_1', name: 'Always allow', kind: 'allow_always' }],
      { toolCallId: 'call_always', title: 'Only always' },
    )
    const chosen = outcome?.outcome === 'selected' ? outcome.optionId : 'cancelled'
    h.marker(`perm-option:${chosen}`)
    h.text(`permission:${chosen}`)
    h.finish('end_turn')
  },

  async 'perm-before-tool'(h) {
    const outcome = await h.permission(
      [
        { optionId: 'allow_1', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject_1', name: 'Reject', kind: 'reject_once' },
      ],
      { toolCallId: 'early_call', title: 'Early permission' },
    )
    const chosen = outcome?.outcome === 'selected' ? outcome.optionId : 'cancelled'
    h.marker(`perm-option:${chosen}`)
    h.toolCall('early_call', 'Early permission')
    h.toolUpdate('early_call', 'completed', { content: toolContentText('early result') })
    h.text(`permission:${chosen}`)
    h.finish('end_turn')
  },

  async 'cancel-with-pending-perm'(h) {
    h.toolCall('call_cancel', 'Cancel me')
    const permission = h.permission(
      [
        { optionId: 'allow_1', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject_1', name: 'Reject', kind: 'reject_once' },
      ],
      { toolCallId: 'call_cancel', title: 'Cancel me' },
    )
    let permOutcome
    permission.then(value => { permOutcome = value }).catch(() => {})
    for (let index = 0; index < 40; index += 1) {
      if (isCancelled()) break
      h.text(`tick${index} `)
      await delay(50)
    }
    await Promise.race([permission, delay(1000)]).catch(() => {})
    if (permOutcome !== undefined) h.marker(`perm-outcome:${permOutcome?.outcome === 'selected' ? permOutcome.optionId : 'cancelled'}`)
    h.marker('cancelled')
    h.finish('cancelled')
  },

  async 'cancel-hang-kill'(h) {
    h.text('hanging forever ')
    for (let index = 0; index < 600; index += 1) {
      if (isCancelled()) {
        h.marker('cancel-ignored')
        // Deliberately never settle the prompt.
        await delay(60_000)
        return
      }
      await delay(50)
    }
    h.finish('end_turn')
  },

  async 'resume-and-load'(h) {
    h.text('resumed context')
    h.finish('end_turn')
  },

  async 'bad-json'(h) {
    h.text('before bad json')
    await delay(10)
    emitLine('this line is not JSON at all\n')
    await delay(200)
    h.finish('end_turn')
  },

  async 'line-too-large'(h) {
    h.text('before huge line')
    await delay(10)
    emitLine(`${'z'.repeat(9 * 1024 * 1024)}\n`)
    await delay(200)
    h.finish('end_turn')
  },

  async 'crash-mid-prompt'(h) {
    h.text('about to crash')
    await delay(20)
    process.stderr.write('fatal: invalid API key sk-abcdefghijklmnopqrstuvwxyz012345\n')
    process.exit(137)
  },

  async 'unadvertised-rpc-and-flood'(h) {
    h.toolCall('call_flood', 'Flood tool')
    let fsCode = 'none'
    try {
      await requestReverse('fs/read_text_file', { sessionId: state.sessionId, path: '/etc/hosts', line: 1, limit: 1 })
      fsCode = 'unexpected-success'
    } catch (error) {
      fsCode = String(error?.code ?? error)
    }
    h.marker(`fs-response:${fsCode}`)
    for (let index = 0; index < 2000; index += 1) h.text('a')
    h.toolUpdate('call_flood', 'completed', { content: toolContentText('flood result') })
    h.text(' flood done')
    h.finish('end_turn')
  },

  async 'tool-concurrent-batch'(h) {
    h.toolCall('batch_1', 'Read a.ts', { kind: 'read', rawInput: { file_path: 'a.ts' } })
    h.toolCall('batch_2', 'Search pattern', { kind: 'search', rawInput: { pattern: 'foo', path: 'src' } })
    await h.delay(20)
    h.toolUpdate('batch_1', 'completed', { content: toolContentText('contents of a.ts') })
    h.toolUpdate('batch_2', 'completed', { content: toolContentText('src/a.ts:1:foo') })
    h.text('batch done')
    h.finish('end_turn')
  },

  async 'structured-tools'(h) {
    h.toolCall('st_exec', 'Run tests', { kind: 'execute', rawInput: { command: 'npm test', cwd: '/repo', description: 'Run suite' } })
    h.toolUpdate('st_exec', 'completed', { content: toolContentText('ok'), rawOutput: { exitCode: 0 } })
    h.toolCall('st_edit', 'Edit app.ts', { kind: 'edit', rawInput: { file_path: 'src/app.ts' } })
    h.toolUpdate('st_edit', 'completed', {
      content: [{ type: 'diff', path: 'src/app.ts', oldText: 'v1', newText: 'v2' }],
    })
    h.toolCall('st_fetch', 'Fetch docs', { kind: 'fetch', rawInput: { url: 'https://example.com/docs' } })
    h.toolUpdate('st_fetch', 'completed', { content: toolContentText('<html>ok</html>'), rawOutput: { statusCode: 200 } })
    h.text('structured done')
    h.finish('end_turn')
  },

  async 'available-commands'(h) {
    sendUpdate({
      sessionUpdate: 'available_commands_update',
      availableCommands: [
        { name: 'plan', description: 'Create implementation plan' },
        { name: 'review', description: 'Review diff', input: { hint: '[branch]' } },
      ],
    })
    h.text('commands ready')
    h.finish('end_turn')
  },

  async 'agy-inline-404'(h) {
    h.text('Attempting upstream request...')
    await h.delay(10)
    h.text('⚠ NOT_FOUND (code 404): Requested entity was not found.\n')
    h.finish('end_turn')
  },

  async 'long-open-tool'(h) {
    h.toolCall('sched_1', 'Run schedule', { kind: 'other', rawInput: { DurationSeconds: 900, Prompt: 'Check' } })
    // Outlasts a short promptTimeoutMs while the tool call stays open.
    await h.delay(350)
    h.toolUpdate('sched_1', 'completed', { content: toolContentText('timer fired') })
    h.text('schedule finished')
    h.finish('end_turn')
  },

  async 'wedged-open-tool'(h) {
    h.toolCall('wedged_1', 'Hung tool', { kind: 'execute', rawInput: { command: 'sleep 9999' } })
    for (let index = 0; index < 600; index += 1) {
      if (isCancelled()) {
        h.marker('wedged-tool-cancel-ignored')
        await delay(60_000)
        return
      }
      await delay(50)
    }
    h.finish('end_turn')
  },

  async 'open-tool-then-silence'(h) {
    h.toolCall('ok_1', 'Bounded tool', { kind: 'execute', rawInput: { command: 'echo ok' } })
    await h.delay(220)
    h.toolUpdate('ok_1', 'completed', { content: toolContentText('ok') })
    await h.waitCancelled()
    h.finish('cancelled')
  },

  async 'v2-bg-terminal'(h) {
    const tid = 'term_bg_1'
    state.bgTerminals.set(tid, { running: true })
    sendUpdate({
      sessionUpdate: 'terminal_update',
      terminalId: tid,
      command: 'npm run dev',
      cwd: process.cwd(),
      capabilities: { cancel: {} },
    })
    sendUpdate({
      sessionUpdate: 'terminal_output_chunk',
      terminalId: tid,
      data: Buffer.from('dev server starting\n', 'utf8').toString('base64'),
    })
    h.text('started background server')
    h.finish('end_turn', { inputTokens: 5, outputTokens: 7, totalTokens: 12 }, [{ type: 'terminal', terminalId: tid }])
    // Continue emitting terminal output after foreground turned idle.
    await h.delay(25)
    if (state.bgTerminals.get(tid)?.running) {
      sendUpdate({
        sessionUpdate: 'terminal_output_chunk',
        terminalId: tid,
        data: Buffer.from('listening on :3000\n', 'utf8').toString('base64'),
      })
    }
  },

  async 'v2-permission'(h) {
    const id = `perm_${++state.permissionSeq}`
    const outcome = await new Promise((resolve, reject) => {
      pendingReverse.set(id, {
        resolve: (result) => resolve(result?.outcome ?? result),
        reject,
        kind: 'permission',
      })
      send({
        jsonrpc: '2.0',
        id,
        method: 'session/request_permission',
        params: {
          sessionId: state.sessionId,
          title: 'Run deploy script',
          description: 'Execute ./deploy.sh',
          subject: { type: 'command', command: './deploy.sh', cwd: process.cwd(), toolCallId: 'cmd_1' },
          options: [
            { optionId: 'allow_1', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_1', name: 'Reject', kind: 'reject_once' },
          ],
        },
      })
    })
    h.text(`v2-perm:${outcome?.outcome === 'selected' ? outcome.optionId : outcome?.outcome ?? 'unknown'}`)
    h.finish('end_turn')
  },

  async 'v2-bg-tool-cancel'(h) {
    const tcid = 'tc_bg_1'
    state.bgTools.set(tcid, { running: true })
    sendUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: tcid,
      title: 'Background index build',
      status: 'in_progress',
      capabilities: { cancel: {} },
    })
    h.text('indexing in background')
    h.finish('end_turn', undefined, [{ type: 'tool_call', toolCallId: tcid }])
  },

  async 'v2-claude-bg-bash'(h) {
    h.toolCall('bash_v2_1', 'Bash', {
      kind: 'execute',
      rawInput: { command: 'npm run build', description: 'Build project', run_in_background: true },
    })
    h.toolUpdate('bash_v2_1', 'completed', {
      content: toolContentText('Command running in background with ID: bg_99'),
      rawOutput: { backgroundTaskId: 'bg_99' },
    })
    h.text('started in v2')
    h.finish('end_turn')
  },

  async 'quota-and-cost'(h) {
    sendUpdate({
      sessionUpdate: 'usage_update',
      used: 18_500,
      size: 200_000,
      cost: { amount: 0.32, currency: 'USD' },
    })
    h.send({
      jsonrpc: '2.0',
      method: 'quota/status_update',
      params: {
        pools: [{
          poolId: 'codex',
          label: 'Codex',
          meters: [
            { meterId: 'primary', usedPercent: 67.00000000000001, window: 'PT5H', resetsAt: 1797271200 },
          ],
        }],
      },
    })
    h.text('quota-and-cost-ok')
    h.finish('end_turn')
  },

  async 'quota-meta-ignored-when-protocol'(h) {
    sendUpdate({
      sessionUpdate: 'usage_update',
      used: 19_000,
      size: 200_000,
      _meta: {
        rate_limits: {
          primary: { used_percent: 99, window_minutes: 300 },
        },
      },
    })
    h.text('meta-sent')
    h.finish('end_turn')
  },

  async 'quota-meta-out-of-range-ts'(h) {
    sendUpdate({
      sessionUpdate: 'usage_update',
      used: 12_000,
      size: 200_000,
      cost: { amount: 0.05, currency: 'USD' },
      _meta: {
        rate_limits: {
          primary: { used_percent: 40, window_minutes: 300, resets_at: 1e30 },
        },
      },
    })
    h.text('out-of-range-ok')
    h.finish('end_turn')
  },

  async 'quota-exceeded'(h) {
    h.fail(-32003, 'rate limit exceeded', {
      poolId: 'claude',
      meterId: 'five_hour',
      resetsAt: '2026-12-14T18:00:00Z',
    })
  },
}

async function runPrompt(promptId, textValue, prompt) {
  const name = scenarioName(textValue)
  const scenario = scenarios[name]
  state.cancelled = false
  let finished = false
  const finishResult = { stopReason: 'end_turn' }
  const isV2 = state.protocolVersion === 2

  if (isV2) {
    respond(promptId, { messageId: `msg_${state.promptCount}` })
    sendUpdate({ sessionUpdate: 'state_update', state: 'running' })
  }

  const finish = (stopReason, usage, background) => {
    if (finished) return
    finished = true
    if (isV2) {
      sendUpdate({
        sessionUpdate: 'state_update',
        state: 'idle',
        stopReason,
        ...(usage === undefined ? {} : { usage }),
        ...(background === undefined ? {} : { background }),
      })
    } else {
      respond(promptId, { stopReason, ...(usage === undefined ? {} : { usage }) })
    }
    state.activePrompt = null
  }

  const fail = (code, message, data) => {
    if (finished) return
    finished = true
    respondError(promptId, code, message, data)
    state.activePrompt = null
  }

  const helper = {
    prompt,
    text,
    thought,
    toolCall,
    toolUpdate,
    marker,
    finish,
    fail,
    isCancelled,
    waitCancelled,
    delay,
    permission: requestPermission,
    // Escape hatch for a scenario that wants to crash the whole process.
    send,
  }

  helper.permission = (options, toolCallInfo) => {
    const promise = requestPermission(options, toolCallInfo)
    promise.catch(() => {})
    return promise
  }

  if (scenario === undefined) {
    text(`unknown scenario ${name}`)
    finish('end_turn')
    return
  }
  try {
    await scenario(helper)
  } catch (error) {
    marker(`scenario-error:${String(error?.message ?? error)}`)
  }
  // Scenarios that only recorded a finish still need their PromptResponse.
  if (!finished) finish(finishResult.stopReason)
}

function handleNotification(method, params) {
  if (method === 'session/cancel') {
    state.cancelled = true
    marker('cancel-notification')
    const resolvers = state.cancelResolvers.splice(0)
    for (const resolve of resolvers) resolve()
    return
  }
}

function handleReverseResponse(message) {
  const entry = pendingReverse.get(message.id)
  if (entry === undefined) return false
  pendingReverse.delete(message.id)
  if ('error' in message) entry.resolve({ __error: message.error })
  else entry.resolve(message.result)
  return true
}

async function handleRequest(id, method, params) {
  switch (method) {
    case 'initialize': {
      if (MODE === 'startup-timeout') return
      if (STARTUP_DELAY_MS > 0) await delay(STARTUP_DELAY_MS)
      if (PROTOCOL_MODE === 'v1-reject-v2' && params?.protocolVersion === 2) {
        respondError(id, -32602, 'unsupported ACP protocol version 2')
        return
      }
      if (PROTOCOL_MODE === '2' && params?.protocolVersion === 2) {
        state.protocolVersion = 2
        respond(id, {
          protocolVersion: 2,
          info: { name: 'fake-acp-v2', title: 'Fake ACP v2', version: '2.0.0' },
          capabilities: {
            session: {
              prompt: { image: {}, embeddedContext: {} },
              options: {},
              title: {},
            },
          },
          authMethods: [],
        })
        return
      }
      state.protocolVersion = 1
      if (PROTOCOL_MODE === 'v1-downgrade') {
        marker(`v1-init-elicitation:${String(params?.clientCapabilities?.elicitation?.form !== undefined)}`)
      }
      const caps = mergeCaps(defaultCaps())
      if (MODE === 'load-only') {
        delete caps.sessionCapabilities.resume
        caps.loadSession = true
      }
      respond(id, {
        protocolVersion: 1,
        agentInfo: MODE.startsWith('catalog-')
          ? { name: '@agentclientprotocol/codex-acp', title: 'Fake Codex ACP', version: '2.12.0' }
          : MODE === 'agy-inline-404' || MODE === 'antigravity-orchestrator' || MODE === 'antigravity-orchestrator-controls'
            ? { name: 'antigravity', title: 'Antigravity', version: '1.5.17' }
            : { name: 'fake-acp', title: 'Fake ACP', version: '0.0.0' },
        agentCapabilities: caps,
        authMethods: MODE === 'auth-required' ? [{ id: 'oauth-personal', name: 'OAuth personal', description: 'Sign in' }] : [],
      })
      return
    }
    case 'session/options': {
      if (MODE === 'catalog-unsupported') return respondError(id, -32601, 'Method not found')
      if (MODE === 'catalog-new-error') return respondError(id, -32601, 'Method not found')
      if (MODE === 'catalog-auth-error') return respondError(id, -32000, 'Authentication required')
      if (MODE === 'catalog-success') return respond(id, { configOptions: configOptions() })
      return respondError(id, -32601, 'Method not found')
    }
    case 'session/new': {
      if (MODE === 'catalog-new-error') {
        process.stderr.write('[UNDICI-EHPA] Warning: EnvHttpProxyAgent is experimental\n')
        await delay(10)
        return respondError(id, -32603, 'Internal error')
      }
      if (MODE === 'auth-required') {
        respondError(id, -32000, 'Authentication required')
        return
      }
      state.sessionId = `sess_fake_${++state.promptCount}`
      const opts = state.protocolVersion === 2
        ? configOptions().map(({ id: optId, ...rest }) => ({ configId: optId, ...rest }))
        : configOptions()
      respond(id, { sessionId: state.sessionId, configOptions: opts })
      return
    }
    case 'session/set_config_option':
      if (state.protocolVersion === 2 && params?.type !== 'id' && params?.type !== 'boolean') {
        return respondError(id, -32602, 'v2 session/set_config_option requires type')
      }
      if (MODE === 'antigravity-orchestrator-controls') {
        if (params?.configId === 'model' && ['model:gemini-4-neon', 'gemini-pro-orchestrator'].includes(params.value)) {
          state.model = params.value
        } else if (params?.configId === 'mode' && ['default', 'auto'].includes(params.value)) {
          state.mode = params.value
        } else if (params?.configId === 'thought_level' && state.model === 'model:gemini-4-neon') {
          state.effort = params.value
        } else if (params?.configId === 'orchestrator_planner_model' && ['gemini-4-neon', 'gemini-4-carbon'].includes(params.value)) {
          state.plannerModel = params.value
          state.plannerEffort = params.value === 'gemini-4-carbon' ? 'medium' : 'high'
        } else if (params?.configId === 'orchestrator_planner_effort') {
          const valid = state.plannerModel === 'gemini-4-carbon' ? ['medium', 'max'] : ['low', 'high']
          if (!valid.includes(params.value)) return respondError(id, -32602, 'Invalid planner effort')
          state.plannerEffort = params.value
        } else if (params?.configId === 'orchestrator_executor_model' && ['gemini-4-hydrogen', 'gemini-4-neon'].includes(params.value)) {
          state.executorModel = params.value
          state.executorEffort = params.value === 'gemini-4-neon' ? 'low' : 'medium'
        } else if (params?.configId === 'orchestrator_executor_effort') {
          const valid = state.executorModel === 'gemini-4-neon' ? ['low', 'xhigh'] : ['low', 'medium']
          if (!valid.includes(params.value)) return respondError(id, -32602, 'Invalid executor effort')
          state.executorEffort = params.value
        } else {
          return respondError(id, -32602, `Unknown config option: ${String(params?.configId ?? '')}`)
        }
        respond(id, { configOptions: configOptions() })
        return
      }
      if (MODE === 'antigravity-orchestrator') {
        if (params?.configId === 'model' && ['model:gemini-4-neon', 'gemini-pro-orchestrator', 'gemini-pro-orchestrator-neon'].includes(params.value)) {
          state.model = params.value
          const nextEfforts = effortOptions[state.model]
          if (nextEfforts !== undefined && !nextEfforts.some(option => option.value === state.effort)) {
            state.effort = nextEfforts[0].value
          }
        }
        else if (params?.configId === 'mode' && ['default', 'auto'].includes(params.value)) state.mode = params.value
        else if (params?.configId === 'thought_level') {
          const offered = effortOptions[state.model]
          if (offered === undefined || !offered.some(option => option.value === params.value)) {
            return respondError(id, -32602, `Thinking level ${JSON.stringify(String(params.value))} is not offered for model ${JSON.stringify(state.model)}`)
          }
          state.effort = params.value
        }
        else return respondError(id, -32602, `Unknown config option: ${String(params?.configId ?? '')}`)
        respond(id, { configOptions: configOptions() })
        return
      }
      if (params?.configId === 'model' && ['small', 'large'].includes(params.value)) {
        state.model = params.value
        if (!effortOptions[state.model].some(option => option.value === state.effort)) {
          state.effort = effortOptions[state.model][0].value
        }
      }
      else if (params?.configId === 'mode' && ['ask', 'review'].includes(params.value)) state.mode = params.value
      else if (params?.configId === 'reasoning_effort' && effortOptions[state.model].some(option => option.value === params.value)) {
        state.effort = params.value
      }
      else return respondError(id, -32602, 'Unknown option')
      respond(id, {
        configOptions: state.protocolVersion === 2
          ? configOptions().map(({ id: optId, ...rest }) => ({ configId: optId, ...rest }))
          : configOptions(),
      })
      return
    case 'terminal/cancel': {
      const tid = params?.terminalId
      const entry = state.bgTerminals.get(tid)
      if (entry !== undefined) entry.running = false
      marker(`terminal-cancel:${String(tid)}`)
      respond(id, {})
      sendUpdate({
        sessionUpdate: 'terminal_update',
        terminalId: String(tid),
        exitStatus: { signal: 'SIGTERM' },
        capabilities: { cancel: null },
      })
      sendUpdate({ sessionUpdate: 'state_update', state: 'idle', background: [] })
      return
    }
    case 'tool_call/cancel': {
      const tcid = params?.toolCallId
      const entry = state.bgTools.get(tcid)
      if (entry !== undefined) entry.running = false
      marker(`tool-call-cancel:${String(tcid)}`)
      respond(id, {})
      sendUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: String(tcid),
        status: 'cancelled',
        capabilities: { cancel: null },
      })
      sendUpdate({ sessionUpdate: 'state_update', state: 'idle', background: [] })
      return
    }
    case 'session/resume': {
      if (MODE === 'resume-404') {
        respondError(id, -32002, 'Resource not found')
        return
      }
      if (MODE === 'load-only') {
        respondError(id, -32601, 'Method not found')
        return
      }
      if (MODE === 'resume-resets-options') {
        state.model = 'small'
        state.mode = 'ask'
        state.effort = 'low'
      }
      state.sessionId = params?.sessionId ?? state.sessionId
      respond(id, { configOptions: configOptions() })
      return
    }
    case 'session/load': {
      state.sessionId = params?.sessionId ?? state.sessionId
      for (let index = 0; index < 5; index += 1) {
        sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `replayed-${index} ` } })
      }
      respond(id, {})
      return
    }
    case 'session/close':
      respond(id, {})
      return
    case 'session/set_title': {
      if (CAPS_RAW === undefined || CAPS_RAW === '') return respondError(id, -32601, 'Method not found')
      let caps
      try { caps = JSON.parse(CAPS_RAW) } catch { return respondError(id, -32601, 'Method not found') }
      if (caps?.sessionCapabilities?.title === undefined) return respondError(id, -32601, 'Method not found')
      state.title = typeof params?.title === 'string' ? params.title : state.title
      marker(`set-title:${String(state.title)}`)
      respond(id, { title: state.title ?? '' })
      return
    }
    case 'session/list': {
      respond(id, {
        sessions: [{
          sessionId: state.sessionId ?? 'sess_fake',
          cwd: params?.cwd ?? process.cwd(),
          ...state.title === undefined ? {} : { title: state.title },
        }],
      })
      return
    }
    case 'auth/status': {
      respond(id, { state: process.env.FAKE_ACP_AUTH_STATE ?? 'authenticated', accounts: [{ label: 'Fake account', active: true }] })
      return
    }
    case 'quota/status': {
      respond(id, {
        pools: [{
          poolId: 'codex',
          label: 'Codex',
          meters: [
            { meterId: 'primary', usedPercent: 25, window: 'PT5H', resetsAt: '2026-12-14T18:00:00Z' },
            { meterId: 'secondary', usedPercent: 10, window: 'P7D', resetsAt: '2026-12-20T00:00:00Z' },
          ],
        }],
      })
      return
    }
    case 'session/prompt': {
      state.promptCount += 1
      state.activePrompt = { id }
      state.sessionId = params?.sessionId ?? state.sessionId
      const prompt = Array.isArray(params?.prompt) ? params.prompt : []
      const textValue = prompt.filter(part => part?.type === 'text').map(part => part.text).join('')
      void runPrompt(id, textValue, prompt)
      return
    }
    default:
      respondError(id, -32601, `Method not found: ${method}`)
  }
}

function start() {
  beat()
  if (aliveFile !== undefined) heartbeatTimer = setInterval(beat, 100)
  if (NOISE_LINES > 0) {
    for (let index = 0; index < NOISE_LINES; index += 1) emitLine(`fake-acp startup noise ${index}\n`)
  }
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', line => {
    const trimmed = line.trim()
    if (trimmed === '') return
    let message
    try {
      message = JSON.parse(trimmed)
    } catch {
      marker('client-sent-bad-json')
      return
    }
    if (typeof message?.method === 'string') {
      if (message.id === undefined || message.id === null) {
        handleNotification(message.method, message.params)
        return
      }
      void handleRequest(message.id, message.method, message.params)
      return
    }
    if (!handleReverseResponse(message)) marker('unknown-reply')
  })
  rl.on('close', () => {
    if (!state.exiting) {
      state.exiting = true
      // Let a pending prompt cancellation settle before exiting when possible.
      setTimeout(() => { stopBeat(); process.exit(0) }, 10).unref?.()
    }
  })
}

process.on('exit', () => { stopBeat() })
process.on('SIGTERM', () => {
  stopBeat()
  process.exit(143)
})
process.on('SIGINT', () => {
  stopBeat()
  process.exit(130)
})

start()
