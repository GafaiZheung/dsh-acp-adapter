import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { AcpBridgeService } from '../../src/bridge'
import { apply as applyBridgePlugin } from '../../src/index'
import { resolveConfig } from '../../src/config'
import { AcpSessionBinding } from '../../src/bindings'
import type { ResolvedConfig } from '../../src/config'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { backend, createFakeAgent, memoryStore, recordingLogger, silentLogger } from './fixtures'
import { createRecordingSpawner, FAKE_ACP_PATH, waitForProcessExit } from '../helpers'

interface Services {
  agents?: unknown
  workingDirectory?: unknown
  sessionProjections?: unknown
  agentPresets?: unknown
  agentDefaultModel?: unknown
  approval?: unknown
  storageDomain?: unknown
  subprocess?: unknown
  sessionTitle?: unknown
  settings?: unknown
}

function fakeContext(services: Services) {
  const logger = recordingLogger()
  const effects: Array<() => unknown> = []
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const ctx = {
    logger,
    get: (name: string) => services[name as keyof Services],
    effect: (body: () => unknown) => {
      const disposer = body()
      if (typeof disposer === 'function') effects.push(disposer as () => unknown)
      return disposer
    },
    on: (event: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(event, handler)
      return () => {}
    },
  }
  return { ctx: ctx as unknown as Context, logger, effects, handlers }
}

function config(overrides: Partial<Parameters<typeof resolveConfig>[0]> = {}): ResolvedConfig {
  return resolveConfig({
    backends: {
      codex: { command: 'codex-acp', label: 'Codex CLI' },
      'claude-code': { command: 'claude-agent-acp', label: 'Claude Code', presetId: 'acp-claude-code' },
    },
    ...overrides,
  })
}

function build(options: { services?: Services; overrides?: Partial<Parameters<typeof resolveConfig>[0]> } = {}) {
  const agents: Agent[] = []
  const presetDisposers: Array<ReturnType<typeof vi.fn>> = []
  const projectionHandle = { dispose: vi.fn(async () => {}), stateOf: () => null, readerFor: () => () => null }
  const defaultSelection = vi.fn(() => ({ provider: 'deepseek', model: 'deepseek-chat' }))
  const services: Services = {
    agents: { list: () => agents, get: (id: unknown) => agents.find(agent => String(agent.session.id) === String(id)) },
    workingDirectory: { ensure: async () => '/work' },
    sessionProjections: { register: async () => projectionHandle },
    agentPresets: {
      register: async () => {
        const dispose = vi.fn(async () => {})
        presetDisposers.push(dispose)
        return dispose
      },
      presetForSession: (session: { header: { agentPreset?: string } }) => session.header.agentPreset ?? null,
    },
    agentDefaultModel: { currentSelection: defaultSelection },
    subprocess: {
      resolveExecutable: async (command: string) => `/usr/bin/${command}`,
      spawn: () => { throw new Error('not used in unit tests') },
    },
    ...options.services,
  }
  const { ctx, logger } = fakeContext(services)
  const bridge = new AcpBridgeService(ctx, config(options.overrides))
  return { bridge, agents, logger, projectionHandle, presetDisposers, defaultSelection }
}

