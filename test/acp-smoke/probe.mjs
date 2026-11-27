#!/usr/bin/env node
/**
 * ACP backend probe: S0 (binary/version) + S1 (initialize handshake) and an
 * optional one-turn prompt.
 *
 *   npx tsx test/acp-smoke/probe.mjs <backend> [--prompt <text>] [--json] [--cwd <dir>] [--allow]
 *
 * Backends: dsh-acp, hermes, codex, claude-code, antigravity, opencode (see lib.mjs).
 */
import { backendCatalogue, makeClient, runPrompt, s0Version, summarizeEvents, waitProcessGone } from './lib.mjs'

const args = process.argv.slice(2)
const backendName = args[0]
const json = args.includes('--json')
const allow = args.includes('--allow')
const promptIndex = args.indexOf('--prompt')
const prompt = promptIndex >= 0 ? args[promptIndex + 1] : undefined
const cwdIndex = args.indexOf('--cwd')
const cwd = cwdIndex >= 0 ? args[cwdIndex + 1] : undefined

const catalogue = backendCatalogue()
const backend = catalogue[backendName]
if (backend === undefined) {
  console.error(`unknown backend "${backendName ?? ''}"; choose one of: ${Object.keys(catalogue).join(', ')}`)
  process.exit(2)
}

const report = { backend: backendName, label: backend.label, note: backend.note, cwd: cwd ?? process.cwd(), steps: [] }
function step(name, value) {
  report.steps.push({ step: name, ...value })
  if (!json) console.log(`\n## ${name}`)
  if (!json) console.log(JSON.stringify(value, null, 2))
}

async function main() {
  try {
    const s0 = await s0Version({ ...backend, env: { ...backend.env } })
    step('S0 binary/version', s0)
  } catch (error) {
    step('S0 binary/version', { ok: false, error: error instanceof Error ? error.message : String(error) })
    report.ok = false
    finish()
    return
  }

  const client = makeClient(backend, { cwd })
  const signal = new AbortController().signal
  try {
    const initialize = await client.initialize(signal)
    step('S1 initialize', { ok: true, initialize, processId: client.processId })
    const session = await client.newSession({ cwd: cwd ?? process.cwd(), signal })
    step('S2 session/new', { ok: true, session })
    const pid = client.processId
    if (prompt !== undefined && prompt !== '') {
      const result = await runPrompt(client, session.acpSessionId, prompt, { allow, timeoutMs: 180_000 })
      step('S3 prompt', {
        ok: result.error === undefined,
        text: result.text.slice(0, 2_000),
        events: summarizeEvents(result.events),
        toolStarts: result.toolStarts,
        permissions: result.permissions,
        contextUsage: client.contextUsage ?? null,
        done: result.done,
        error: result.error,
        elapsedMs: result.elapsedMs,
      })
    }
    // S6: resume the ACP session from a fresh process.
    await client.close()
    const promptAfterClose = await prompt !== undefined
    void promptAfterClose
    const resumed = makeClient(backend, { cwd })
    try {
      await resumed.initialize(new AbortController().signal)
      const resumeResult = await resumed.resumeSession({
        sessionId: session.acpSessionId,
        cwd: cwd ?? process.cwd(),
        signal: new AbortController().signal,
      })
      const resumedPid = resumed.processId
      await resumed.close()
      step('S6 resume', {
        ok: true,
        acpSessionId: resumeResult.acpSessionId,
        processGone: resumedPid === undefined ? undefined : await waitProcessGone(resumedPid),
      })
    } catch (error) {
      step('S6 resume', { ok: false, error: error instanceof Error ? error.message : String(error), code: error?.code })
      await resumed.close().catch(() => {})
    }
    if (pid !== undefined) report.processGone = await waitProcessGone(pid)
    step('S7 close', { ok: true, pid, processGone: report.processGone })
    report.ok = report.ok !== false
  } catch (error) {
    step('handshake', {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      code: error?.code,
      stderrTail: client.stderrTail(),
    })
    report.ok = false
    await client.close().catch(() => {})
  }
  finish()
}

function finish() {
  if (json) console.log(JSON.stringify(report, null, 2))
  process.exit(report.ok === false ? 1 : 0)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
