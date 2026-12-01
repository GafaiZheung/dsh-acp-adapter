import { afterEach, describe, expect, it } from 'vitest'
import { AcpSessionBinding } from '../../src/bindings'
import { AcpCacheStore, AcpSessionStore } from '../../src/storage'
import { createFakeAgent, backend as makeBackend, memoryStore, silentLogger } from './fixtures'
import { createRecordingSpawner, FAKE_ACP_PATH } from '../helpers'

const bindingsToDispose: AcpSessionBinding[] = []

afterEach(async () => {
  for (const b of bindingsToDispose.splice(0)) {
    await b.dispose().catch(() => {})
  }
})

describe('ACP option persistence, dialect cancel policy, and brand-new preference seeding', () => {
  it('restores selected model, thought_level, and mode across resume reset, fallback reset, fresh restart, and new sessions', async () => {
    const spawner = createRecordingSpawner()
    const storage = memoryStore()
    const cacheStore = new AcpCacheStore(undefined, silentLogger)
    const acpBackend = makeBackend({
      id: 'antigravity',
      label: 'Antigravity',
      command: process.execPath,
      args: [FAKE_ACP_PATH],
      env: { FAKE_ACP_MODE: 'resume-resets-options' },
    })

    const fake1 = createFakeAgent({ sessionId: 'sess_persist_1', provider: 'acp', model: 'antigravity', cwd: '/tmp' })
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
    await binding1.selectOption('model', 'large', signal)
    await binding1.selectOption('thought_level', 'xhigh', signal)
    await binding1.selectOption('mode', 'review', signal)

    expect(binding1.selectedOptionsSnapshot).toEqual({
      model: 'large',
      thought_level: 'xhigh',
      mode: 'review',
    })
    expect(storage.get('sess_persist_1')?.selectedOptions).toEqual({
      model: 'large',
      thought_level: 'xhigh',
      mode: 'review',
    })
    expect(cacheStore.getPreference('antigravity')).toMatchObject({
      model: 'large',
      thought_level: 'xhigh',
      mode: 'review',
    })

    // Simulate process recycle (idle timeout / archive / process exit) followed by resume that resets defaults.
    await binding1.shutdownClient()
    const resumedClient = await binding1.ensureClient(signal)
    expect(resumedClient.options.find(o => o.category === 'model')?.currentValue).toBe('large')
    expect(resumedClient.options.find(o => o.category === 'thought_level')?.currentValue).toBe('xhigh')
    expect(resumedClient.options.find(o => o.category === 'mode')?.currentValue).toBe('review')

    // Simulate manual fresh restart (--fresh clears acpSessionId and forces session/new while keeping selectedOptions).
    const prevPid = resumedClient.processId
    const newCallsBefore = spawner.messages.filter(m => m.raw['method'] === 'session/new').length
    await binding1.restart(true)
    expect(binding1.acpSessionIdValue).toBeUndefined()
    expect(binding1.notice?.reason).toBe('manual_restart')
    const freshClient = await binding1.ensureClient(signal)
    expect(binding1.acpSessionIdValue).toBeDefined()
    expect(freshClient.processId).not.toBe(prevPid)
    expect(spawner.messages.filter(m => m.raw['method'] === 'session/new').length).toBe(newCallsBefore + 1)
    expect(freshClient.options.find(o => o.category === 'model')?.currentValue).toBe('large')
    expect(freshClient.options.find(o => o.category === 'thought_level')?.currentValue).toBe('xhigh')
    expect(freshClient.options.find(o => o.category === 'mode')?.currentValue).toBe('review')

    // Brand-new DSH session on the same backend inherits the saved backend preferences.
    const fake2 = createFakeAgent({ sessionId: 'sess_persist_2', provider: 'acp', model: 'antigravity', cwd: '/tmp' })
    const binding2 = new AcpSessionBinding({
      sessionId: fake2.sessionId as never,
      agent: fake2.agent,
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
    bindingsToDispose.push(binding2)
    const client2 = await binding2.ensureClient(signal)
    expect(client2.options.find(o => o.category === 'model')?.currentValue).toBe('large')
    expect(client2.options.find(o => o.category === 'thought_level')?.currentValue).toBe('xhigh')
    expect(client2.options.find(o => o.category === 'mode')?.currentValue).toBe('review')
  })

  it('keeps Antigravity alive after session/cancel while still recycling Codex after cancel', async () => {
    const spawner = createRecordingSpawner()
    const storage = new AcpSessionStore(undefined, silentLogger)

    const agyBackend = makeBackend({
      id: 'antigravity',
      label: 'Antigravity',
      command: process.execPath,
      args: [FAKE_ACP_PATH],
      env: { FAKE_ACP_MODE: 'interrupt-wait' },
    })
    const fakeAgy = createFakeAgent({ sessionId: 'sess_agy_cancel', provider: 'acp', model: 'antigravity', cwd: '/tmp' })
    const agyBinding = new AcpSessionBinding({
      sessionId: fakeAgy.sessionId as never,
      agent: fakeAgy.agent,
      backend: agyBackend,
      cwd: '/tmp',
      spawner,
      storage,
      approval: undefined,
      logger: silentLogger,
      liveClientCount: () => 0,
      maxConcurrentSessions: 4,
      onClientStateChange: () => {},
    })
    bindingsToDispose.push(agyBinding)

    const c1 = new AbortController()
    await agyBinding.ensurePrompt('/scenario interrupt-wait', c1.signal)
    const pidBefore = agyBinding.clientProcessId
    c1.abort()
    for await (const _chunk of agyBinding.consume(c1.signal)) { /* drain */ }
    await new Promise(resolve => setTimeout(resolve, 350))
    expect(agyBinding.hasLiveClient).toBe(true)
    expect(agyBinding.clientProcessId).toBe(pidBefore)

    const codexBackend = makeBackend({
      id: 'codex',
      label: 'Codex',
      command: process.execPath,
      args: [FAKE_ACP_PATH],
      env: { FAKE_ACP_MODE: 'interrupt-wait' },
    })
    const fakeCodex = createFakeAgent({ sessionId: 'sess_codex_cancel', provider: 'acp', model: 'codex', cwd: '/tmp' })
    const codexBinding = new AcpSessionBinding({
      sessionId: fakeCodex.sessionId as never,
      agent: fakeCodex.agent,
      backend: codexBackend,
      cwd: '/tmp',
      spawner,
      storage,
      approval: undefined,
      logger: silentLogger,
      liveClientCount: () => 0,
      maxConcurrentSessions: 4,
      onClientStateChange: () => {},
    })
    bindingsToDispose.push(codexBinding)

    const c2 = new AbortController()
    await codexBinding.ensurePrompt('/scenario interrupt-wait', c2.signal)
    c2.abort()
    for await (const _chunk of codexBinding.consume(c2.signal)) { /* drain */ }
    await new Promise(resolve => setTimeout(resolve, 350))
    expect(codexBinding.hasLiveClient).toBe(false)
    expect(codexBinding.notice?.reason).toBe('cancel_recycle')
  })
})
