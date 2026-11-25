#!/usr/bin/env node
/**
 * Real-backend ACP smoke: S0–S8 from `docs/acp-execution-plan.md` §11.4.
 *
 *   npx tsx test/acp-smoke/smoke.mjs [backend ...] [--json] [--allow] [--out file]
 *
 * Backends: dsh-acp, hermes, codex, claude-code, antigravity, opencode. Missing binaries
 * and unavailable credentials are reported as SKIP with the concrete reason —
 * this harness never fakes a pass.
 *
 * Notes:
 * - S2/S3/S4/S5 spend real model tokens on prompt-capable backends; prompts are
 *   deliberately tiny.
 * - S8 (two backends side by side in the sidebar) is a DSH-UI property verified
 *   by the Layer 3 integration composition (two backends, two projection icons);
 *   it is reported SKIP here with that reference rather than duplicated.
 */
import { writeFileSync } from 'node:fs'
import {
  backendCatalogue,
  makeClient,
  runPrompt,
  s0Version,
  summarizeEvents,
  waitProcessGone,
} from './lib.mjs'

const argv = process.argv.slice(2)
const json = argv.includes('--json')
const allow = argv.includes('--allow')
const outIndex = argv.indexOf('--out')
const outFile = outIndex >= 0 ? argv[outIndex + 1] : undefined
const names = argv.filter(argument => !argument.startsWith('--') && argument !== outFile)
const catalogue = backendCatalogue()
const selected = names.length === 0 ? Object.keys(catalogue) : names
const results = []
const startedAll = Date.now()

function statusOf(steps) {
  if (steps.some(step => step.status === 'FAIL')) return 'FAIL'
  if (steps.every(step => step.status === 'SKIP')) return 'SKIP'
  if (steps.some(step => step.status === 'PASS')) return 'PASS'
  return 'SKIP'
}

