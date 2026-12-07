import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { resolveConfig } from '../../src/config'
import { AcpBridgeService } from '../../src/bridge'
import { AcpLlmAdapter } from '../../src/adapter'
import type { AdapterBridge } from '../../src/adapter'
import { AcpSessionBinding } from '../../src/bindings'
import { AcpBackgroundJobBridge } from '../../src/jobs'
import type { JobHandleFace, JobHooksFace, JobOutcomeFace, JobSpecFace, JobsRegistryFace } from '../../src/jobs'
import { backend, createFakeAgent, memoryStore, recordingLogger, silentLogger } from './fixtures'
import { createRecordingSpawner, FAKE_ACP_PATH, sleep } from '../helpers'

interface RecordedJob {
  readonly id: string
  readonly spec: JobSpecFace
  readonly chunks: Array<{ text: string; channel?: string; gapBefore?: true }>
  readonly progress: string[]
  readonly hooks: JobHooksFace
  outcome?: JobOutcomeFace
}

function createFakeJobsRegistry(options: { failStart?: Error } = {}) {
  let seq = 0
  const controllers: Array<{ name: string; active: boolean }> = []
  const jobs: RecordedJob[] = []
  const registry: JobsRegistryFace = {
    attachController(name: string) {
      const entry = { name, active: true }
      controllers.push(entry)
      return () => { entry.active = false }
    },
    start(spec: JobSpecFace) {
      if (options.failStart !== undefined) throw options.failStart
      if (!controllers.some(c => c.active)) {
        throw new Error('JOB_CONTROLLER_UNAVAILABLE')
      }
      const id = `${spec.kind}-${++seq}`
      const chunks: RecordedJob['chunks'] = []
      const progress: string[] = []
      const handle: JobHandleFace = {
        id,
        append(text, opts) {
          chunks.push({ text, ...(opts?.channel === undefined ? {} : { channel: opts.channel }), ...(opts?.gapBefore ? { gapBefore: true } : {}) })
        },
        updateProgress(line) {
          progress.push(line)
        },
      }
      const hooks = spec.run(handle)
      const record: RecordedJob = { id, spec, chunks, progress, hooks }
      void hooks.done.then((outcome) => { record.outcome = outcome })
      jobs.push(record)
      return id
    },
  }
  return { registry, controllers, jobs }
}

function createFakeHostContext(agents: Agent[]) {
  const logger = recordingLogger()
  const services: Record<string, unknown> = {
    agents: { list: () => agents, get: (id: unknown) => agents.find(agent => String(agent.session.id) === String(id)) },
    workingDirectory: { ensure: async () => '/work' },
    sessionProjections: { register: async () => ({ dispose: async () => {}, stateOf: () => null, readerFor: () => () => null }) },
    agentPresets: {
      register: async () => async () => {},
      presetForSession: (session: { header: { agentPreset?: string } }) => session.header.agentPreset ?? null,
    },
  }
  const ctx = {
    logger,
    get: (name: string) => services[name],
    effect: (body: () => unknown) => body(),
    on: () => () => {},
  }
  return { ctx: ctx as unknown as Context, logger }
}

