/**
 * Shared helpers for the real-CLI / loopback ACP smoke tests.
 *
 * Run through tsx (`npx tsx test/acp-smoke/probe.mjs ...`) because the client
 * core is TypeScript. Every helper isolates side effects: the `dsh-acp` backend
 * gets a throwaway `DSH_HOME`, and permission requests default to reject.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAcpClient } from '../../src/acp/index.ts'
import { createNodeProcessSpawner } from '../node-spawner.ts'

export const HERMES = '/Users/gafai/.local/bin/hermes-acp'

/** Backend catalogue used by the smoke harness. */
export function backendCatalogue() {
  const toolBin = '/tmp/acp-tools/node_modules/.bin'
  return {
    'dsh-acp': {
      id: 'dsh-acp',
      label: 'DSH ACP server (loopback)',
      command: process.env.ACP_SMOKE_DSH_BIN ?? '/usr/local/bin/dsh',
      args: ['--profile', 'acp'],
      versionArgs: ['--version'],
      env: { DSH_HOME: mkdtempSync(join(tmpdir(), 'dshhome-acp-loop-')) },
      note: 'Official @deepseek-ai/dsh-acp server; needs model credentials for prompts.',
      promptCapable: false,
    },
    hermes: {
      id: 'hermes',
      label: 'Hermes ACP adapter',
      command: process.env.ACP_SMOKE_HERMES_BIN ?? HERMES,
      args: [],
      versionArgs: ['--version'],
      env: {},
      note: 'Third-party real ACP v1 server installed on this machine.',
      promptCapable: true,
    },
    codex: {
      id: 'codex',
      label: 'Codex ACP adapter',
      command: process.env.ACP_SMOKE_CODEX_BIN ?? join(toolBin, 'codex-acp'),
      args: [],
      versionArgs: ['--version'],
      env: {
        NO_BROWSER: '1',
        // Set CODEX_HOME to an isolated copy of ~/.codex when the caller's
        // sandbox prevents writes to the real one.
        ...(process.env.CODEX_HOME === undefined ? {} : { CODEX_HOME: process.env.CODEX_HOME }),
      },
      note: 'Bridges codex app-server; reuses ~/.codex login.',
      promptCapable: true,
    },
    'claude-code': {
      id: 'claude-code',
      label: 'Claude Agent ACP adapter',
      command: process.env.ACP_SMOKE_CLAUDE_BIN ?? join(toolBin, 'claude-agent-acp'),
      args: [],
      versionArgs: ['--version'],
      env: { CLAUDE_AGENT_ACP_PROTOCOL: 'v1' },
      note: 'Requires `claude login` or ANTHROPIC_API_KEY.',
      promptCapable: true,
    },
    antigravity: {
      id: 'antigravity',
      label: 'Antigravity CLI',
      command: process.env.ACP_SMOKE_AGY_BIN ?? 'agy',
      args: ['acp'],
      versionArgs: ['--version'],
      env: {},
      note: 'Requires the separately distributed Antigravity CLI and a Google login.',
      promptCapable: true,
    },
    opencode: {
      id: 'opencode',
      label: 'OpenCode',
      command: process.env.ACP_SMOKE_OPENCODE_BIN ?? 'opencode',
      args: ['acp'],
      versionArgs: ['--version'],
      env: {},
      note: 'Requires OpenCode 2.x and `opencode auth login`; ACP v1 over stdio.',
      promptCapable: true,
    },
  }
}

export const logger = {
  debug: () => {},
  warn: (message) => process.stderr.write(`[smoke:warn] ${message}\n`),
  error: (message) => process.stderr.write(`[smoke:error] ${message}\n`),
}

/** Create one client for a backend definition. */
export function makeClient(backend, options = {}) {
  return createAcpClient({
    backend: {
      id: backend.id,
      label: backend.label,
      command: backend.command,
      args: backend.args,
      env: { ...backend.env, ...options.env },
      startupTimeoutMs: options.startupTimeoutMs ?? 30_000,
      sessionSetupTimeoutMs: options.sessionSetupTimeoutMs ?? 60_000,
      promptTimeoutMs: options.promptTimeoutMs ?? Number(process.env.ACP_SMOKE_PROMPT_TIMEOUT_MS ?? 180_000),
      cancelGraceMs: options.cancelGraceMs ?? 5_000,
      idleTimeoutMs: 600_000,
      resume: 'auto',
      resumeStrategy: 'resume-or-load-drop-replay',
    },
    cwd: options.cwd ?? process.cwd(),
    spawner: createNodeProcessSpawner(),
    logger,
  })
}

/** S0: executable resolution and `--version` output. */
export async function s0Version(backend) {
  const spawner = createNodeProcessSpawner()
  const started = Date.now()
  const executable = await spawner.resolveExecutable(backend.command, backend.env)
  let version = ''
  let versionError
  try {
    version = execFileSync(executable, backend.versionArgs, {
      encoding: 'utf8',
      timeout: 15_000,
      env: { ...process.env, ...backend.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  } catch (error) {
    versionError = error instanceof Error ? error.message : String(error)
  }
  return { ok: true, executable, version, versionError, elapsedMs: Date.now() - started }
}

export function processAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code !== 'ESRCH'
  }
}

export async function waitProcessGone(pid, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!processAlive(pid)) return true
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  return !processAlive(pid)
}

/**
 * Consume one prompt.
 * @returns collected events, joined text, observed permission option kinds.
 */
export async function runPrompt(client, sessionId, text, options = {}) {
  const events = []
  const permissions = []
  const started = Date.now()
  const controller = new AbortController()
  const promptTimeoutMs = options.timeoutMs ?? Number(process.env.ACP_SMOKE_PROMPT_TIMEOUT_MS ?? 180_000)
  const timeout = setTimeout(() => controller.abort(new Error('smoke prompt timeout')), promptTimeoutMs)
  try {
    for await (const event of client.prompt({ sessionId, text, signal: controller.signal })) {
      events.push(event)
      if (event.type === 'permission') {
        permissions.push(event.options.map(option => option.kind))
        const allow = options.allow === true
        const allowOnce = event.options.find(option => option.kind === 'allow_once')
        if (allow && allowOnce !== undefined) {
          client.respondPermission(event.requestId, { kind: 'selected', optionId: allowOnce.optionId })
        } else {
          client.respondPermission(event.requestId, { kind: 'cancelled' })
        }
      }
      if (event.type === 'done' || event.type === 'error') break
    }
  } finally {
    clearTimeout(timeout)
  }
  const textOut = events.filter(event => event.type === 'text').map(event => event.text).join('')
  return {
    events,
    text: textOut,
    permissions,
    toolStarts: events.filter(event => event.type === 'tool-start').length,
    elapsedMs: Date.now() - started,
    done: events.filter(event => event.type === 'done').map(event => event.stopReason),
    error: events.find(event => event.type === 'error'),
  }
}

export function summarizeEvents(events) {
  return events.map(event => (event.type === 'text' ? `text(${event.text.length})` : event.type))
}