describe('AcpBridgeService', () => {
  it('starts storage, projection, and presets; attaches live agents on hydrate', async () => {
    const { bridge, agents, projectionHandle, presetDisposers } = build()
    const fake = createFakeAgent({ sessionId: 'sess_acp', agentPreset: 'acp-codex' })
    agents.push(fake.agent)
    await bridge.start()
    expect(projectionHandle.dispose).not.toHaveBeenCalled()
    expect(presetDisposers).toHaveLength(2)
    bridge.hydrateLiveAgents()
    await vi.waitFor(() => expect(bridge.bindingFor('sess_acp' as never)).toBeDefined())
    expect(fake.selected).toEqual([{ provider: 'acp', model: 'codex' }])
    expect(fake.restricted[0]).toEqual({ allow: ['acp_tool'] })
    await bridge.dispose()
    expect(presetDisposers.every(dispose => dispose.mock.calls.length === 1)).toBe(true)
    expect(projectionHandle.dispose).toHaveBeenCalledTimes(1)
  })

  it('ignores ordinary and subagent sessions', async () => {
    const { bridge } = build()
    const ordinary = createFakeAgent({ sessionId: 'sess_plain', agentPreset: 'deepseek' })
    const subagent = createFakeAgent({ sessionId: 'sess_sub', agentPreset: 'acp-codex', origin: 'subagent' })
    await bridge.start()
    bridge.onAgentCreated({ agent: ordinary.agent })
    bridge.onAgentCreated({ agent: subagent.agent })
    await Promise.resolve()
    expect(bridge.bindingFor('sess_plain' as never)).toBeUndefined()
    expect(bridge.bindingFor('sess_sub' as never)).toBeUndefined()
    expect(ordinary.selected).toEqual([])
    expect(subagent.selected).toEqual([])
    await bridge.dispose()
  })

  it('routes on agent/created and detaches when the preset leaves ACP', async () => {
    const { bridge, defaultSelection, agents } = build()
    const fake = createFakeAgent({ sessionId: 'sess_switch', agentPreset: 'acp-codex', provider: 'deepseek', model: 'deepseek-chat' })
    agents.push(fake.agent)
    await bridge.start()
    bridge.onAgentCreated({ agent: fake.agent })
    await vi.waitFor(() => expect(bridge.bindingFor('sess_switch' as never)).toBeDefined())
    expect(fake.selected).toEqual([{ provider: 'acp', model: 'codex' }])

    bridge.onPresetSelected('sess_switch' as never, 'deepseek')
    await vi.waitFor(() => expect(bridge.bindingFor('sess_switch' as never)).toBeUndefined())
    expect(defaultSelection).toHaveBeenCalled()
    expect(fake.selected.at(-1)).toEqual({ provider: 'deepseek', model: 'deepseek-chat' })
    await bridge.dispose()
  })

  it('switches backends on preset selection', async () => {
    const { bridge, agents } = build()
    const fake = createFakeAgent({ sessionId: 'sess_b', agentPreset: 'acp-codex' })
    agents.push(fake.agent)
    await bridge.start()
    bridge.onAgentCreated({ agent: fake.agent })
    await vi.waitFor(() => expect(bridge.bindingFor('sess_b' as never)).toBeDefined())
    bridge.onPresetSelected('sess_b' as never, 'acp-claude-code')
    await vi.waitFor(() => expect(bridge.bindingFor('sess_b' as never)?.backend.id).toBe('claude-code'))
    expect(fake.selected.at(-1)).toEqual({ provider: 'acp', model: 'claude-code' })
    await bridge.dispose()
  })

  it('closes the CLI on archive but keeps the binding', async () => {
    const { bridge, agents } = build()
    const fake = createFakeAgent({ sessionId: 'sess_arch', agentPreset: 'acp-codex' })
    agents.push(fake.agent)
    await bridge.start()
    bridge.onAgentCreated({ agent: fake.agent })
    await vi.waitFor(() => expect(bridge.bindingFor('sess_arch' as never)).toBeDefined())
    const binding = bridge.bindingFor('sess_arch' as never)!
    const shutdown = vi.spyOn(binding, 'shutdownClient')
    await bridge.onSessionArchived({ sessionId: 'sess_arch' as never })
    expect(shutdown).toHaveBeenCalledTimes(1)
    expect(bridge.bindingFor('sess_arch' as never)).toBe(binding)
    await bridge.dispose()
  })

  it('still lists presets for backends whose command cannot be resolved', async () => {
    const { bridge, logger, presetDisposers } = build({
      services: {
        subprocess: {
          resolveExecutable: async (command: string) => {
            if (command === 'agy') throw new Error('not found')
            return `/usr/bin/${command}`
          },
          spawn: () => { throw new Error('unused') },
        },
      },
      overrides: { backends: { codex: { command: 'codex-acp' }, antigravity: { command: 'agy' } } },
    })
    await bridge.start()
    expect(logger.warns.join('\n')).toContain('cannot be resolved')
    expect(presetDisposers).toHaveLength(2)
    await bridge.dispose()
  })

  it('requires an ACP preset for new sessions while allowing preset races and resumed historical ACP sessions', async () => {
    const { bridge, agents } = build()
    await bridge.start()

    // Brand-new session using DSH default or third-party preset must NOT attach ACP
    // even if a stale default model selection still carried `acp/codex`.
    const nonAcpNew = createFakeAgent({ sessionId: 'sess_non_acp_new', agentPreset: 'default', provider: 'acp', model: 'codex' })
    agents.push(nonAcpNew.agent)
    bridge.onAgentCreated({ agent: nonAcpNew.agent, source: 'startup' })
    await Promise.resolve()
    expect(bridge.bindingFor('sess_non_acp_new' as never)).toBeUndefined()
    await expect(bridge.ensureAttached('sess_non_acp_new' as never, backend())).resolves.toBeUndefined()

    // Brand-new session created with an ACP preset attaches on demand.
    const presetSession = createFakeAgent({ sessionId: 'sess_preset', agentPreset: 'acp-codex', provider: 'acp', model: 'codex' })
    agents.push(presetSession.agent)
    const presetBinding = await bridge.ensureAttached('sess_preset' as never, backend())
    expect(presetBinding).toBeDefined()
    expect(presetSession.selected).toEqual([])
    expect(presetSession.restricted[0]).toEqual({ allow: ['acp_tool'] })

    // Resumed historical session that already has transcript history on `acp/codex` still attaches.
    const historical = createFakeAgent({
      sessionId: 'sess_hist',
      provider: 'acp',
      model: 'codex',
      messages: [{ role: 'assistant', content: [{ type: 'text', text: 'prior turn' }] }],
    })
    agents.push(historical.agent)
    const historicalBinding = await bridge.ensureAttached('sess_hist' as never, backend())
    expect(historicalBinding).toBeDefined()

    await bridge.dispose()
  })

  it('registers no preset when registerPresets=false', async () => {
    const { bridge, presetDisposers } = build({ overrides: { registerPresets: false } })
    await bridge.start()
    expect(presetDisposers).toHaveLength(0)
    await bridge.dispose()
  })

  it('is idempotent on dispose and tolerates missing optional services', async () => {
    const { bridge } = build({
      services: {
        workingDirectory: undefined,
        sessionProjections: undefined,
        agentPresets: undefined,
        subprocess: undefined,
      },
    })
    await bridge.start()
    await bridge.dispose()
    await bridge.dispose()
    expect(bridge.knownBackends.length).toBe(2)
  })

  it('exposes live client count diagnostics', async () => {
    const { bridge } = build()
    await bridge.start()
    expect(bridge.liveClientCount).toBe(0)
    await bridge.dispose()
  })
})

