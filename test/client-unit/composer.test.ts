import { describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { createComposerRemoteSource, registerComposerControls } from '../../src/client/composer'
import type { NativeSlotEntry } from '../../src/client/composer'
import type { ModelDirectory, ModelState } from '../../src/client/host-compat/model-directory-bridge'
import type { ComposerSettings } from '../../src/composer-contract'

describe('ACP native composer integration', () => {
  it('filters the native model directory and feeds backend options into the native permission menu', async () => {
    const permissionKey = 'conversation.input.permission'
    const nativePermission = () => null
    const entry: NativeSlotEntry = {
      component: nativePermission, options: {}, locale: 'permission.access',
      inject: () => ({ original: true }),
    }
    const observer = new Set<() => void>()
    let route: { backend: string; label: string } | undefined
    const original = { current: null, groups: [{ id: 'host' }], status: 'ready' }
    const nativeDirectory = {
      store: { getSnapshot: () => original, subscribe: () => () => {} },
      load: vi.fn(async () => original),
      select: vi.fn(async () => ({ ok: true })),
    }
    let settings = {
      model: { currentValue: 'small', options: [{ value: 'small', name: 'Small' }, { value: 'large', name: 'Large' }] },
      mode: { currentValue: 'ask', options: [{ value: 'ask', name: 'Ask' }, { value: 'review', name: 'Review' }] },
      thought_level: { currentValue: 'low', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
    }
    type SettingsResult = { ok: true; value: ComposerSettings }
    const list = vi.fn(async (_id: string, _backend: string, _fresh: boolean, _signal: AbortSignal): Promise<SettingsResult> =>
      ({ ok: true, value: settings }))
    const select = vi.fn(async (_id, _backend, change: { category: keyof typeof settings; value: string }) => {
      settings = { ...settings, [change.category]: { ...settings[change.category], currentValue: change.value } }
      if (change.category === 'model') {
        settings.thought_level = { currentValue: 'medium', options: [{ value: 'medium', name: 'Medium' }] }
      }
      return { ok: true, value: settings }
    })
    const nativePressure = { pressureTokens: 1, contextWindow: 10 }
    const contextUsage = vi.fn(async () => ({ ok: true, value: { used: 25, size: 100 } }))
    const binding = {
      session: {
        getSnapshot: () => ({ running: false }), subscribe: () => () => {},
        projections: { faceOf: (key: string) => ({
          getSnapshot: () => key === 'acp' ? route : nativePressure,
          subscribe: (fn: () => void) => { observer.add(fn); return () => observer.delete(fn) },
        }) },
      },
    }
    const scope = { get: () => undefined, effect: (setup: () => unknown) => setup() }
    const directoryFor = (_sessionId: string) => nativeDirectory
    const modelDirectories = { directoryFor }
    let registration: Record<string, unknown> = {}
    type Element = { type: unknown; props: Record<string, unknown> }
    let render: (props: Record<string, unknown>) => Element
    const ctx = {
      effect: (callback: () => unknown) => callback(),
      slots: {
        entries: () => [entry],
        subscribe: () => () => {},
        inject: (key: string, callback: () => unknown) => {
          expect([permissionKey, 'conversation.input.dock', 'conversation.session.header.utilities']).toContain(key)
          callback()
        },
        register: (options: Record<string, unknown>, component: typeof render) => {
          if (options.name === permissionKey) {
            registration = options
            render = component
          }
          return () => {}
        },
      },
      locale: { bind: () => (key: string) => key },
      sessions: { scope: () => scope, binding: () => binding },
      modelDirectories,
      remote: { acpComposer: { list, select, contextUsage } },
    } as unknown as Parameters<typeof registerComposerControls>[0]
    const react = {
      createElement: (type: unknown, props: Record<string, unknown>) => ({ type, props }),
      useSyncExternalStore: <T>(_subscribe: unknown, read: () => T) => read(),
    }
    registerComposerControls(ctx, react, 'acpBridge')
    const directory = ctx.modelDirectories.directoryFor('session')
    const inject = registration.inject as (sessionId: string) => Record<string, unknown>
    const props = { sessionId: 'session', ...inject('session'), useProjection: () => 'original' }
    expect(directory.store.getSnapshot()).toBe(original)
    const pressure = binding.session.projections.faceOf('contextPressure')
    expect(pressure.getSnapshot()).toBe(nativePressure)
    expect(render!(props)).toMatchObject({ type: nativePermission, props: { key: 'native', original: true } })
    expect(list).not.toHaveBeenCalled()

    route = { backend: 'fake', label: 'Fake' }
    for (const notify of observer) notify()
    await directory.load()
    expect(directory.store.getSnapshot()).toMatchObject({
      current: { provider: 'fake', model: 'small', reasoningEffort: 'low' },
      groups: [{ id: 'fake', name: 'Fake', models: [
        { id: 'small', name: 'Small', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } },
        { id: 'large', name: 'Large' },
      ] }],
    })
    expect(pressure.getSnapshot()).toEqual({ pressureTokens: 25, contextWindow: 100 })
    expect(binding.session.projections.faceOf('contextBreakdown').getSnapshot()).toBeUndefined()
    expect(await directory.select({ provider: 'host', model: 'native' })).toMatchObject({ ok: false })
    await directory.select({ provider: 'fake', model: 'small', reasoningEffort: 'high' })
    expect(select).toHaveBeenCalledWith('session', 'fake', { category: 'thought_level', value: 'high' }, expect.any(AbortSignal))
    expect(directory.store.getSnapshot().current?.reasoningEffort).toBe('high')
    await directory.select({ provider: 'fake', model: 'large' })
    expect(select).toHaveBeenCalledWith('session', 'fake', { category: 'model', value: 'large' }, expect.any(AbortSignal))
    expect(directory.store.getSnapshot().current).toEqual({ provider: 'fake', model: 'large', reasoningEffort: 'medium' })
    expect(nativeDirectory.select).not.toHaveBeenCalled()

    const permission = render!(props)
    expect(permission.type).toBe(nativePermission)
    expect(permission.props.locked).toBe(false)
    const readCatalog = permission.props.usePermissionCatalog as (read: (state: unknown) => unknown) => unknown
    expect(readCatalog(state => state)).toMatchObject({ value: { options: [{ name: 'Ask' }, { name: 'Review' }] } })
    const pick = permission.props.select as (id: string) => Promise<boolean>
    expect(await pick('acp-mode:review')).toBe(true)
    const current = render!(props).props.useProjection as (key: string) => unknown
    expect(current('permissions')).toEqual({ currentValue: 'acp-mode:review' })

    let finishRefresh!: (result: SettingsResult) => void
    const freshness = new Promise<SettingsResult>(resolve => { finishRefresh = resolve })
    list.mockResolvedValueOnce({ ok: true, value: { ...settings, source: 'cache' } })
    list.mockImplementationOnce(() => freshness)
    const refresh = directory.load()
    await vi.waitFor(() => expect(list).toHaveBeenLastCalledWith('session', 'fake', true, expect.any(AbortSignal)))
    expect(directory.store.getSnapshot()).toMatchObject({ groups: expect.any(Array), current: null, status: 'loading' })
    expect(render!(props).props.locked).toBe(true)
    finishRefresh({ ok: true, value: {
      problem: { phase: 'session/options', code: 'ACP_AGENT_ERROR', id: 'request-id', rpcCode: -32603 },
    } })
    await refresh
    expect(directory.store.getSnapshot()).toMatchObject({ status: 'error', error: expect.stringContaining('session/options · -32603 · request-id') })
    const retry = render!(props).props.select as (id: string) => Promise<boolean>
    expect(await retry('acp-settings:retry')).toBe(true)
    expect(list).toHaveBeenLastCalledWith('session', 'fake', true, expect.any(AbortSignal))

    route = undefined
    for (const notify of observer) notify()
    expect(directory.store.getSnapshot()).toBe(original)
    expect(pressure.getSnapshot()).toBe(nativePressure)
    expect(render!(props).props.key).toBe('native')
  })

  it('keeps subscribeSession stream active across load and select calls and falls back cleanly on stream end', async () => {
    vi.useFakeTimers()
    try {
      const observer = new Set<() => void>()
      const sessionListeners = new Set<() => void>()
      let running = true
      const route = { backend: 'fake', label: 'Fake' }
      const nativeDirectory = {
        store: { getSnapshot: () => ({ current: null, groups: [], status: 'ready' }), subscribe: () => () => {} },
        load: vi.fn(async () => ({ current: null, groups: [], status: 'ready' })),
        select: vi.fn(async () => ({ ok: true })),
      }
      const settings: ComposerSettings = {
        model: { currentValue: 'small', options: [{ value: 'small', name: 'Small' }, { value: 'large', name: 'Large' }] },
        mode: { currentValue: 'ask', options: [{ value: 'ask', name: 'Ask' }, { value: 'auto', name: 'Auto' }] },
      }
      const list = vi.fn()
        .mockResolvedValueOnce({ ok: true, value: { ...settings, source: 'cache' } })
        .mockResolvedValueOnce({ ok: true, value: { ...settings, source: 'session' } })
      const select = vi.fn(async (_id, _backend, change: { category: string; value: string }) => ({
        ok: true,
        value: {
          ...settings,
          source: 'session' as const,
          [change.category]: { ...settings[change.category as 'model' | 'mode']!, currentValue: change.value },
        },
      }))
      const sessionState = vi.fn(async () => ({
        ok: true,
        value: {
          sessionId: 'session', backend: 'fake', cwd: '/tmp',
          connectionPhase: 'session_ready', turnPhase: 'idle', activeTools: 0, paused: false,
        },
      }))
      let pushState!: (item: unknown) => void
      let endStream!: () => void
      const subscribeSession = vi.fn(() => ({
        async *[Symbol.asyncIterator]() {
          while (true) {
            const next = await new Promise<{ done: true } | { done: false; value: unknown }>(resolve => {
              pushState = value => resolve({ done: false, value })
              endStream = () => resolve({ done: true })
            })
            if (next.done) return
            yield next.value as never
          }
        },
      }))
      const binding = {
        session: {
          getSnapshot: () => ({ running }),
          subscribe: (fn: () => void) => { sessionListeners.add(fn); return () => sessionListeners.delete(fn) },
          projections: {
            faceOf: (key: string) => ({
              getSnapshot: () => (key === 'acp' ? route : undefined),
              subscribe: (fn: () => void) => { observer.add(fn); return () => observer.delete(fn) },
            }),
          },
        },
      }
      const scope = { get: () => undefined, effect: (setup: () => unknown) => setup() }
      const ctx = {
        effect: (callback: () => unknown) => callback(),
        slots: { entries: () => [], subscribe: () => () => {}, inject: () => {}, register: () => () => {} },
        locale: { bind: () => (key: string) => key },
        sessions: { scope: () => scope, binding: () => binding },
        modelDirectories: { directoryFor: () => nativeDirectory },
        remote: { acpComposer: { list, select, contextUsage: vi.fn(async () => ({ ok: true, value: null })), sessionState, subscribeSession } },
      } as unknown as Parameters<typeof registerComposerControls>[0]
      const react = {
        createElement: (type: unknown, props: Record<string, unknown>) => ({ type, props }),
        useSyncExternalStore: <T>(_sub: unknown, read: () => T) => read(),
      }
      registerComposerControls(ctx, react, 'acpBridge')
      const directory = ctx.modelDirectories.directoryFor('session')

      // Allow initial cache -> fresh load() and subscribeSession start.
      await vi.advanceTimersByTimeAsync(10)
      expect(list).toHaveBeenCalledTimes(2)
      expect(subscribeSession).toHaveBeenCalledTimes(1)

      // Model select increments requestGeneration, which must NOT kill subscribeSession.
      await directory.select({ provider: 'fake', model: 'large' })
      expect(select).toHaveBeenCalledTimes(1)

      const streamedState = {
        sessionId: 'session', backend: 'fake', cwd: '/tmp',
        connectionPhase: 'session_ready', turnPhase: 'waiting_tools',
        activeTools: 1, activeToolTitles: ['Running tests'], paused: false,
        contextUsage: { used: 42, size: 200 },
      }
      pushState(streamedState)
      await vi.advanceTimersByTimeAsync(10)
      expect(binding.session.projections.faceOf('contextPressure').getSnapshot()).toEqual({ pressureTokens: 42, contextWindow: 200 })

      // Polling must stay suppressed while stream is active, then resume when stream ends.
      await vi.advanceTimersByTimeAsync(3500)
      expect(sessionState).not.toHaveBeenCalled()

      endStream()
      await vi.advanceTimersByTimeAsync(3500)
      expect(sessionState).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('cleanly unwraps Cordis Service proxies, restores prototype on dispose, and reconnects open sessions on reload without breaking native sessions', async () => {
    const root = new Context()
    const nativeCatalogState: ModelState = {
      current: { provider: 'deepseek-account', model: 'deepseek-chat' },
      routable: true,
      groups: [
        { id: 'deepseek-account', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] },
      ],
      failures: [],
      status: 'ready',
      pending: null,
      error: null,
    }
    const nativeAcpState: ModelState = {
      ...nativeCatalogState,
      current: { provider: 'acp', model: 'antigravity' },
    }

    function makeNativeDir(sessionId: string, initial: ModelState) {
      let current = initial
      const listeners = new Set<() => void>()
      const store = {
        getSnapshot: () => current,
        subscribe: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn) },
        set: (next: ModelState) => { current = next; for (const fn of [...listeners]) fn() },
      }
      const dir = {
        sessionId,
        store,
        syncReadDuringInternal: undefined as ModelState | undefined,
        load: vi.fn(async () => dir.store.getSnapshot()),
        select: vi.fn(async () => ({ ok: true as const, value: undefined })),
        syncInputs() {
          dir.syncReadDuringInternal = dir.store.getSnapshot()
        },
        resetConnected() {
          dir.syncInputs()
        },
      }
      return dir
    }

    const sessionsTable = new Map<string, {
      binding: {
        session: {
          getSnapshot: () => { running: boolean }
          subscribe: (fn: () => void) => () => void
          projections: { faceOf: (key: string) => { getSnapshot: () => unknown; subscribe: (fn: () => void) => () => void } }
        }
      }
      scope: { get: () => undefined; effect: (cb: () => () => void) => () => void }
    }>()

    function addSession(id: string, acpProjection: unknown, modelSelProjection: unknown) {
      const projValues = new Map<string, unknown>([['acp', acpProjection], ['modelSelection', modelSelProjection]])
      const projListeners = new Map<string, Set<() => void>>()
      const scopeCleanups: (() => void)[] = []
      const scope = {
        get: () => undefined,
        effect: (cb: () => () => void) => {
          const stop = cb()
          scopeCleanups.push(stop)
          return stop
        },
      }
      const session = {
        getSnapshot: () => ({ running: false }),
        subscribe: () => () => {},
        projections: {
          faceOf(key: string) {
            return {
              getSnapshot: () => projValues.get(key),
              subscribe: (fn: () => void) => {
                const set = projListeners.get(key) ?? new Set()
                set.add(fn)
                projListeners.set(key, set)
                return () => set.delete(fn)
              },
            }
          },
        },
      }
      sessionsTable.set(id, { binding: { session }, scope })
    }

    addSession('pre-existing-acp', { backend: 'antigravity', label: 'Antigravity' }, { next: { provider: 'acp', model: 'antigravity' } })
    addSession('acp-1', { backend: 'antigravity', label: 'Antigravity' }, { next: { provider: 'acp', model: 'antigravity' } })
    addSession('native-1', null, { next: { provider: 'deepseek-account', model: 'deepseek-chat' } })
    addSession('native-2', null, { next: { provider: 'deepseek-account', model: 'deepseek-chat' } })

    const selectModelSpy = vi.fn(async () => ({ ok: true as const, value: undefined }))
    class FakeModelDirectoryResolver extends Service {
      static inject = ['sessions', 'remoteSessionOnly']
      readonly live = { directories: new Map<string, ReturnType<typeof makeNativeDir>>() }
      constructor(ctx: Context) {
        super(ctx, 'modelDirectories')
      }
      directoryFor(sessionId: string): ModelDirectory {
        // Accessing a service our ACP plugin never injects verifies `this` preserves the caller's context.
        const remoteSession = (this.ctx as unknown as { remoteSessionOnly?: { selectModel: typeof selectModelSpy } }).remoteSessionOnly
        if (remoteSession === undefined) throw new Error('missing remoteSessionOnly on caller context')
        let dir = this.live.directories.get(sessionId)
        if (dir === undefined) {
          dir = makeNativeDir(sessionId, sessionId.includes('acp') ? nativeAcpState : nativeCatalogState)
          this.live.directories.set(sessionId, dir)
        }
        return dir as unknown as ModelDirectory
      }
    }

    root.provide('remoteSessionOnly', { selectModel: selectModelSpy })
    root.provide('sessions', {
      binding: (id: string) => sessionsTable.get(id)?.binding,
      scope: (id: string) => sessionsTable.get(id)?.scope,
    })
    root.provide('slots', {
      entries: () => [],
      subscribe: () => () => {},
      inject: () => () => {},
      register: () => () => {},
    })
    root.provide('locale', { register: () => () => {}, bind: () => (k: string) => k })
    await root.plugin(FakeModelDirectoryResolver).await()

    // Obtain a raw resolver reference and a caller-scoped proxy (simulating ui-model-selection).
    const rawResolver = root.get('modelDirectories') as unknown as FakeModelDirectoryResolver & { [key: symbol]: FakeModelDirectoryResolver }
    const unwrappedResolver = rawResolver[Symbol.for('cordis.original')] ?? rawResolver

    // 1. Pre-existing session created BEFORE our plugin mounts (startup boot race).
    const preExistingDir = root.get('modelDirectories')!.directoryFor('pre-existing-acp') as unknown as ReturnType<typeof makeNativeDir>
    const preExistingStore = preExistingDir.store
    const preExistingListener = vi.fn()
    preExistingStore.subscribe(preExistingListener)
    expect(preExistingStore.getSnapshot().current).toEqual({ provider: 'acp', model: 'antigravity' })

    const makePlugin = (modelName: string) => ({
      name: `acp-test-${modelName}`,
      inject: ['sessions', 'modelDirectories', 'slots', 'locale'] as const,
      apply(ctx: Context) {
        const remoteSource = createComposerRemoteSource({
          list: async () => ({
            ok: true as const,
            value: {
              source: 'session' as const,
              model: {
                currentValue: modelName,
                options: [{ value: modelName, name: modelName }],
              },
            },
          }),
          select: async () => ({ ok: true as const, value: {} }),
          contextUsage: async () => ({ ok: true as const, value: null }),
        })
        registerComposerControls(
          ctx as unknown as Parameters<typeof registerComposerControls>[0],
          { createElement: () => null, useSyncExternalStore: <T>(_s: unknown, r: () => T) => r() },
          'acpBridge',
          undefined,
          remoteSource,
        )
      },
    })

    // 2. Mount Generation 1.
    const gen1 = root.plugin(makePlugin('gemini-gen1'))
    await gen1.await()

    // Pre-existing session is upgraded in-place, pre-existing React listener is woken, and syncInputs stays isolated.
    await vi.waitFor(() => expect(preExistingStore.getSnapshot().current).toEqual({ provider: 'antigravity', model: 'gemini-gen1' }))
    expect(preExistingListener).toHaveBeenCalled()
    preExistingDir.syncInputs()
    expect(preExistingDir.syncReadDuringInternal?.current).toEqual({ provider: 'acp', model: 'antigravity' })

    // New ACP session opened under Gen 1 (simulating cached sessionInjectCache directory.store).
    const acp1Dir = root.get('modelDirectories')!.directoryFor('acp-1')
    const acp1Store = acp1Dir.store
    const acp1Listener = vi.fn()
    acp1Store.subscribe(acp1Listener)
    await vi.waitFor(() => expect(acp1Store.getSnapshot().current).toEqual({ provider: 'antigravity', model: 'gemini-gen1' }))

    // Native session opened under Gen 1 stays untouched and selects cleanly.
    const native1Dir = root.get('modelDirectories')!.directoryFor('native-1')
    expect(native1Dir.store.getSnapshot()).toBe(nativeCatalogState)
    expect(await native1Dir.select({ provider: 'deepseek-account', model: 'deepseek-chat' })).toEqual({ ok: true, value: undefined })

    // 3. Dispose Generation 1: prototype MUST be restored cleanly, native sessions MUST NOT throw!
    await gen1.dispose()
    expect(Object.prototype.hasOwnProperty.call(unwrappedResolver, 'directoryFor')).toBe(false)
    expect(preExistingStore.getSnapshot().current).toEqual({ provider: 'acp', model: 'antigravity' })

    // Opening a brand-new native session after plugin unload works without any inactive-context crash!
    const native2Dir = root.get('modelDirectories')!.directoryFor('native-2')
    expect(native2Dir.store.getSnapshot()).toBe(nativeCatalogState)

    // 4. Reload Generation 2: already-mounted ACP session (`acp1Store`) AND pre-existing session reconnect seamlessly!
    const gen2 = root.plugin(makePlugin('gemini-gen2'))
    await gen2.await()
    await vi.waitFor(() => expect(acp1Store.getSnapshot().current).toEqual({ provider: 'antigravity', model: 'gemini-gen2' }))
    await vi.waitFor(() => expect(preExistingStore.getSnapshot().current).toEqual({ provider: 'antigravity', model: 'gemini-gen2' }))
    expect(native1Dir.store.getSnapshot()).toBe(nativeCatalogState)
    expect(native2Dir.store.getSnapshot()).toBe(nativeCatalogState)

    await gen2.dispose()
    expect(Object.prototype.hasOwnProperty.call(unwrappedResolver, 'directoryFor')).toBe(false)
    await root.fiber.dispose()
  })

  it('waits cleanly for lazy remote mount and preserves ACP models across connection/reset and turn-end refresh', async () => {
    const projValues = new Map<string, unknown>([
      ['acp', { backend: 'antigravity', label: 'Antigravity' }],
      ['modelSelection', { lastUsed: null, next: { provider: 'acp', model: 'antigravity' } }],
    ])
    const projListeners = new Map<string, Set<() => void>>()
    const sessionListeners = new Set<() => void>()
    let running = false

    const emitProjection = (key: string, value: unknown) => {
      projValues.set(key, value)
      for (const fn of [...(projListeners.get(key) ?? [])]) fn()
    }

    const nativeState: ModelState = {
      current: { provider: 'acp', model: 'antigravity' },
      routable: false,
      groups: [{ id: 'deepseek-account', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] }],
      failures: [],
      status: 'ready',
      pending: null,
      error: null,
    }
    const nativeDirectory: ModelDirectory = {
      store: { getSnapshot: () => nativeState, subscribe: () => () => {} },
      load: vi.fn(async () => nativeState),
      select: vi.fn(async () => ({ ok: true as const, value: undefined })),
    }
    const binding = {
      session: {
        getSnapshot: () => ({ running }),
        subscribe: (fn: () => void) => { sessionListeners.add(fn); return () => sessionListeners.delete(fn) },
        projections: {
          faceOf: (key: string) => ({
            getSnapshot: () => projValues.get(key),
            subscribe: (fn: () => void) => {
              const set = projListeners.get(key) ?? new Set()
              set.add(fn)
              projListeners.set(key, set)
              return () => set.delete(fn)
            },
          }),
        },
      },
    }
    const scope = { get: () => undefined, effect: (cb: () => () => void) => cb() }
    const remoteSource = createComposerRemoteSource()
    const ctx = {
      effect: (cb: () => () => void) => cb(),
      slots: { entries: () => [], subscribe: () => () => {}, inject: () => {}, register: () => () => {} },
      locale: { bind: () => (k: string) => k },
      sessions: { scope: () => scope, binding: () => binding },
      modelDirectories: { directoryFor: () => nativeDirectory },
    } as unknown as Parameters<typeof registerComposerControls>[0]

    registerComposerControls(
      ctx,
      { createElement: () => null, useSyncExternalStore: <T>(_s: unknown, r: () => T) => r() },
      'acpBridge',
      undefined,
      remoteSource,
    )

    // Before remote.acpComposer mounts: ModelSelect sees ACP `loading`, NOT native `Antigravity`!
    const dir = ctx.modelDirectories.directoryFor('sess-1')
    expect(dir.store.getSnapshot()).toMatchObject({ status: 'loading', current: null, routable: null })

    // Remote finishes mounting -> auto-loads ACP model list immediately.
    const list = vi.fn()
      .mockResolvedValueOnce({
        ok: true as const,
        value: {
          source: 'session' as const,
          model: {
            currentValue: 'claude-sonnet-4-6',
            options: [{ value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
          },
        },
      })
      // Simulate turn-end refresh returning session settings without model field: confirmed model must stay!
      .mockResolvedValueOnce({
        ok: true as const,
        value: { source: 'session' as const, modelStatus: 'unavailable' as const },
      })
    remoteSource.set({
      list,
      select: vi.fn(async () => ({ ok: true as const, value: {} })),
      contextUsage: vi.fn(async () => ({ ok: true as const, value: null })),
    })
    await vi.waitFor(() => expect(dir.store.getSnapshot()).toMatchObject({
      status: 'ready',
      routable: true,
      current: { provider: 'antigravity', model: 'claude-sonnet-4-6' },
    }))

    // Simulate connection/reset clearing BOTH projections to undefined: must NOT fall back to native `Antigravity`!
    projValues.delete('acp')
    projValues.delete('modelSelection')
    for (const fn of [...(projListeners.get('acp') ?? [])]) fn()
    for (const fn of [...(projListeners.get('modelSelection') ?? [])]) fn()
    expect(dir.store.getSnapshot().current).toEqual({ provider: 'antigravity', model: 'claude-sonnet-4-6' })

    // Baseline returns.
    emitProjection('acp', { backend: 'antigravity', label: 'Antigravity' })
    emitProjection('modelSelection', { lastUsed: { provider: 'acp', model: 'antigravity' }, next: { provider: 'acp', model: 'antigravity' } })

    // Turn starts and finishes (`running: true -> false`) -> triggers refresh, confirmed model stays intact!
    running = true
    for (const fn of [...sessionListeners]) fn()
    running = false
    for (const fn of [...sessionListeners]) fn()
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2))
    expect(dir.store.getSnapshot().current).toEqual({ provider: 'antigravity', model: 'claude-sonnet-4-6' })

    // Explicitly leaving ACP (`acp = null`) restores native `ModelDirectory` immediately.
    emitProjection('acp', null)
    expect(dir.store.getSnapshot()).toBe(nativeState)
  })

  it('strips any stale acp provider group from native non-ACP sessions and blocks selecting acp models', async () => {
    const nativeStateWithAcp = {
      groups: [
        { id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] },
        { id: 'acp', name: 'ACP bridge', models: [{ id: 'codex', name: 'Codex CLI' }] },
      ],
      current: { provider: 'deepseek', model: 'deepseek-chat' },
      routable: true,
      status: 'ready' as const,
      pending: null,
      failures: [] as [],
      error: null,
    }
    const nativeSelect = vi.fn(async (_selection: unknown) => ({ ok: true as const, value: undefined }))
    const nativeDirectory: ModelDirectory = {
      store: {
        getSnapshot: () => nativeStateWithAcp,
        subscribe: () => () => {},
      },
      load: vi.fn(async () => nativeStateWithAcp),
      select: nativeSelect,
    }
    const ctx = {
      sessions: {
        scope: () => ({ get: () => undefined, effect: (cb: () => () => void) => cb() }),
        binding: () => ({
          session: {
            getSnapshot: () => ({ running: false }),
            subscribe: () => () => {},
            projections: {
              faceOf: (name: string) => ({
                getSnapshot: () => (name === 'acp' ? null : undefined),
                subscribe: () => () => {},
              }),
            },
          },
        }),
      },
      modelDirectories: { directoryFor: (_sessionId: string) => nativeDirectory },
      slots: { entries: () => [], subscribe: () => () => {}, inject: () => {}, register: () => () => {} },
      locale: { bind: () => (k: string) => k },
      remote: {},
      effect: (cb: () => () => void) => cb(),
    } as unknown as Parameters<typeof registerComposerControls>[0]

    registerComposerControls(
      ctx,
      { createElement: () => null, useSyncExternalStore: <T>(_s: unknown, r: () => T) => r() },
      'acpBridge',
    )
    const bridged = ctx.modelDirectories.directoryFor('sess_native')

    const snap1 = bridged.store.getSnapshot()
    const snap2 = bridged.store.getSnapshot()
    expect(snap1.groups.map(g => g.id)).toEqual(['deepseek'])
    expect(snap2).toBe(snap1)

    const loaded = await bridged.load()
    expect(loaded.groups.map(g => g.id)).toEqual(['deepseek'])

    const rejected = await bridged.select({ provider: 'acp', model: 'codex' })
    expect(rejected.ok).toBe(false)
    expect(nativeSelect).not.toHaveBeenCalled()

    await bridged.select({ provider: 'deepseek', model: 'deepseek-chat' })
    expect(nativeSelect).toHaveBeenCalledWith({ provider: 'deepseek', model: 'deepseek-chat' })
  })

  it('skips fresh reload while worktreeMissing is active and reloads automatically once the worktree is restored', async () => {
    const route = { backend: 'antigravity', label: 'Antigravity' }
    const emptyNativeState: ModelState = { current: null, groups: [], status: 'ready', pending: null, failures: [], error: null, routable: null }
    const nativeDirectory: ModelDirectory = {
      store: { getSnapshot: () => emptyNativeState, subscribe: () => () => {} },
      load: vi.fn(async () => emptyNativeState),
      select: vi.fn(async () => ({ ok: true as const, value: undefined })),
    }
    const cachedModel = { currentValue: 'gemini-4', options: [{ value: 'gemini-4', name: 'Gemini 4' }] }
    const list = vi.fn()
      .mockResolvedValueOnce({
        ok: true as const,
        value: { source: 'cache' as const, worktreeMissing: true as const, modelStatus: 'ready' as const, model: cachedModel },
      })
      .mockResolvedValueOnce({
        ok: true as const,
        value: { source: 'session' as const, modelStatus: 'ready' as const, model: cachedModel },
      })
    let pushState!: (item: unknown) => void
    let endStream!: () => void
    const subscribeSession = vi.fn(() => ({
      async *[Symbol.asyncIterator]() {
        while (true) {
          const next = await new Promise<{ done: true } | { done: false; value: unknown }>(resolve => {
            pushState = value => resolve({ done: false, value })
            endStream = () => resolve({ done: true })
          })
          if (next.done) return
          yield next.value as never
        }
      },
    }))
    const binding = {
      session: {
        getSnapshot: () => ({ running: false }),
        subscribe: () => () => {},
        projections: {
          faceOf: (key: string) => ({
            getSnapshot: () => (key === 'acp' ? route : undefined),
            subscribe: () => () => {},
          }),
        },
      },
    }
    const ctx = {
      effect: (cb: () => () => void) => cb(),
      slots: { entries: () => [], subscribe: () => () => {}, inject: () => {}, register: () => () => {} },
      locale: { bind: () => (k: string) => k },
      sessions: { scope: () => ({ get: () => undefined, effect: (cb: () => () => void) => cb() }), binding: () => binding },
      modelDirectories: { directoryFor: () => nativeDirectory },
      remote: {
        acpComposer: {
          list,
          select: vi.fn(async () => ({ ok: true as const, value: {} })),
          contextUsage: vi.fn(async () => ({ ok: true as const, value: null })),
          subscribeSession,
        },
      },
    } as unknown as Parameters<typeof registerComposerControls>[0]

    registerComposerControls(
      ctx,
      { createElement: () => null, useSyncExternalStore: <T>(_s: unknown, r: () => T) => r() },
      'acpBridge',
    )
    const dir = ctx.modelDirectories.directoryFor('sess_missing_client')

    // Initial cache hit with worktreeMissing=true must NOT chain a fresh=true CLI spawn.
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1))
    expect(list).toHaveBeenCalledWith('sess_missing_client', 'antigravity', false, expect.any(AbortSignal))
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(list).toHaveBeenCalledTimes(1)
    expect(dir.store.getSnapshot().status).toBe('ready')

    // Stream delivers missing state, then restored state (worktreeMissing cleared) -> triggers live refresh!
    pushState({
      sessionId: 'sess_missing_client',
      backend: 'antigravity',
      cwd: '/repo/.agents/worktrees/dsh-1',
      connectionPhase: 'detached',
      turnPhase: 'idle',
      activeTools: 0,
      paused: false,
      worktreeMissing: true,
    })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(list).toHaveBeenCalledTimes(1)

    pushState({
      sessionId: 'sess_missing_client',
      backend: 'antigravity',
      cwd: '/repo/.agents/worktrees/dsh-1',
      connectionPhase: 'detached',
      turnPhase: 'idle',
      activeTools: 0,
      paused: false,
    })
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2))
    expect(list).toHaveBeenLastCalledWith('sess_missing_client', 'antigravity', true, expect.any(AbortSignal))
    await vi.waitFor(() => expect(dir.store.getSnapshot().current).toEqual({ provider: 'antigravity', model: 'gemini-4' }))
    endStream()
  })
})