async function runBackend(id) {
  const backend = catalogue[id]
  const result = { backend: id, label: backend?.label ?? id, note: backend?.note, startedAt: new Date().toISOString(), steps: [] }
  const step = (name, status, detail) => {
    result.steps.push({ step: name, status, detail })
    if (!json) console.log(`  [${status}] ${id} ${name}${detail === undefined ? '' : ` — ${String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 500)}`}`)
  }
  if (backend === undefined) {
    step('backend catalogue', 'FAIL', `unknown backend "${id}"`)
    result.status = 'FAIL'
    return result
  }
  if (!json) console.log(`\n## ${id} — ${backend.label}`)

  // S0
  let version
  try {
    version = await s0Version({ ...backend, env: { ...backend.env } })
    result.version = version
    step('S0 binary/version', 'PASS', `${version.executable} :: ${version.version || version.versionError || ''}`)
  } catch (error) {
    step('S0 binary/version', 'SKIP', `binary not available: ${error instanceof Error ? error.message : String(error)}`)
    result.status = 'SKIP'
    result.reason = 'binary not installed'
    return result
  }

  const cwd = process.cwd()
  let client = makeClient(backend, { cwd })
  let session
  const cleanup = async () => {
    await client?.close().catch(() => {})
  }

  // S1
  try {
    const initialize = await client.initialize(new AbortController().signal)
    result.handshake = initialize
    step('S1 initialize', 'PASS', {
      protocolVersion: initialize.protocolVersion,
      capabilities: initialize.capabilities,
      agentInfo: initialize.agentInfo,
      authMethods: (initialize.authMethods ?? []).map(method => method.id),
    })
  } catch (error) {
    step('S1 initialize', 'FAIL', { error: error instanceof Error ? error.message : String(error), code: error?.code, stderrTail: client.stderrTail() })
    step('S6 resume', 'SKIP', 'no handshake')
    step('S7 close', 'SKIP', 'no process to close')
    await cleanup()
    result.status = 'FAIL'
    return result
  }

  // S2
  try {
    session = await client.newSession({ cwd, signal: new AbortController().signal })
    result.session = session
    step('S2 session/new', 'PASS', { acpSessionId: session.acpSessionId })
  } catch (error) {
    const pid = client.processId
    step('S2 session/new', 'FAIL', { error: error instanceof Error ? error.message : String(error), code: error?.code, stderrTail: client.stderrTail() })
    step('S6 resume', 'SKIP', 'no ACP session was created')
    await cleanup()
    step('S7 close', (pid === undefined || await waitProcessGone(pid)) ? 'PASS' : 'FAIL', { pid })
    result.status = 'FAIL'
    return result
  }

  let promptUsable = false
  if (backend.promptCapable !== true) {
    step('S2 text prompt', 'SKIP', 'loopback server needs model credentials for prompts; lifecycle covered instead')
    step('S3 tool call', 'SKIP', 'no prompt turn attempted')
    step('S4 permission', 'SKIP', 'no prompt turn attempted')
    step('S5 cancel', 'SKIP', 'no prompt turn attempted')
  } else {
    // S2 text prompt
    try {
      const promptResult = await runPrompt(client, session.acpSessionId, 'Reply with exactly: smoke-ok', { allow, timeoutMs: Number(process.env.ACP_SMOKE_PROMPT_TIMEOUT_MS ?? 180_000) })
      if (promptResult.error !== undefined) {
        step('S2 text prompt', 'FAIL', promptResult.error)
      } else {
        step('S2 text prompt', 'PASS', { text: promptResult.text.slice(0, 120), events: summarizeEvents(promptResult.events), elapsedMs: promptResult.elapsedMs })
      }
    } catch (error) {
      step('S2 text prompt', 'FAIL', { error: error instanceof Error ? error.message : String(error) })
    }
    promptUsable = result.steps.filter(entry => entry.step === 'S2 text prompt').at(-1)?.status === 'PASS'

    // S3 tool mirror
    if (!promptUsable) step('S3 tool call', 'SKIP', 'upstream model unavailable: the text prompt failed')
    else try {
      const promptResult = await runPrompt(
        client,
        session.acpSessionId,
        'Use your shell tool to list the files in the current working directory, then answer with one short sentence.',
        { allow, timeoutMs: Number(process.env.ACP_SMOKE_PROMPT_TIMEOUT_MS ?? 180_000) },
      )
      if (promptResult.error !== undefined) step('S3 tool call', 'FAIL', promptResult.error)
      else if (promptResult.toolStarts < 1) step('S3 tool call', 'SKIP', 'model answered without using a tool')
      else step('S3 tool call', 'PASS', { toolStarts: promptResult.toolStarts, events: summarizeEvents(promptResult.events) })
    } catch (error) {
      step('S3 tool call', 'FAIL', { error: error instanceof Error ? error.message : String(error) })
    }

    // S4 permission allow (file creation needs approval in most adapters)
    if (!promptUsable) step('S4 permission', 'SKIP', 'upstream model unavailable: the text prompt failed')
    else try {
      const promptResult = await runPrompt(
        client,
        session.acpSessionId,
        'Create the file /tmp/acp-smoke-ok.txt containing exactly the word ok, then say done.',
        { allow: true, timeoutMs: Number(process.env.ACP_SMOKE_PROMPT_TIMEOUT_MS ?? 180_000) },
      )
      if (promptResult.error !== undefined) step('S4 permission', 'FAIL', promptResult.error)
      else if (promptResult.permissions.length === 0) step('S4 permission', 'SKIP', 'adapter answered without requesting permission (approval mode)')
      else step('S4 permission', 'PASS', { permissionKinds: promptResult.permissions, toolStarts: promptResult.toolStarts })
    } catch (error) {
      step('S4 permission', 'FAIL', { error: error instanceof Error ? error.message : String(error) })
    }
  }

  // S6 resume from a fresh process
  try {
    await cleanup()
    client = makeClient(backend, { cwd })
    await client.initialize(new AbortController().signal)
    const resumed = await client.resumeSession({ sessionId: session.acpSessionId, cwd, signal: new AbortController().signal })
    step('S6 resume', 'PASS', { acpSessionId: resumed.acpSessionId, capabilities: client.sessionCapabilities })
    if (backend.promptCapable === true) {
      try {
        const continuation = await runPrompt(client, resumed.acpSessionId, 'Reply with exactly: resumed-ok', { allow, timeoutMs: Number(process.env.ACP_SMOKE_PROMPT_TIMEOUT_MS ?? 180_000) })
        step('S6b prompt after resume', continuation.error === undefined ? 'PASS' : 'FAIL', { text: continuation.text.slice(0, 80), error: continuation.error })
      } catch (error) {
        step('S6b prompt after resume', 'FAIL', { thrown: error instanceof Error ? error.name : typeof error, message: String(error), stack: error instanceof Error ? error.stack?.split('\n').slice(0, 8) : undefined, promptOpen: client.promptOpen, connected: client.connected, stderrTail: client.stderrTail().slice(-1_500) })
      }
    }
  } catch (error) {
    step('S6 resume', 'FAIL', { error: error instanceof Error ? error.message : String(error), code: error?.code })
  }

  // S5 cancel (on the resumed process)
  if (backend.promptCapable === true && !promptUsable) step('S5 cancel', 'SKIP', 'upstream model unavailable: the text prompt failed')
  else if (backend.promptCapable === true) try {
    const controller = new AbortController()
    const started = Date.now()
    const timer = setTimeout(() => controller.abort(new Error('smoke cancel')), 3_000)
    let aborted = false
    try {
      for await (const event of client.prompt({
        sessionId: session.acpSessionId,
        text: 'Run the shell command `sleep 45`, wait for it to finish, then report the elapsed time.',
        signal: controller.signal,
      })) {
        if (event.type === 'permission') {
          const allowOnce = event.options.find(option => option.kind === 'allow_once')
          if (allowOnce !== undefined) client.respondPermission(event.requestId, { kind: 'selected', optionId: allowOnce.optionId })
          else client.respondPermission(event.requestId, { kind: 'cancelled' })
        }
        if (event.type === 'done' || event.type === 'error') break
      }
    } catch (error) {
      if (error?.name === 'AbortError') aborted = true
      else throw error
    } finally {
      clearTimeout(timer)
    }
    const elapsedMs = Date.now() - started
    step('S5 cancel', aborted ? 'PASS' : 'FAIL', { aborted, elapsedMs })
  } catch (error) {
    step('S5 cancel', 'FAIL', { error: error instanceof Error ? error.message : String(error) })
  }

  // S7 close / no orphan
  const pid = client.processId
  await cleanup()
  const gone = pid === undefined ? true : await waitProcessGone(pid)
  step('S7 close', gone ? 'PASS' : 'FAIL', { pid, processGone: gone })

  step('S8 two backends side by side', 'SKIP', 'DSH-UI property verified by the Layer 3 composition (two backends → distinct acp projection icons); not duplicated per real CLI')

  result.status = statusOf(result.steps.filter(s => s.step !== 'S8 two backends side by side'))
  result.elapsedMs = Date.now() - startedAll
  return result
}

async function main() {
  for (const id of selected) {
    try {
      results.push(await runBackend(id))
    } catch (error) {
      results.push({ backend: id, status: 'FAIL', steps: [{ step: 'harness', status: 'FAIL', detail: String(error) }] })
    }
  }
  const summary = {
    generatedAt: new Date().toISOString(),
    host: { node: process.version, platform: process.platform, arch: process.arch },
    results,
  }
  if (outFile !== undefined) writeFileSync(outFile, `${JSON.stringify(summary, null, 2)}\n`)
  if (json) console.log(JSON.stringify(summary, null, 2))
  else {
    console.log('\n## Summary')
    for (const result of results) {
      const counts = { PASS: 0, FAIL: 0, SKIP: 0 }
      for (const step of result.steps) counts[step.status] += 1
      console.log(`- ${result.backend}: ${result.status} (PASS ${counts.PASS}, FAIL ${counts.FAIL}, SKIP ${counts.SKIP})`)
    }
  }
  const failed = results.filter(result => result.status === 'FAIL')
  process.exit(failed.length === 0 ? 0 : 1)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