describe('ACP settings and connection lifetime', () => {
  function fixture(mode: string) {
    const { agent } = createFakeAgent()
    const spawner = createRecordingSpawner()
    const binding = new AcpSessionBinding({
      sessionId: agent.session.id, agent, cwd: process.cwd(), spawner, storage: memoryStore(),
      backend: backend({ command: process.execPath, args: [FAKE_ACP_PATH],
        env: { FAKE_ACP_MODE: mode, FAKE_ACP_STARTUP_DELAY_MS: '120' } }),
      approval: undefined, logger: silentLogger, liveClientCount: () => 0, maxConcurrentSessions: 4,
      onClientStateChange: () => {},
    })
    return { binding, spawner, methods: () => spawner.messages.map(message => message.raw.method) }
  }

  it('discovers both menus without a session, then shares the first confirmed session', async () => {
    const { binding, spawner, methods } = fixture('catalog-success')
    try {
      const signal = new AbortController().signal
      const first = new AbortController()
      const dismissed = expect(binding.loadOptions(first.signal)).rejects.toMatchObject({ name: 'AbortError' })
      const preview = binding.loadOptions(signal)
      first.abort()
      await dismissed
      expect(await preview).toMatchObject({ confirmed: false, options: expect.arrayContaining([
        expect.objectContaining({ category: 'model' }), expect.objectContaining({ category: 'mode' }),
      ]) })
      expect(methods()).toEqual(['initialize', 'session/options'])
      const [a, b] = await Promise.all([binding.ensureClient(signal), binding.ensureClient(signal)])
      expect(a).toBe(b)
      expect((await binding.loadOptions(signal)).confirmed).toBe(true)
      expect(methods()).toEqual(['initialize', 'session/options', 'session/new'])
      expect(spawner.pids).toHaveLength(1)
    } finally { await binding.dispose() }
    expect(await waitForProcessExit(spawner.pids[0]!)).toBe(true)
  })

  it('uses the standard session path when discovery is unavailable', async () => {
    const { binding, methods } = fixture('catalog-unsupported')
    try {
      const signal = new AbortController().signal
      expect(await binding.loadOptions(signal)).toMatchObject({ confirmed: true })
      expect(methods()).toEqual(['initialize', 'session/options', 'session/new'])
    } finally { await binding.dispose() }
  })

  it('keeps remote setup error data apart from Node stderr warnings', async () => {
    const { binding, methods } = fixture('catalog-new-error')
    try {
      let failure: unknown
      try { await binding.loadOptions(new AbortController().signal) } catch (error) { failure = error }
      expect(failure).toMatchObject({ code: 'ACP_AGENT_ERROR', jsonRpcCode: -32603, phase: 'session/new',
        diagnosticId: expect.any(String), stderrTail: expect.stringContaining('EnvHttpProxyAgent') })
      expect((failure as Error).message).not.toContain('EnvHttpProxyAgent')
      expect(methods()).toEqual(['initialize', 'session/options', 'session/new'])
    } finally { await binding.dispose() }
  })

  it('reports auth failure before creating a session', async () => {
    const { binding, methods } = fixture('catalog-auth-error')
    try {
      await expect(binding.loadOptions(new AbortController().signal)).rejects.toMatchObject({
        code: 'ACP_AUTH_REQUIRED', phase: 'session/options',
      })
      expect(methods()).toEqual(['initialize', 'session/options'])
    } finally { await binding.dispose() }
  })
})