describe('AcpBackgroundJobBridge', () => {
  it('mirrors background terminals into ctx.jobs, forwards streaming output, and maps cancel to terminal/cancel', async () => {
    const fakeJobs = createFakeJobsRegistry()
    fakeJobs.registry.attachController('acp-bridge')
    const activeCounts: number[] = []
    const cancelSpy = vi.fn(async () => {})
    const bridge = new AcpBackgroundJobBridge({
      sessionId: 'sess_1' as SessionId,
      backendLabel: 'Codex CLI',
      jobs: fakeJobs.registry,
      logger: silentLogger,
      cancelGraceMs: 200,
      onActiveCountChange: count => activeCounts.push(count),
    })

    bridge.syncEvent({
      type: 'started',
      key: 'terminal:t1',
      kind: 'terminal',
      id: 't1',
      label: 'npm run dev',
      cancellable: true,
      initialOutput: 'starting...\n',
    }, cancelSpy)

    expect(bridge.hasActiveJobs).toBe(true)
    expect(fakeJobs.jobs).toHaveLength(1)
    expect(fakeJobs.jobs[0]!.spec.kind).toBe('acp-terminal')
    expect(fakeJobs.jobs[0]!.spec.label).toBe('Codex CLI: npm run dev')
    expect(fakeJobs.jobs[0]!.chunks).toEqual([{ text: 'starting...\n', channel: 'stdout' }])

    bridge.syncEvent({ type: 'output', key: 'terminal:t1', text: 'listening\n', channel: 'stdout' })
    expect(fakeJobs.jobs[0]!.chunks).toHaveLength(2)

    // User clicks Stop in DSH header JobListAction.
    fakeJobs.jobs[0]!.hooks.cancel('stopped by user')
    await Promise.resolve()
    expect(cancelSpy).toHaveBeenCalledWith({ kind: 'terminal', id: 't1' })
    expect(fakeJobs.jobs[0]!.progress).toContain('stopping')

    // CLI confirms terminal exit.
    bridge.syncEvent({ type: 'settled', key: 'terminal:t1', status: 'killed', detail: 'signal: SIGTERM' })
    const outcome = await fakeJobs.jobs[0]!.hooks.done
    expect(outcome).toEqual({ status: 'killed', detail: 'signal: SIGTERM' })
    expect(bridge.hasActiveJobs).toBe(false)
    expect(activeCounts).toEqual([1, 0])
  })

  it('settles cancelled jobs after cancelGraceMs even when the external CLI ignores cancellation', async () => {
    const fakeJobs = createFakeJobsRegistry()
    fakeJobs.registry.attachController('acp-bridge')
    const bridge = new AcpBackgroundJobBridge({
      sessionId: 'sess_2' as SessionId,
      backendLabel: 'Codex CLI',
      jobs: fakeJobs.registry,
      logger: silentLogger,
      cancelGraceMs: 40,
    })

    bridge.syncEvent({
      type: 'started',
      key: 'tool_call:tc1',
      kind: 'tool_call',
      id: 'tc1',
      label: 'Long background build',
      cancellable: true,
    }, async () => { /* CLI never replies */ })

    fakeJobs.jobs[0]!.hooks.cancel('owner disposed')
    const outcome = await fakeJobs.jobs[0]!.hooks.done
    expect(outcome).toEqual({ status: 'killed', detail: 'owner disposed' })
    expect(bridge.hasActiveJobs).toBe(false)
  })

  it('degrades gracefully on JOB_LIMIT_REACHED while keeping active tracking intact', () => {
    const fakeJobs = createFakeJobsRegistry({ failStart: new Error('JOB_LIMIT_REACHED') })
    fakeJobs.registry.attachController('acp-bridge')
    const bridge = new AcpBackgroundJobBridge({
      sessionId: 'sess_3' as SessionId,
      backendLabel: 'Codex CLI',
      jobs: fakeJobs.registry,
      logger: silentLogger,
    })

    expect(() => bridge.syncEvent({
      type: 'started',
      key: 'terminal:t_overflow',
      kind: 'terminal',
      id: 't_overflow',
      label: 'sleep 999',
      cancellable: true,
    })).not.toThrow()
    expect(bridge.hasActiveJobs).toBe(true)

    bridge.settleAll('killed', 'session closed')
    expect(bridge.hasActiveJobs).toBe(false)
  })
})

