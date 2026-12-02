import { describe, expect, it, vi } from 'vitest'
import { registerComposerControls } from '../../src/client/composer'
import type { NativeSlotEntry } from '../../src/client/composer'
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
})