describe('ACP backend session titles', () => {
  function titleFixture() {
    let seq = 0
    let current: {
      title: string
      eventSeq: number
      updatedAt: number
      messageSeqs: number[]
      source: { kind: string }
    } | undefined
    const rename = vi.fn((_session: unknown, title: string) => {
      current = {
        title: title.trim(),
        eventSeq: ++seq,
        updatedAt: Date.now(),
        messageSeqs: [],
        source: { kind: 'user' },
      }
      return current
    })
    const service = {
      get: () => current,
      rename,
    }
    const { bridge, agents } = build({ services: { sessionTitle: service } })
    return { bridge, agents, rename, title: () => current, setUserTitle: (title: string) => {
      current = { title, eventSeq: ++seq, updatedAt: Date.now(), messageSeqs: [], source: { kind: 'user' } }
    } }
  }

  it('adopts a backend title, de-duplicates it, and stops after a user rename', async () => {
    const fixture = titleFixture()
    await fixture.bridge.start()
    const fake = createFakeAgent({ sessionId: 'sess_title', agentPreset: 'acp-codex' })
    fixture.agents.push(fake.agent)
    fixture.bridge.applyBackendTitle(fake.agent, 'Backend title')
    expect(fixture.title()?.title).toBe('Backend title')
    fixture.bridge.applyBackendTitle(fake.agent, 'Backend title')
    expect(fixture.rename).toHaveBeenCalledTimes(1)

    fixture.setUserTitle('My title')
    fixture.bridge.applyBackendTitle(fake.agent, 'Backend title 2')
    expect(fixture.title()?.title).toBe('My title')
    expect(fixture.rename).toHaveBeenCalledTimes(1)
    await fixture.bridge.dispose()
  })

  it('forwards a user title to the live binding and ignores its own title event', async () => {
    const fixture = titleFixture()
    await fixture.bridge.start()
    const fake = createFakeAgent({ sessionId: 'sess_title_sync', agentPreset: 'acp-codex', provider: 'acp', model: 'codex' })
    fixture.agents.push(fake.agent)
    const binding = await fixture.bridge.ensureAttached('sess_title_sync' as never, backend())
    expect(binding).toBeDefined()
    const sync = vi.spyOn(binding!, 'syncTitle').mockResolvedValue(undefined)
    fixture.bridge.onSessionTitleEvent(
      { id: 'sess_title_sync' as never },
      { seq: 99, data: { title: 'User title', source: { kind: 'user' }, messageSeqs: [] } },
    )
    expect(sync).toHaveBeenCalledWith('User title')
    // The bridge's own rename event is filtered by the recorded event sequence.
    fixture.bridge.applyBackendTitle(fake.agent, 'Backend title')
    const applied = fixture.title()
    expect(applied?.title).toBe('Backend title')
    fixture.bridge.onSessionTitleEvent(
      { id: 'sess_title_sync' as never },
      { seq: applied?.eventSeq ?? -1, data: { title: 'Backend title', source: { kind: 'user' }, messageSeqs: [] } },
    )
    expect(sync).toHaveBeenCalledTimes(1)
    await fixture.bridge.dispose()
  })

  it('reconfigures volatile settings live and updates preset descriptions when DSH locale changes', async () => {
    let localePref: string | undefined = 'zh'
    const registeredPresets: Array<{ id: string; name?: string; description?: string }> = []
    const disposedPresets: string[] = []
    const settingsService = {
      describe: () => [{ ns: 'locale', value: { preference: localePref } }],
    }
    const agentPresets = {
      presetForSession: () => null,
      register: vi.fn(async (def: { id: string; name?: string; description?: string }) => {
        registeredPresets.push(def)
        return async () => { disposedPresets.push(def.id) }
      }),
    }
    const { bridge } = build({
      services: { settings: settingsService, agentPresets },
    })
    await bridge.start()
    expect(bridge.resolveActiveLocale()).toBe('zh')
    expect(registeredPresets.find(p => p.id === 'acp-codex')?.description).toContain('Codex CLI')
    expect(registeredPresets.find(p => p.id === 'acp-codex')?.description).toContain('通过 ACP')

    // Live DSH locale switch refreshes preset descriptions in place.
    localePref = 'en'
    registeredPresets.length = 0
    await bridge.refreshPresetLocale()
    expect(disposedPresets).toContain('acp-codex')
    expect(registeredPresets.find(p => p.id === 'acp-codex')?.description).toContain('Run Codex CLI via ACP')

    // Live volatile reconfiguration updates concurrency, cache TTL, icon placement, and backend list.
    await bridge.reconfigure(resolveConfig({
      backends: { codex: { command: 'codex-acp', label: 'Codex CLI' } },
      maxConcurrentSessions: 7,
      catalogCacheTtlMs: 0,
      sidebarIconPlacement: 'leading',
      registerPresets: false,
    }))
    expect(bridge.catalogCacheTtlMs).toBe(0)
    expect(bridge.sidebarIconPlacement).toBe('leading')
    expect(bridge.listBackends().map(b => b.id)).toEqual(['codex'])
    await bridge.dispose()
  })

  it('syncs binding working directory on DSH 0.3 workspace-root/change session events', async () => {
    const fake = createFakeAgent({ sessionId: 'sess_ws_root', agentPreset: 'acp-codex', cwd: '/repo' })
    const agents = [fake.agent]
    const listeners = new Map<string, (...args: unknown[]) => unknown>()
    const disposers: Array<() => unknown> = []
    const onWdChanged = vi.spyOn(AcpBridgeService.prototype, 'onWorkingDirectoryChanged')
    const services: Record<string, unknown> = {
      agents: { list: () => agents, get: (id: unknown) => agents.find(agent => String(agent.session.id) === String(id)) },
      workingDirectory: { ensure: async () => '/repo', get: () => '/repo' },
      sessionProjections: { register: async () => ({ dispose: async () => {}, stateOf: () => null, readerFor: () => () => null }) },
      agentPresets: {
        register: async () => async () => {},
        presetForSession: (session: { header: { agentPreset?: string } }) => session.header.agentPreset ?? null,
      },
      subprocess: {
        resolveExecutable: async (command: string) => `/usr/bin/${command}`,
        spawn: () => { throw new Error('not used') },
      },
    }
    const ctx = {
      logger: recordingLogger(),
      llm: { registerAdapter: () => () => {} },
      tools: { include: () => () => {} },
      inject: () => {},
      get: (name: string) => services[name],
      effect: (body: () => unknown) => {
        const dispose = body()
        if (typeof dispose === 'function') disposers.push(dispose as () => unknown)
        return dispose
      },
      on: (event: string, listener: (...args: unknown[]) => unknown) => {
        listeners.set(event, listener)
        return () => {}
      },
    }
    try {
      await applyBridgePlugin(ctx as unknown as Context, {
        backends: { codex: { command: 'codex-acp', label: 'Codex CLI' } },
      })
      const sessionEvent = listeners.get('session/event')!
      sessionEvent(fake.agent.session, { type: 'workspace-root/change', data: { cwd: '/repo/.agents/worktrees/wt-1' } })
      expect(onWdChanged).toHaveBeenCalledWith(fake.agent.session.id, '/repo/.agents/worktrees/wt-1')
      for (const dispose of disposers.reverse()) await dispose()
    } finally {
      onWdChanged.mockRestore()
    }
  })
})
