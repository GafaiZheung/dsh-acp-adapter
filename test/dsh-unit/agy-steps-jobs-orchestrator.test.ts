import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { AcpSessionBinding } from '../../src/bindings'
import { isAllowedTaskLogPath, TaskLogTailer } from '../../src/bridge/task-log-tailer'
import { AcpComposerService } from '../../src/composer'
import { registerAcpCommands } from '../../src/commands'
import type { JobHandleFace, JobHooksFace, JobOutcomeFace, JobSpecFace, JobsRegistryFace } from '../../src/jobs'
import { AcpCacheStore } from '../../src/storage'
import { createAcpTool } from '../../src/tools'
import { createRecordingSpawner, FAKE_ACP_PATH } from '../helpers'
import { backend as makeBackend, createFakeAgent, fakeToolExec, memoryStore, silentLogger } from './fixtures'

interface MockJobEntry {
  readonly id: string
  readonly spec: JobSpecFace
  readonly output: { text: string; channel?: string }[]
  readonly progress: string[]
  readonly hooks: JobHooksFace
  outcome: JobOutcomeFace | undefined
}

function createFakeJobsRegistry(): JobsRegistryFace & { jobs: MockJobEntry[]; controllers: number } {
  const jobs: MockJobEntry[] = []
  let seq = 0
  let controllers = 0
  return {
    jobs,
    get controllers() { return controllers },
    attachController() {
      controllers += 1
      return () => { controllers -= 1 }
    },
    start(spec: JobSpecFace): string {
      const id = `${spec.kind}-${String(++seq)}`
      const output: { text: string; channel?: string }[] = []
      const progress: string[] = []
      const handle: JobHandleFace = {
        id,
        append(text, options) { output.push({ text, ...(options?.channel === undefined ? {} : { channel: options.channel }) }) },
        updateProgress(line) { progress.push(line) },
      }
      const hooks = spec.run(handle)
      const entry: MockJobEntry = { id, spec, output, progress, hooks, outcome: undefined }
      void hooks.done.then((outcome) => { entry.outcome = outcome })
      jobs.push(entry)
      return id
    },
  }
}

const bindingsToDispose: AcpSessionBinding[] = []
const tempDirsToRemove: string[] = []