describe('DSH jobs controller admission, idle-recycle pause, tool-jobs suppression, and native /schedule support', () => {
  it('attaches an agent-scoped jobs controller on bind and releases it on agent disposal', async () => {
    const fakeJobs = createFakeJobsRegistry()
    const fake = createFakeAgent({ sessionId: 'sess_jobs_1', agentPreset: 'acp-codex' })
    ;(fake.agent.ctx as unknown as { get: (name: string) => unknown }).get = (name: string) => (name === 'jobs' ? fakeJobs.registry : undefined)
    const agents: Agent[] = [fake.agent]
    const host = createFakeHostContext(agents)

    const bridge = new AcpBridgeService(
      host.ctx,
      resolveConfig({ backends: { codex: { command: 'codex-acp' } } }),
    )
    bridge.onAgentCreated({ agent: fake.agent })
    await sleep(20)

    expect(fakeJobs.controllers).toEqual([{ name: 'acp-bridge', active: true }])

    bridge.onAgentDisposed({ agent: fake.agent })
    await sleep(20)
    expect(fakeJobs.controllers).toEqual([{ name: 'acp-bridge', active: false }])
    await bridge.dispose()
  })

  it('pauses idle process recycle while an ACP v2 background job is running and resumes once stopped', async () => {
    const fakeJobs = createFakeJobsRegistry()
    fakeJobs.registry.attachController('acp-bridge')
    const fake = createFakeAgent({ sessionId: 'sess_bg_idle', agentPreset: 'acp-codex', cwd: process.cwd() })
    const spawner = createRecordingSpawner()
    const binding = new AcpSessionBinding({
      sessionId: fake.sessionId as unknown as SessionId,
      agent: fake.agent,
      backend: backend({
        command: process.execPath,
        args: [FAKE_ACP_PATH],
        env: { FAKE_ACP_PROTOCOL: '2' },
        idleTimeoutMs: 120,
      }),
      cwd: process.cwd(),
      spawner,
      storage: memoryStore(),
      approval: undefined,
      jobs: fakeJobs.registry,
      experimentalAcpV2: true,
      logger: silentLogger,
      liveClientCount: () => 0,
      maxConcurrentSessions: 4,
      onClientStateChange: () => {},
    })

    try {
      const ac = new AbortController()
      await binding.ensurePrompt('/scenario v2-bg-terminal', ac.signal, 1)
      for await (const _chunk of binding.consume(ac.signal)) { /* drain turn */ }
      await sleep(50)

      // Background terminal is mirrored in ctx.jobs and keeps the CLI alive past idleTimeoutMs.
      expect(fakeJobs.jobs).toHaveLength(1)
      expect(binding.sessionSnapshot().protocolVersion).toBe(2)
      expect(binding.sessionSnapshot().activeBackgroundJobs).toBe(1)

      await sleep(180)
      expect(binding.hasLiveClient).toBe(true)

      // Stopping the job via DSH JobHooks triggers terminal/cancel, settles the job, and re-enables idle recycle.
      fakeJobs.jobs[0]!.hooks.cancel('user stop')
      const outcome = await fakeJobs.jobs[0]!.hooks.done
      expect(outcome.status).toBe('killed')
      expect(binding.sessionSnapshot().activeBackgroundJobs).toBeUndefined()

      await sleep(200)
      expect(binding.hasLiveClient).toBe(false)
    } finally {
      await binding.dispose()
    }
  })

  it('drops dsh-tool-jobs completion notices while admitting both user and native dsh-schedule prompts', async () => {
    const fake = createFakeAgent({ sessionId: 'sess_sched_1', agentPreset: 'acp-codex' })
    const nextStep: UserMessage[] = []
    const nextTurn: UserMessage[] = []
    ;(fake.agent as unknown as { inbox: unknown }).inbox = {
      nextStep,
      nextTurn,
      remove: (id: string) => {
        const idx = nextStep.findIndex(m => m.id === id)
        if (idx >= 0) { nextStep.splice(idx, 1); return true }
        return false
      },
      splice: () => [],
    }
    fake.agent.model.select({ provider: 'acp', model: 'codex' })
    const host = createFakeHostContext([fake.agent])

    const bridge = new AcpBridgeService(
      host.ctx,
      resolveConfig({ backends: { codex: { command: 'codex-acp' } } }),
    )

    // 1. onInboxInserted strips `tool-jobs` messages immediately from ACP inboxes.
    const toolJobsMsg = {
      id: 'msg_tj_1',
      role: 'user',
      content: [{ type: 'text', text: '[job completed]' }],
      source: { kind: 'tool-jobs' },
    } as unknown as UserMessage
    nextStep.push(toolJobsMsg)
    bridge.onInboxInserted(fake.agent, toolJobsMsg)
    expect(nextStep).toHaveLength(0)

    // 2. beforeStep rejects a turn woken solely by `tool-jobs` without re-queuing.
    const ac = new AbortController()
    const nextMock = vi.fn(async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [toolJobsMsg] }))
    const tjDecision = await bridge.beforeStep(
      fake.agent,
      { turn: 1, step: 1, signal: ac.signal, modelSelection: { provider: 'acp' } },
      [toolJobsMsg],
      nextMock,
    )
    expect(tjDecision).toEqual({ kind: 'reject' })
    expect(nextTurn).toHaveLength(0)

    // 3. beforeStep admits `source.kind === 'schedule'` (DSH native `/schedule`).
    const scheduleMsg = {
      id: 'msg_sched_1',
      role: 'user',
      content: [{ type: 'text', text: 'Run nightly summary' }],
      source: { kind: 'schedule' },
    } as unknown as UserMessage
    const schedNext = vi.fn(async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [scheduleMsg] }))
    const schedDecision = await bridge.beforeStep(
      fake.agent,
      { turn: 2, step: 1, signal: ac.signal, modelSelection: { provider: 'acp' } },
      [scheduleMsg],
      schedNext,
    )
    expect(schedDecision).toEqual({ kind: 'enter', messages: [scheduleMsg] })
    expect(bridge.stepInput(fake.agent.session.id, ac.signal)?.messages).toEqual([scheduleMsg])

    // 4. AcpLlmAdapter fallback pendingUserInputs also accepts `source.kind === 'schedule'`.
    const ensurePrompt = vi.fn(async () => {})
    const bindingStub = {
      backend: backend(),
      continuesPrompt: () => false,
      ensurePrompt,
      consume: async function* () { yield { type: 'finish', reason: { kind: 'stop' } } },
    }
    const adapterBridge: AdapterBridge = {
      providerName: 'ACP',
      listBackends: () => [],
      backendForModel: () => resolveConfig({ backends: { codex: { command: 'codex-acp' } } }).backends[0],
      bindingFor: () => bindingStub as never,
      ensureAttached: async () => bindingStub as never,
      agentForSession: () => fake.agent,
      stepInput: () => undefined,
      attachmentStore: () => undefined,
      supportsImages: () => undefined,
    }
    const adapter = new AcpLlmAdapter(adapterBridge)
    for await (const _chunk of adapter.stream({
      provider: 'acp',
      model: 'codex',
      sessionId: fake.agent.session.id,
      messages: [scheduleMsg as never],
      signal: ac.signal,
    } as never)) { /* drain */ }
    expect(ensurePrompt).toHaveBeenCalledWith('Run nightly summary', ac.signal, undefined)

    await bridge.dispose()
  })
})
