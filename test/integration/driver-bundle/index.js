/**
 * Isolated-composition integration driver for `@local/dsh-acp-bridge`.
 *
 * The ordinary headless runner composes no agent-preset roster, so this
 * test-only plugin does what a browser session would do: it creates a session
 * with an ACP preset, mounts that preset's (empty) composition, prompts through
 * the standard agent loop, and asserts the DSH host integration invariants:
 *
 * - empty preset registration + preset roster;
 * - `agent.model.select()` from the bridge's `agent/created` listener;
 * - text / thought / tool / permission / pre-tool-permission turns;
 * - local session title (never sent to the CLI);
 * - request header restricted to `acp_tool`;
 * - the `acp` projection summary;
 * - archive closes the CLI, the next prompt resumes it, and plugin disposal
 *   leaves no process behind.
 *
 * It writes a JSON report to `DSH_ITEST_REPORT` and exits non-zero on failure.
 */
import { appendFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const name = 'itest-acp-driver'
export const inject = ['agents']

export function apply(ctx) {
  // Run after the whole composition finishes activating.
  const timer = setTimeout(() => {
    void run(ctx)
  }, 400)
  ctx.effect(() => () => clearTimeout(timer))
}

function userMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

function sessionEvents(session, from = 0) {
  const out = []
  for (let seq = from; seq < session.seq; seq += 1) {
    const event = session.eventAt(seq)
    if (event !== undefined) out.push(event)
  }
  return out
}

// The DSH host runs sandboxed: spawning `ps` from inside it is denied (EPERM).
// Process-table assertions therefore live in the outer runner, which correlates
// its own `ps` samples with the phase markers this driver appends below.
function progress(phase) {
  const file = process.env.DSH_ITEST_PROGRESS
  if (file === undefined || file === '') return
  try {
    appendFileSync(file, `${JSON.stringify({ phase, at: Date.now() })}\n`)
  } catch {
    /* progress is diagnostic only */
  }
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

async function run(ctx) {
  const report = { ok: true, steps: [], failures: [], meta: { sessionIds: [] } }
  const fail = (name, detail) => {
    report.ok = false
    report.steps.push({ name, ok: false, detail })
    report.failures.push({ name, detail })
  }
  const check = (name, condition, detail) => {
    if (condition) report.steps.push({ name, ok: true })
    else fail(name, detail)
  }
  const reportPath = process.env.DSH_ITEST_REPORT
  const decisionFile = process.env.DSH_ITEST_DECISION_FILE

  try {
    const presets = ctx.get('agentPresets')
    if (presets === undefined) throw new Error('agentPresets service is missing from the test composition')
    const backends = ctx.get('acpBridgeBackends') // never provided; keeps the field list explicit
    void backends

    // ---- §2.7: preset roster + empty preset registration ------------------
    const roster = await presets.list()
    const rosterIds = roster.map(preset => preset.id)
    check('roster lists acp-fake', rosterIds.includes('acp-fake'), JSON.stringify(rosterIds))
    check('roster lists acp-fake2', rosterIds.includes('acp-fake2'), JSON.stringify(rosterIds))
    check('roster lists standard', rosterIds.includes('standard'), JSON.stringify(rosterIds))
    report.meta.roster = roster.map(preset => ({ id: preset.id, name: preset.name, error: preset.error }))

    // ---- native model catalog omits acp provider --------------------------
    const llm = ctx.get('llm')
    if (llm !== undefined) {
      const acpModels = await llm.listModels('acp')
      check('native model catalog omits acp provider models', Array.isArray(acpModels) && acpModels.length === 0, JSON.stringify(acpModels))
    }

    // ---- volatile settings namespace registered in DSH settings -----------
    const settings = ctx.get('settings')
    if (settings !== undefined) {
      const descriptors = settings.describe({ redactSecrets: true })
      const acpSettings = descriptors.find(d => d.ns === 'acp-bridge')
      check('acp-bridge volatile settings descriptor is exposed', acpSettings !== undefined && acpSettings.autoGenerate === false, JSON.stringify(acpSettings?.ns))
      if (acpSettings !== undefined) {
        const currentMax = acpSettings.value?.maxConcurrentSessions
        check('acp-bridge settings carries maxConcurrentSessions', typeof currentMax === 'number' && currentMax >= 1, JSON.stringify(acpSettings.value))
      }
    }

    // ---- create an ACP-preset session the way the browser does ------------
    const resolved = await presets.resolve('acp-fake')
    check('empty preset resolves', resolved.id === 'acp-fake', JSON.stringify(resolved))
    const sessionId = `itest-${Date.now()}`
    report.meta.sessionIds.push(sessionId)
    const handle = await ctx.agents.create({
      sessionId,
      meta: { cwd: process.cwd(), agentPreset: resolved.id },
      // Deliberately the deployment default: the bridge's agent/created
      // listener must rewrite this to acp/fake before the first prompt.
      agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
      setup: async (agentCtx) => {
        await presets.mount(agentCtx, resolved.id)
      },
    })
    const agent = handle.agent
    check('session header records the preset', agent.session.header.agentPreset === 'acp-fake', String(agent.session.header.agentPreset))
    const selection = agent.model.current()
    check(
      'agent/created rewrote the model route to acp/fake',
      selection?.provider === 'acp' && selection?.model === 'fake',
      JSON.stringify(selection),
    )

    // ---- turn 1: thought + text + local title ----------------------------
    let from = agent.session.seq
    agent.followup(userMessage('/scenario text-and-thought'))
    await agent.whenIdle()
    await sleep(150)
    let events = sessionEvents(agent.session, from)
    const textOf = list => list
      .filter(event => event.type === 'assistant/message')
      .flatMap(event => (event.data?.message?.content ?? event.data?.content ?? []))
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join('')
    check('assistant text reached the session log', textOf(events).includes('Hello from fake ACP.'), textOf(events))
    check('reasoning block recorded', JSON.stringify(events).includes('"reasoning"'), JSON.stringify(events.map(e => e.type)))
    const title = events.find(event => event.type === 'session/title')
    check('local session title written', title !== undefined && String(title.data?.title ?? '').includes('text-and-thought'), JSON.stringify(title?.data))
    const header = events.find(event => event.type === 'request/header')
    const toolNames = (header?.data?.header?.tools ?? []).map(tool => tool.name)
    check('request header declares only acp_tool', toolNames.length === 1 && toolNames[0] === 'acp_tool', JSON.stringify(toolNames))

    // ---- turn 2: mirrored tool ------------------------------------------
    from = agent.session.seq
    agent.followup(userMessage('/scenario tool-single'))
    await agent.whenIdle()
    await sleep(150)
    events = sessionEvents(agent.session, from)
    const calls = events.filter(event => event.type === 'tool/call')
    const results = events.filter(event => event.type === 'tool/result')
    check('tool/call from the mirrored ACP tool', calls.length === 1 && calls[0].data?.name === 'acp_tool', JSON.stringify(calls.map(c => c.data?.name)))
    check('tool/result recorded without failure', results.length === 1 && !JSON.stringify(results[0].data).includes('"isError":true'), JSON.stringify(results.map(r => r.data).slice(0, 1)))
    check('continuation text after the tool', textOf(events).includes('done reading'), textOf(events))

    const hostContext = {
      ...userMessage('DSH repeat reminder must remain outside the ACP prompt'),
      source: { kind: 'repeat-tool-reminder', form: 'notice', summary: 'acp_tool × 3' },
    }
    let injectedAfterTool = 0
    const stopToolInjection = ctx.on('tools/post-execute', async (execution, _result, next) => {
      const decision = await next()
      if (execution.arguments?.title !== 'Read same input' || ++injectedAfterTool !== 3) return decision
      return { ...decision, additionalContexts: [...decision.additionalContexts ?? [], hostContext] }
    })
    const stopStepInjection = ctx.on('agent/pre-step', async ({ messages }, next) => {
      const decision = await next()
      return decision.kind === 'enter' && messages.some(message => message.content[0]?.text === '/scenario tool-repeat-boundary')
        ? { ...decision, messages: [...decision.messages, hostContext] } : decision
    })
    from = agent.session.seq
    agent.followup(userMessage('/scenario tool-repeat-boundary'))
    await agent.whenIdle()
    stopStepInjection()
    stopToolInjection()
    events = sessionEvents(agent.session, from)
    check('three repeated ACP tools continue on the original prompt despite DSH context hooks',
      injectedAfterTool === 3 && events.filter(event => event.type === 'tool/call').length === 3
        && textOf(events).includes('completed on original input'), textOf(events))
    check('DSH injected context is absent from the ACP turn log',
      !events.some(event => event.type === 'user/message' && event.data.source?.kind !== 'user'), JSON.stringify(events.map(e => e.type)))

    from = agent.session.seq
    agent.followup(userMessage('/scenario question'))
    await agent.whenIdle()
    events = sessionEvents(agent.session, from)
    const question = events.find(event => event.type === 'tool/call')
    check('structured question title, body and choice are logged', question !== undefined
      && question.data.arguments.includes('Question from Fake ACP')
      && question.data.arguments.includes('Which approach should I use?')
      && question.data.arguments.includes('review'), question?.data?.arguments)
    check('native user-question answer reaches the original ACP prompt after the inactivity interval',
      textOf(events).includes('answer=accept:review'), textOf(events))

    from = agent.session.seq
    agent.followup(userMessage('/scenario antigravity-question'))
    await agent.whenIdle()
    events = sessionEvents(agent.session, from)
    check('Antigravity Other fields use the two native questions and return their original wire values',
      textOf(events).includes('Antigravity answers received'), textOf(events))

    from = agent.session.seq
    agent.followup(userMessage('/scenario interrupt-wait'))
    await agent.whenIdle()
    events = sessionEvents(agent.session, from)
    const timedOut = events.find(event => event.type === 'turn/end')
    check('silent ACP prompt ends with an inactivity error',
      timedOut?.data?.reason?.kind === 'error' && timedOut.data.reason.error?.code === 'ACP_TIMEOUT', JSON.stringify(timedOut?.data))

    from = agent.session.seq
    agent.followup(userMessage('/scenario text-and-thought'))
    await agent.whenIdle()
    events = sessionEvents(agent.session, from)
    check('the same DSH session can send again after a prompt timeout', textOf(events).includes('Hello from fake ACP.'), textOf(events))

    from = agent.session.seq
    agent.followup(userMessage('/scenario late-title'))
    await agent.whenIdle()
    events = sessionEvents(agent.session, from)
    const late = events.find(event => event.type === 'tool/result')?.data?.meta?.acp
    check('late tool presentation survives a settled turn', late?.title === 'Check project settings', JSON.stringify(late))

    const commands = ctx.get('commands', false)
    const execute = async line => (await commands?.execute(agent, line, [], new AbortController().signal))?.result
    const selectModel = await execute('/acp-model large')
    const selectPermission = await execute('/acp-permissions review')
    check('ACP model selection was confirmed by the backend', selectModel?.text === 'Model · Large', JSON.stringify(selectModel))
    check('ACP permission mode was confirmed by the backend',
      selectPermission?.text === 'Permission mode · Review only', JSON.stringify(selectPermission))

    const assets = ctx.get('attachments')
    const data = 'iVBORw0KGgoAAAANSUhEUgAAAAwAAAAMCAIAAADZF8uwAAAAE0lEQVR4nGNQKdtNEDGMKhqMigAM5r/RBkU36gAAAABJRU5ErkJggg=='
    const file = await assets.saveFile({ name: 'note.txt', data: Buffer.from('ACP file body') })
    const attachmentPrompt = await assets.admitPromptContent([
      { type: 'text', text: '/scenario attachments' },
      { type: 'image', data, name: 'pixel.png', mediaType: 'image/png' },
      { type: 'file', attachment: file },
    ])
    const mediaFrom = agent.session.seq
    agent.followup({ ...userMessage(''), content: attachmentPrompt })
    await agent.whenIdle()
    const mediaOutput = textOf(sessionEvents(agent.session, mediaFrom))
    check('DSH admitted image and projected file become ordered ACP content blocks',
      mediaOutput.includes('text,image,resource=ACP file body'), mediaOutput)

    check('ACP pause command is accepted', (await execute('/acp-pause'))?.kind === 'success')
    const parked = userMessage('/scenario text-and-thought')
    agent.followup(parked)
    await agent.whenIdle()
    check('paused ACP keeps pending input in the native inbox', agent.inbox.nextTurn.some(item => item.id === parked.id))
    check('ACP resume command is accepted', (await execute('/acp-resume'))?.kind === 'success')
    await agent.whenIdle()
    check('resume dispatches the original queued message', agent.inbox.nextTurn.length === 0
      && sessionEvents(agent.session, from).some(event => event.type === 'user/message' && event.data.id === parked.id))

    from = agent.session.seq
    agent.followup(userMessage('/scenario interrupt-wait'))
    await sleep(100)
    check('ACP interrupt command accepts the replacement message',
      (await execute('/acp-interrupt /scenario text-and-thought'))?.kind === 'success')
    await agent.whenIdle()
    check('the replacement message runs in a later turn', textOf(sessionEvents(agent.session, from)).includes('Hello from fake ACP.'))

    from = agent.session.seq
    const long = userMessage('/scenario interrupt-wait')
    const queued = userMessage('/scenario text-and-thought queued')
    const promoted = userMessage('/scenario text-and-thought promoted')
    agent.followup(long)
    await sleep(100)
    agent.followup(queued)
    check('ordinary delivery stays in the DSH queue while ACP is running', agent.inbox.nextTurn[0]?.id === queued.id)
    agent.steer(promoted)
    await agent.whenIdle()
    const native = sessionEvents(agent.session, from)
    const sent = native.filter(event => event.type === 'user/message').map(event => event.data.id)
    check('native steer interrupted ACP and sent the replacement before the existing queue',
      JSON.stringify(sent) === JSON.stringify([long.id, promoted.id, queued.id])
        && native.some(event => event.type === 'turn/end' && event.data.reason?.kind === 'aborted'), JSON.stringify(sent))

    // ---- turn 3: permission allowed (allow_once) -------------------------
    if (decisionFile !== undefined) writeFileSync(decisionFile, 'allowed-once')
    from = agent.session.seq
    agent.followup(userMessage('/scenario perm-allow-reject'))
    await agent.whenIdle()
    await sleep(200)
    events = sessionEvents(agent.session, from)
    const asked = events.filter(event => event.type === 'approval/asked')
    const decided = events.filter(event => event.type === 'approval/decided')
    check('approval asked/decided pair', asked.length === 1 && decided.length === 1, `${String(asked.length)}/${String(decided.length)}`)
    check('allow_once granted', decided[0]?.data?.outcome === 'allowed-once', JSON.stringify(decided[0]?.data))
    check('CLI selected allow_1', textOf(events).includes('permission:allow_1'), textOf(events))

    // ---- turn 4: permission rejected (reject_once) -----------------------
    if (decisionFile !== undefined) writeFileSync(decisionFile, 'rejected')
    from = agent.session.seq
    agent.followup(userMessage('/scenario perm-allow-reject'))
    await agent.whenIdle()
    await sleep(200)
    events = sessionEvents(agent.session, from)
    const rejected = events.find(event => event.type === 'approval/decided')
    check('reject mapped to DSH rejected', rejected?.data?.outcome === 'rejected', JSON.stringify(rejected?.data))
    check('CLI selected reject_1', textOf(events).includes('permission:reject_1'), textOf(events))

    // ---- turn 5: permission before tool (open question #6) ---------------
    if (decisionFile !== undefined) writeFileSync(decisionFile, 'allowed-once')
    from = agent.session.seq
    agent.followup(userMessage('/scenario perm-before-tool'))
    await agent.whenIdle()
    await sleep(200)
    events = sessionEvents(agent.session, from)
    const permissionSeq = events.find(event => event.type === 'approval/asked')?.seq
    const toolSeq = events.find(event => event.type === 'tool/call')?.seq
    check('approval audit exists for a pre-tool permission', permissionSeq !== undefined, JSON.stringify(events.map(e => e.type)))
    check('approval precedes the tool call node', permissionSeq !== undefined && toolSeq !== undefined && permissionSeq < toolSeq, `${String(permissionSeq)}<${String(toolSeq)}`)
    check('pre-tool permission allowed', textOf(events).includes('permission:allow_1'), textOf(events))

    // ---- standard-event-only session log --------------------------------
    const allTypes = [...new Set(sessionEvents(agent.session).map(event => event.type))].sort()
    check('ACP sessions do not render a DSH system prompt',
      sessionEvents(agent.session).filter(event => event.type === 'system/message')
        .every(event => event.data.message.content.length === 0))
    report.meta.eventTypes = allTypes
    const nonStandard = allTypes.filter(type => type.startsWith('acp') || type.includes('acp/'))
    check('session log has no ACP-specific event types', nonStandard.length === 0, JSON.stringify(nonStandard))

    // ---- projection summary --------------------------------------------
    const projections = ctx.get('sessionProjections')
    const snapshot = projections.snapshot(agent.session, projections.summaryKeys())
    const acpValue = snapshot.values?.acp
    check('acp projection summary present', acpValue?.backend === 'fake', JSON.stringify(acpValue))
    check('acp projection carries label+icon', acpValue?.label === 'Fake ACP' && acpValue?.icon === 'codex', JSON.stringify(acpValue))

    // ---- second backend: distinct projection, distinct preset ----------
    const resolved2 = await presets.resolve('acp-fake2')
    const sessionId2 = `itest2-${Date.now()}`
    report.meta.sessionIds.push(sessionId2)
    const handle2 = await ctx.agents.create({
      sessionId: sessionId2,
      meta: { cwd: process.cwd(), agentPreset: resolved2.id },
      agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
      setup: async (agentCtx) => {
        await presets.mount(agentCtx, resolved2.id)
      },
    })
    const snapshot2 = projections.snapshot(handle2.agent.session, projections.summaryKeys())
    const acpValue2 = snapshot2.values?.acp
    check('second backend projects its own identity', acpValue2?.backend === 'fake2' && acpValue2?.icon === 'claude', JSON.stringify(acpValue2))
    handle2.agent.model.select({ provider: 'acp', model: 'fake' })
    const switched = projections.snapshot(handle2.agent.session, projections.summaryKeys()).values?.acp
    check('model-picker change updates the sidebar backend identity', switched?.backend === 'fake', JSON.stringify(switched))

    // ---- blank-session preset switch leaves the acp route --------------
    const sessionId3 = `itest3-${Date.now()}`
    report.meta.sessionIds.push(sessionId3)
    const blank = (await ctx.agents.create({
      sessionId: sessionId3,
      meta: { cwd: process.cwd(), agentPreset: 'acp-fake' },
      agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
      setup: async (agentCtx) => {
        await presets.mount(agentCtx, 'acp-fake')
      },
    })).agent
    await sleep(150)
    check('blank session routed to acp', blank.model.current()?.provider === 'acp', JSON.stringify(blank.model.current()))
    let selectError
    try {
      await presets.select(blank, 'standard')
    } catch (error) {
      selectError = String(error?.message ?? error)
    }
    await sleep(250)
    const afterSwitch = blank.model.current()
    report.meta.blankSwitch = {
      selectError,
      composed: presets.composedPreset(blank.ctx ?? blank.ctx),
      events: sessionEvents(blank.session).map(event => event.type),
      selection: afterSwitch,
    }
    check('leaving ACP restores the default model', afterSwitch?.provider === 'deepseek-official', JSON.stringify(report.meta.blankSwitch))
    const toolsService = ctx.get('tools')
    if (toolsService !== undefined) {
      const standardToolNames = toolsService.getAll(blank).map(tool => tool.name)
      check('non-ACP standard session does not see acp_tool', !standardToolNames.includes('acp_tool'), JSON.stringify(standardToolNames))
    }

    // ---- archive closes the CLI; the next prompt resumes ---------------
    // The outer runner samples the process table around these phase markers.
    progress('archive-start')
    await ctx.parallel('workspace/session-archived', { sessionId })
    progress('archive-dispatched')
    await sleep(700)
    progress('archive-done')
    if (decisionFile !== undefined) writeFileSync(decisionFile, 'allowed-once')
    progress('resume-start')
    from = agent.session.seq
    agent.followup(userMessage('/scenario text-and-thought'))
    await agent.whenIdle()
    await sleep(300)
    events = sessionEvents(agent.session, from)
    check('prompt after archive resumes a fresh CLI context', textOf(events).includes('Hello from fake ACP.'), textOf(events))

    // ---- dispose: plugin teardown must reap the CLI --------------------
    progress('resume-done')
    progress('dispose-start')
    try {
      const rootCtx = ctx[Symbol.for('cordis.root')] ?? ctx.root
      const disposing = rootCtx.fiber.dispose()
      await Promise.race([disposing, sleep(3_000)])
    } catch (error) {
      report.meta.disposeError = String(error)
    }
    await sleep(700)
    progress('dispose-done')
    await sleep(600)
  } catch (error) {
    fail('driver failure', error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error))
  } finally {
    if (reportPath !== undefined && reportPath !== '') {
      try {
        writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`)
      } catch (error) {
        process.stderr.write(`[itest-driver] could not write report: ${String(error)}\n`)
      }
    }
    process.stdout.write(`ITEST_REPORT ${JSON.stringify({ ok: report.ok, steps: report.steps.length, failures: report.failures })}\n`)
    process.exit(report.ok ? 0 : 1)
  }
}

void join
void readFileSync