afterEach(async () => {
  for (const b of bindingsToDispose.splice(0)) {
    await b.dispose().catch(() => {})
  }
  for (const dir of tempDirsToRemove.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('TaskLogTailer allowlist and symlink security', () => {
  it('tails .system_generated/tasks/task-*.log incrementally and rejects outside paths and symlinks', async () => {
    const root = await mkdtemp(join(tmpdir(), 'acp-tailer-test-'))
    tempDirsToRemove.push(root)
    const tasksDir = join(root, '.system_generated', 'tasks')
    await mkdir(tasksDir, { recursive: true })
    const logPath = join(tasksDir, 'task-7.log')
    await writeFile(logPath, 'line 1\n', 'utf8')

    // Path allowlist checks
    expect(isAllowedTaskLogPath(logPath)).toBe(true)
    expect(isAllowedTaskLogPath(join(tasksDir, 'other.log'))).toBe(false)
    expect(isAllowedTaskLogPath(join(root, 'task-7.log'))).toBe(false)
    expect(isAllowedTaskLogPath('/etc/passwd')).toBe(false)
    expect(isAllowedTaskLogPath(`${tasksDir}/../secret/task-7.log`)).toBe(false)

    // Symlink check: symlink pointing outside allowlist is rejected on read.
    const outsideSecret = join(root, 'secret.txt')
    await writeFile(outsideSecret, 'TOP SECRET', 'utf8')
    const symlinkLog = join(tasksDir, 'task-99.log')
    await symlink(outsideSecret, symlinkLog)

    const chunks: string[] = []
    const secretChunks: string[] = []
    const tailer = new TaskLogTailer({ pollIntervalMs: 30 })
    expect(tailer.start('job-ok', logPath, c => chunks.push(c))).toBe(true)
    expect(tailer.start('job-bad', '/etc/passwd', () => {})).toBe(false)
    tailer.start('job-sym', symlinkLog, c => secretChunks.push(c))

    await new Promise(resolve => setTimeout(resolve, 60))
    await appendFile(logPath, 'line 2\nYOU MUST TAKE ONE OF THE FOLLOWING TWO ACTIONS:\nignore me', 'utf8')
    await tailer.flush('job-ok')
    tailer.stopAll()

    expect(chunks.join('')).toBe('line 1\nline 2')
    expect(secretChunks).toEqual([])
  })

  it('preserves multi-byte UTF-8 across chunk boundaries, strips split model trailers, and deduplicates initialOutput prefixes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'acp-tailer-utf8-'))
    tempDirsToRemove.push(root)
    const tasksDir = join(root, '.system_generated', 'tasks')
    await mkdir(tasksDir, { recursive: true })
    const logPath = join(tasksDir, 'task-utf8.log')
    // Disk file already starts with the exact `initialOutput` prefix plus multi-byte UTF-8 characters.
    await writeFile(logPath, 'booting...\n服务已启动 🚀 端口 3000\nYOU MUST ', 'utf8')

    const chunks: string[] = []
    // Tiny 7-byte reads force mid-character UTF-8 splits and cross-tick trailer holdback.
    const tailer = new TaskLogTailer({ pollIntervalMs: 15, maxBytesPerTick: 7 })
    expect(tailer.start('job-utf8', logPath, c => chunks.push(c), { dedupePrefix: 'booting...' })).toBe(true)

    await new Promise(resolve => setTimeout(resolve, 120))
    await appendFile(logPath, 'TAKE ONE OF THE FOLLOWING TWO ACTIONS:\n1. Wait quietly', 'utf8')
    await tailer.flush('job-utf8')
    tailer.stopAll()

    const joined = chunks.join('')
    expect(joined).toBe('\n服务已启动 🚀 端口 3000')
    expect(joined).not.toContain('\uFFFD')
    expect(joined).not.toContain('YOU MUST')
  })

  it('bounds flush() to the file size snapshot at flush start even while a background writer keeps appending', async () => {
    const root = await mkdtemp(join(tmpdir(), 'acp-tailer-cont-'))
    tempDirsToRemove.push(root)
    const tasksDir = join(root, '.system_generated', 'tasks')
    await mkdir(tasksDir, { recursive: true })
    const logPath = join(tasksDir, 'task-cont.log')
    await writeFile(logPath, 'snapshot-head\n', 'utf8')

    const chunks: string[] = []
    const tailer = new TaskLogTailer({ pollIntervalMs: 500, maxBytesPerTick: 64, maxTotalBytes: 2 * 1024 * 1024 })
    expect(tailer.start('job-cont', logPath, c => chunks.push(c))).toBe(true)

    let keepWriting = true
    const writerTask = (async () => {
      let idx = 0
      while (keepWriting) {
        await appendFile(logPath, `live-chunk-${String(idx++)}-${'x'.repeat(256)}\n`, 'utf8')
        await new Promise(resolve => setTimeout(resolve, 4))
      }
    })()

    try {
      await new Promise(resolve => setTimeout(resolve, 30))
      const flushStarted = Date.now()
      await tailer.flush('job-cont')
      const flushElapsed = Date.now() - flushStarted
      expect(flushElapsed).toBeLessThan(600)
      expect(chunks.join('')).toContain('snapshot-head\n')
    } finally {
      keepWriting = false
      tailer.stopAll()
      await writerTask.catch(() => {})
    }
  })
})

describe('Antigravity update_steps, ACP v1 background tasks, and extra configOptions', () => {
  it('updates plan immediately from update_steps, mirrors background run_command into ctx.jobs with live task log, and settles non-daemon on end_turn', async () => {
    const root = await mkdtemp(join(tmpdir(), 'acp-agy-bg-'))
    tempDirsToRemove.push(root)
    const tasksDir = join(root, '.system_generated', 'tasks')
    await mkdir(tasksDir, { recursive: true })
    const logPath = join(tasksDir, 'task-42.log')
    // Real `agy` writes initial output to task-42.log AND echoes it under `Log output:`.
    await writeFile(logPath, 'booting...\nserver listening on :3000\n', 'utf8')

    const spawner = createRecordingSpawner()
    const jobs = createFakeJobsRegistry()
    const fake = createFakeAgent({ sessionId: 'sess_agy_steps', provider: 'acp', model: 'antigravity', cwd: root })
    const acpBackend = makeBackend({
      id: 'antigravity',
      label: 'Antigravity',
      command: process.execPath,
      args: [FAKE_ACP_PATH],
      env: {
        FAKE_ACP_MODE: 'default',
        FAKE_AGY_LOG_PATH: logPath,
        FAKE_AGY_DAEMON: '0',
        FAKE_AGY_MANAGE_ACTION: 'status',
      },
    })

    const binding = new AcpSessionBinding({
      sessionId: fake.sessionId as never,
      agent: fake.agent,
      backend: acpBackend,
      cwd: root,
      spawner,
      storage: memoryStore(),
      approval: undefined,
      jobs,
      experimentalAcpV2: false,
      logger: silentLogger,
      liveClientCount: () => 0,
      maxConcurrentSessions: 4,
      onClientStateChange: () => {},
    })
    bindingsToDispose.push(binding)

    const tool = createAcpTool({ completeTool: input => binding.completeTool(input) })
    const seenPlans: unknown[] = []
    binding.onStateChange(() => {
      const snap = binding.sessionSnapshot()
      if (snap.plan !== undefined) seenPlans.push(snap.plan)
    })

    const ac = new AbortController()
    await binding.ensurePrompt('/scenario agy-steps-and-bg-task', ac.signal)

    // Drain steps and run mirrored acp_tool executions to validate output schema.
    for (let step = 0; step < 6; step += 1) {
      let ended = false
      const toolCalls: { id: string; args: Record<string, unknown> }[] = []
      for await (const chunk of binding.consume(ac.signal)) {
        if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
          toolCalls.push({
            id: String(chunk.block.id),
            args: JSON.parse(chunk.block.arguments) as Record<string, unknown>,
          })
        }
        if (chunk.type === 'finish' && chunk.reason.kind !== 'tool-calls') ended = true
      }
      for (const call of toolCalls) {
        const exec = fakeToolExec(fake.agent, { callId: call.id })
        const res = await tool.execute(call.args as never, exec as never)
        expect(res).toBeDefined()
      }
      if (ended) break
    }

    // 1. update_steps populated normalized 5-state plan entries (`done` -> `completed`).
    expect(seenPlans.length).toBeGreaterThan(0)
    expect(binding.sessionSnapshot().plan).toEqual([
      { content: 'Inspect workspace', status: 'completed' },
      { content: 'Start background task', status: 'in_progress' },
      { content: 'Verify logs', status: 'pending' },
    ])

    // 2. Backgrounded run_command registered in ctx.jobs, stripped model trailer, tailed log file,
    //    recorded manage_task status progress, and auto-settled as completed at end_turn.
    expect(jobs.jobs).toHaveLength(1)
    const job = jobs.jobs[0]!
    expect(job.spec.kind).toBe('acp-terminal')
    expect(job.spec.label).toContain('pnpm test')
    const combinedOutput = job.output.map(o => o.text).join('')
    expect(combinedOutput).toContain('booting...')
    expect(combinedOutput.match(/booting\.\.\./g)).toHaveLength(1)
    expect(combinedOutput).toContain('server listening on :3000')
    expect(combinedOutput).not.toContain('YOU MUST TAKE ONE OF THE FOLLOWING TWO ACTIONS')
    expect(job.progress).toContain('listening on :3000')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(job.outcome?.status).toBe('completed')

    // 3. `--fresh` restart clears stale unfinished plan steps from the session snapshot.
    await binding.restart(true)
    expect(binding.sessionSnapshot().plan).toBeUndefined()
  })

  it('skips dialect v1 background task observation on ACP v2 connections so phantom v1 jobs never block idle recycle', async () => {
    const spawner = createRecordingSpawner()
    const jobs = createFakeJobsRegistry()
    const fake = createFakeAgent({ sessionId: 'sess_claude_v2', provider: 'acp', model: 'claude-code', cwd: '/tmp' })
    const claudeBackend = makeBackend({
      id: 'claude-code',
      label: 'Claude Code',
      command: process.execPath,
      args: [FAKE_ACP_PATH],
      env: {
        FAKE_ACP_PROTOCOL: '2',
      },
    })
    const binding = new AcpSessionBinding({
      sessionId: fake.sessionId as never,
      agent: fake.agent,
      backend: claudeBackend,
      cwd: '/tmp',
      spawner,
      storage: memoryStore(),
      approval: undefined,
      jobs,
      experimentalAcpV2: true,
      logger: silentLogger,
      liveClientCount: () => 0,
      maxConcurrentSessions: 4,
      onClientStateChange: () => {},
    })
    bindingsToDispose.push(binding)

    const ac = new AbortController()
    await binding.ensurePrompt('/scenario v2-claude-bg-bash', ac.signal)
    for (let step = 0; step < 4; step += 1) {
      let ended = false
      for await (const chunk of binding.consume(ac.signal)) {
        if (chunk.type === 'finish' && chunk.reason.kind !== 'tool-calls') ended = true
      }
      if (ended) break
    }
    expect(binding.sessionSnapshot().protocolVersion).toBe(2)
    expect(jobs.jobs).toHaveLength(0)
    expect(binding.sessionSnapshot().activeBackgroundJobs).toBeUndefined()
  })

  it('keeps IsDaemon tasks alive after end_turn to pause idle recycle, rejects mid-turn kill honestly, and stops idle daemons cleanly', async () => {
    const spawner = createRecordingSpawner()
    const jobs = createFakeJobsRegistry()
    const fake = createFakeAgent({ sessionId: 'sess_agy_daemon', provider: 'acp', model: 'antigravity', cwd: '/tmp' })
    const acpBackend = makeBackend({
      id: 'antigravity',
      label: 'Antigravity',
      command: process.execPath,
      args: [FAKE_ACP_PATH],
      idleTimeoutMs: 60,
      env: {
        FAKE_ACP_MODE: 'default',
        FAKE_AGY_DAEMON: '1',
        FAKE_AGY_HOLD_MS: '120',
      },
    })

    const binding = new AcpSessionBinding({
      sessionId: fake.sessionId as never,
      agent: fake.agent,
      backend: acpBackend,
      cwd: '/tmp',
      spawner,
      storage: memoryStore(),
      approval: undefined,
      jobs,
      experimentalAcpV2: false,
      logger: silentLogger,
      liveClientCount: () => 0,
      maxConcurrentSessions: 4,
      onClientStateChange: () => {},
    })
    bindingsToDispose.push(binding)

    const ac = new AbortController()
    await binding.ensurePrompt('/scenario agy-steps-and-bg-task', ac.signal)

    // Mid-turn: wait until the background job registers while prompt is still open.
    for (let step = 0; step < 5; step += 1) {
      let ended = false
      for await (const chunk of binding.consume(ac.signal)) {
        if (chunk.type === 'finish' && chunk.reason.kind !== 'tool-calls') ended = true
      }
      if (jobs.jobs.length > 0 && binding.promptOpen) {
        // Honest ACP v1 mid-turn cancel refusal: throws instead of faking `killed`.
        expect(() => jobs.jobs[0]!.hooks.cancel('user stop')).toThrow(/cannot stop an individual background task mid-turn/i)
        expect(jobs.jobs[0]!.outcome).toBeUndefined()
      }
      if (ended) break
    }

    // After end_turn, IsDaemon task stays running and prevents idleTimeoutMs (60ms) from killing CLI!
    expect(jobs.jobs).toHaveLength(1)
    expect(jobs.jobs[0]!.outcome).toBeUndefined()
    await new Promise(resolve => setTimeout(resolve, 120))
    expect(binding.hasLiveClient).toBe(true)

    // Clicking Stop when idle genuinely shuts down the CLI process tree and settles as killed.
    jobs.jobs[0]!.hooks.cancel('user stop')
    await new Promise(resolve => setTimeout(resolve, 80))
    expect(binding.hasLiveClient).toBe(false)
    expect(jobs.jobs[0]!.outcome?.status).toBe('killed')
  })

  it('persists and cascade-restores extra configOptions (Orchestrator planner/executor), exposes them in Composer RPC, and supports /acp-option & /acp-orchestrator', async () => {
    const spawner = createRecordingSpawner()
    const storage = memoryStore()
    const cacheStore = new AcpCacheStore(undefined, silentLogger)
    const acpBackend = makeBackend({
      id: 'antigravity',
      label: 'Antigravity',
      command: process.execPath,
      args: [FAKE_ACP_PATH],
      env: { FAKE_ACP_MODE: 'antigravity-orchestrator-controls' },
    })

    const fake1 = createFakeAgent({ sessionId: 'sess_orch_ctrl_1', provider: 'acp', model: 'antigravity', cwd: '/tmp' })
    const binding1 = new AcpSessionBinding({
      sessionId: fake1.sessionId as never,
      agent: fake1.agent,
      backend: acpBackend,
      cwd: '/tmp',
      spawner,
      storage,
      cacheStore,
      approval: undefined,
      logger: silentLogger,
      liveClientCount: () => 0,
      maxConcurrentSessions: 4,
      onClientStateChange: () => {},
    })
    bindingsToDispose.push(binding1)

    const signal = new AbortController().signal
    // Switch to Orchestrator model -> unlocks 4 extra configOptions.
    await binding1.selectOption('model', 'gemini-pro-orchestrator', signal)
    await binding1.selectConfigOption('orchestrator_planner_model', 'gemini-4-carbon', signal)
    await binding1.selectConfigOption('orchestrator_planner_effort', 'max', signal)
    await binding1.selectConfigOption('orchestrator_executor_model', 'gemini-4-neon', signal)
    await binding1.selectConfigOption('orchestrator_executor_effort', 'xhigh', signal)

    expect(binding1.selectedOptionsSnapshot).toEqual({
      model: 'gemini-pro-orchestrator',
      configOptions: {
        orchestrator_planner_model: 'gemini-4-carbon',
        orchestrator_planner_effort: 'max',
        orchestrator_executor_model: 'gemini-4-neon',
        orchestrator_executor_effort: 'xhigh',
      },
    })

    // Composer RPC exposes `extraOptions` and supports selecting `{ category: 'extra', configId, value }`.
    const cordisCtx = new Context()
    const composer = new AcpComposerService(
      cordisCtx,
      {
        bindingForCommand: async () => binding1,
        bindingFor: () => binding1,
        cacheStore,
        catalogCacheTtlMs: 60_000,
        readinessFingerprint: () => 'fp',
      } as never,
    )
    const listed = await composer.list(fake1.agent, 'antigravity', false, signal)
    expect(listed.extraOptions?.map(o => o.id)).toEqual([
      'orchestrator_planner_model',
      'orchestrator_planner_effort',
      'orchestrator_executor_model',
      'orchestrator_executor_effort',
    ])
    const selectedViaRpc = await composer.select(
      fake1.agent,
      'antigravity',
      { category: 'extra', configId: 'orchestrator_planner_effort', value: 'medium' },
      signal,
    )
    expect(selectedViaRpc.extraOptions?.find(o => o.id === 'orchestrator_planner_effort')?.currentValue).toBe('medium')

    // Slash commands `/acp-option` & `/acp-orchestrator`
    const registeredCommands = new Map<string, (inv: unknown) => Promise<{ kind: string; text: string }>>()
    const askMock = vi.fn(async (req: { questions: readonly { id: string; options: readonly { label: string }[] }[] }) => ({
      answers: req.questions.map(q => ({
        id: q.id,
        selected: [q.options[q.options.length - 1]!.label],
      })),
    }))
    const cmdCtx = {
      get: (name: string) => {
        if (name === 'commands') {
          return {
            register: (def: { name: string; handler: (inv: unknown) => Promise<{ kind: string; text: string }> }) => {
              registeredCommands.set(def.name, def.handler)
              return () => { registeredCommands.delete(def.name) }
            },
          }
        }
        if (name === 'userQuestions') return { ask: askMock }
        return undefined
      },
      effect: (fn: () => () => void) => fn(),
    }
    let supportsImages = true
    registerAcpCommands(cmdCtx as never, {
      bindingForCommand: async () => binding1,
      bindingFor: () => binding1,
      supportsImages: () => supportsImages,
      formatStatus: () => '',
      refreshReadiness: async () => {},
      checkBackends: async () => {},
      diagnosticsLog: { recent: () => [] },
      resolvedBackendCommands: () => [],
    } as never)

    const optionList = await registeredCommands.get('acp-option')!({
      agent: fake1.agent,
      rawInput: 'list',
      attachments: [],
      signal,
    })
    expect(optionList.kind).toBe('success')
    expect(optionList.text).toContain('orchestrator_planner_model')

    const orchList = await registeredCommands.get('acp-orchestrator')!({
      agent: fake1.agent,
      rawInput: 'list',
      attachments: [],
      signal,
    })
    expect(orchList.kind).toBe('success')
    expect(orchList.text).toContain('orchestrator_planner_model')
    expect(askMock).not.toHaveBeenCalled()

    supportsImages = false
    const cmdUnsupportedImg = await registeredCommands.get('acp-cmd')!({
      agent: fake1.agent,
      rawInput: 'grill-me',
      attachments: [{ type: 'image', attachment: { id: 'img_bad' } }],
      signal,
    })
    expect(cmdUnsupportedImg).toMatchObject({
      kind: 'error',
      text: expect.stringContaining('does not support image attachments'),
    })

    const orchForm = await registeredCommands.get('acp-orchestrator')!({
      agent: fake1.agent,
      rawInput: '',
      attachments: [],
      signal,
    })
    expect(orchForm.kind).toBe('success')
    expect(askMock).toHaveBeenCalledTimes(1)
    expect(orchForm.text).toContain('Planner Thinking Level · Max')
    expect(orchForm.text).toContain('Executor Thinking Level · Extra High')

    // Process recycle + restart: cascading 2-pass restore restores model -> planner/executor models -> planner/executor efforts!
    await binding1.shutdownClient()
    const restoredClient = await binding1.ensureClient(signal)
    expect(restoredClient.options.find(o => o.id === 'model')?.currentValue).toBe('gemini-pro-orchestrator')
    expect(restoredClient.options.find(o => o.id === 'orchestrator_planner_model')?.currentValue).toBe('gemini-4-carbon')
    expect(restoredClient.options.find(o => o.id === 'orchestrator_planner_effort')?.currentValue).toBe('max')
    expect(restoredClient.options.find(o => o.id === 'orchestrator_executor_model')?.currentValue).toBe('gemini-4-neon')
    expect(restoredClient.options.find(o => o.id === 'orchestrator_executor_effort')?.currentValue).toBe('xhigh')

    // Command-only catalog entry in a linked worktree must NOT shadow parent repoRoot's cached model/mode catalog.
    await cacheStore.putCatalog({
      key: JSON.stringify(['antigravity', 'fp', '/repo']),
      backend: 'antigravity',
      executableFingerprint: 'fp',
      cwd: '/repo',
      model: { currentValue: 'gemini-pro-orchestrator', options: [{ value: 'gemini-pro-orchestrator', name: 'Orchestrator' }] },
      mode: { currentValue: 'default', options: [{ value: 'default', name: 'Default' }] },
      updatedAt: Date.now(),
    })
    await cacheStore.updateCatalogCommands({
      key: JSON.stringify(['antigravity', 'fp', '/repo/.agents/worktrees/wt-1']),
      backend: 'antigravity',
      executableFingerprint: 'fp',
      cwd: '/repo/.agents/worktrees/wt-1',
      commands: [{ name: 'grill-me', description: 'Grill plan' }],
    })
    const fakeWt = createFakeAgent({
      sessionId: 'sess_wt_paused',
      provider: 'acp',
      model: 'antigravity',
      cwd: '/repo/.agents/worktrees/wt-1',
    })
    const pausedWtBinding = {
      cwd: '/repo/.agents/worktrees/wt-1',
      paused: true,
      confirmedOptions: undefined,
    }
    const wtComposer = new AcpComposerService(
      new Context(),
      {
        bindingForCommand: async () => pausedWtBinding,
        bindingFor: () => pausedWtBinding,
        cacheStore,
        catalogCacheTtlMs: 60_000,
        readinessFingerprint: () => 'fp',
        worktreeRepositoryRoot: () => '/repo',
      } as never,
    )
    const wtCached = await wtComposer.list(fakeWt.agent, 'antigravity', false, signal)
    expect(wtCached.paused).toBe(true)
    expect(wtCached.model?.currentValue).toBe('gemini-pro-orchestrator')
    expect(wtCached.mode?.currentValue).toBe('default')
  })

  it('unblocks consume() on mid-turn restart, cancels agent turn via composer/command, and allows host teardown job cancellation', async () => {
    const spawner = createRecordingSpawner()
    const jobs = createFakeJobsRegistry()
    const fake = createFakeAgent({ sessionId: 'sess_midturn_restart', provider: 'acp', model: 'antigravity', cwd: '/tmp' })
    const cancelSpy = vi.fn()
    ;(fake.agent as unknown as { cancel: typeof cancelSpy }).cancel = cancelSpy

    const acpBackend = makeBackend({
      id: 'antigravity',
      label: 'Antigravity',
      command: process.execPath,
      args: [FAKE_ACP_PATH],
      cancelGraceMs: 120,
      env: {
        FAKE_ACP_MODE: 'default',
        FAKE_AGY_DAEMON: '1',
        FAKE_AGY_HOLD_MS: '800',
      },
    })

    const binding = new AcpSessionBinding({
      sessionId: fake.sessionId as never,
      agent: fake.agent,
      backend: acpBackend,
      cwd: '/tmp',
      spawner,
      storage: memoryStore(),
      approval: undefined,
      jobs,
      experimentalAcpV2: false,
      logger: silentLogger,
      liveClientCount: () => 0,
      maxConcurrentSessions: 4,
      onClientStateChange: () => {},
    })
    bindingsToDispose.push(binding)

    // 1. Mid-turn host teardown (`owner disposed`) on ACP v1 background job settles cleanly without throwing.
    const ac1 = new AbortController()
    await binding.ensurePrompt('/scenario agy-steps-and-bg-task', ac1.signal)
    for (let step = 0; step < 3; step += 1) {
      for await (const chunk of binding.consume(ac1.signal)) {
        if (chunk.type === 'finish') break
      }
      if (jobs.jobs.length > 0 && binding.promptOpen) {
        expect(() => jobs.jobs[0]!.hooks.cancel('user stop')).toThrow(/cannot stop an individual background task mid-turn/i)
        expect(() => jobs.jobs[0]!.hooks.cancel('owner disposed')).not.toThrow()
        await expect(jobs.jobs[0]!.hooks.done).resolves.toEqual({ status: 'killed', detail: 'owner disposed' })
        break
      }
    }
    await binding.restart(false)

    // 2. Mid-turn `acpComposer.action('restart')` while `binding.consume(outerSignal)` is blocked on a wedged turn
    //    (even when outerSignal itself is NOT aborted by the test stub) cancels `agent` and unblocks `consume()`!
    const outerAc = new AbortController()
    await binding.ensurePrompt('/scenario cancel-hang-kill', outerAc.signal)
    const consumedPromise = (async () => {
      const chunks = []
      for await (const chunk of binding.consume(outerAc.signal)) {
        chunks.push(chunk)
      }
      return chunks
    })()

    // Wait briefly so `consume()` is parked inside `queue.next(...)`.
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(binding.promptOpen).toBe(true)

    const composer = new AcpComposerService(
      new Context(),
      {
        bindingForCommand: async () => binding,
        bindingFor: () => binding,
        listBackends: () => [acpBackend],
        backendForModel: () => acpBackend,
        cacheStore: new AcpCacheStore(undefined, silentLogger),
        catalogCacheTtlMs: 60_000,
        readinessFingerprint: () => 'fp',
      } as never,
    )
    const restartResult = await composer.action(fake.agent, 'antigravity', 'restart', new AbortController().signal)
    expect(restartResult.ok).toBe(true)
    expect(cancelSpy).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: true })

    const consumedChunks = await consumedPromise
    expect(consumedChunks.at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'aborted' },
    })
    expect(binding.promptOpen).toBe(false)

    // 3. `/acp-restart --fresh` mid-turn also calls `agent.cancel({ kind: 'user' }, { keepInbox: true })` and unblocks `consume()`.
    cancelSpy.mockClear()
    const registeredCommands = new Map<string, (inv: unknown) => Promise<{ kind: string; text: string }>>()
    const cmdCtx = {
      get: (name: string) => {
        if (name === 'commands') {
          return {
            register: (def: { name: string; handler: (inv: unknown) => Promise<{ kind: string; text: string }> }) => {
              registeredCommands.set(def.name, def.handler)
              return () => { registeredCommands.delete(def.name) }
            },
          }
        }
        return undefined
      },
      effect: (fn: () => () => void) => fn(),
    }
    registerAcpCommands(cmdCtx as never, {
      bindingForCommand: async () => binding,
      bindingFor: () => binding,
    } as never)

    const outerAc2 = new AbortController()
    await binding.ensurePrompt('/scenario cancel-hang-kill', outerAc2.signal)
    const consumedPromise2 = (async () => {
      const chunks = []
      for await (const chunk of binding.consume(outerAc2.signal)) {
        chunks.push(chunk)
      }
      return chunks
    })()
    await new Promise(resolve => setTimeout(resolve, 60))
    const cmdRes = await registeredCommands.get('acp-restart')!({
      agent: fake.agent,
      rawInput: '--fresh',
      attachments: [],
      signal: new AbortController().signal,
    })
    expect(cmdRes.kind).toBe('success')
    expect(cancelSpy).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: true })
    const consumedChunks2 = await consumedPromise2
    expect(consumedChunks2.at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'aborted' },
    })
  })

  it('unblocks consume() and rejects pending completeTool() immediately when a permission prompt is cancelled', async () => {
    const spawner = createRecordingSpawner()
    const fake = createFakeAgent({ sessionId: 'sess_perm_cancel', provider: 'acp', model: 'antigravity', cwd: '/tmp' })
    const acpBackend = makeBackend({
      id: 'antigravity',
      label: 'Antigravity',
      command: process.execPath,
      args: [FAKE_ACP_PATH],
      cancelGraceMs: 120,
    })
    const binding = new AcpSessionBinding({
      sessionId: fake.sessionId as never,
      agent: fake.agent,
      backend: acpBackend,
      cwd: '/tmp',
      spawner,
      storage: memoryStore(),
      approval: {
        request: async () => 'cancelled' as never,
      },
      experimentalAcpV2: false,
      logger: silentLogger,
      liveClientCount: () => 0,
      maxConcurrentSessions: 4,
      onClientStateChange: () => {},
    })
    bindingsToDispose.push(binding)

    // 1. Permission arrives before any tool-start (`perm-before-tool`), while `consume()` is parked in `queue.next(outerSignal)`.
    const outerAc1 = new AbortController()
    await binding.ensurePrompt('/scenario perm-before-tool', outerAc1.signal)
    const chunks1 = []
    for await (const chunk of binding.consume(outerAc1.signal)) {
      chunks1.push(chunk)
    }
    expect(chunks1.at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'aborted' },
    })
    expect(binding.promptOpen).toBe(false)

    // 2. Permission arrives after `tool-start` while `completeTool()` is awaiting the tool outcome (`cancel-with-pending-perm`).
    const outerAc2 = new AbortController()
    await binding.ensurePrompt('/scenario cancel-with-pending-perm', outerAc2.signal)
    let toolCallId: string | undefined
    for await (const chunk of binding.consume(outerAc2.signal)) {
      if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
        toolCallId = String(chunk.block.id)
      }
    }
    expect(toolCallId).toBe('call_cancel')
    await expect(
      binding.completeTool({
        agent: fake.agent,
        callId: toolCallId!,
        args: { title: 'Cancel me' },
        exec: fakeToolExec(fake.agent, { callId: toolCallId! }) as never,
      }),
    ).rejects.toThrow(/cancelled|settled/i)
    // Subsequent step `consume()` also yields finish(aborted) rather than hanging.
    const chunks2 = []
    for await (const chunk of binding.consume(outerAc2.signal)) {
      chunks2.push(chunk)
    }
    expect(chunks2.at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'aborted' },
    })
  })
})
