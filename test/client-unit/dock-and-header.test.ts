import { describe, expect, it, vi } from 'vitest'
import en from '../../locale/en.json'
import zh from '../../locale/zh.json'
import { createStatusDock } from '../../src/client/components/status-dock'
import { createHeaderPill } from '../../src/client/components/header-pill'
import { withAcpModels } from '../../src/client/host-compat/model-directory-bridge'

const fakeReact = {
  createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({ type, props: props ?? {}, children }),
  useSyncExternalStore: <T>(_sub: unknown, read: () => T) => read(),
}

describe('AcpStatusDock, AcpHeaderPill, and simultaneous model+effort selection', () => {
  it('stays hidden when idle without notices or errors, and surfaces structured hints with actions', () => {
    const Dock = createStatusDock(fakeReact)
    const load = vi.fn(async () => ({ ok: true }))
    const runAction = vi.fn(async () => ({ ok: true }))
    const copyDiagnostics = vi.fn(async () => '{"ok":true}')

    let snapshot: Record<string, unknown> = {
      route: { backend: 'antigravity', label: 'Antigravity' },
      settings: {},
      model: { status: 'ready', error: null },
      sessionState: { connectionPhase: 'session_ready', turnPhase: 'idle', activeTools: 0, paused: false },
    }
    const store = {
      subscribe: () => () => {},
      getSnapshot: () => snapshot as never,
      load,
      runAction,
      copyDiagnostics,
    }
    expect(Dock({ sessionId: 's1', store })).toBeNull()

    snapshot = {
      ...snapshot,
      settings: {
        problem: {
          id: 'diag_1',
          code: 'ACP_AGENT_ERROR',
          category: 'agent_error',
          message: 'NOT_FOUND (code 404)',
          hint: 'Retry or switch models.',
          retryable: true,
        },
      },
      model: { status: 'error', error: 'NOT_FOUND (code 404)' },
    }
    const rendered = Dock({ sessionId: 's1', store }) as { props: Record<string, unknown>; children: unknown[] }
    expect(rendered.props['data-acp-dock-tone']).toBe('error')

    const Pill = createHeaderPill(fakeReact)
    const pill = Pill({ sessionId: 's1', store }) as { type: string; props: Record<string, unknown> }
    expect(pill.type).toBe('details')
    expect(pill.props['data-acp-backend']).toBe('antigravity')

    snapshot = {
      route: { backend: 'antigravity', label: 'Antigravity' },
      settings: {},
      model: { status: 'ready', error: null },
      sessionState: {
        connectionPhase: 'session_ready',
        turnPhase: 'waiting_tools',
        activeTools: 2,
        activeToolTitles: ['Read file', 'Search repo'],
        plan: [
          { content: 'Inspect logs', status: 'completed' },
          { content: 'Patch adapter', status: 'in_progress' },
        ],
        paused: false,
      },
    }
    const activeDock = Dock({ sessionId: 's1', store }) as { props: Record<string, unknown>; children: unknown[] }
    expect(activeDock.props['data-acp-dock-tone']).toBe('info')
    expect(activeDock.props['data-acp-has-plan']).toBe('true')
    const serialized = JSON.stringify(activeDock)
    expect(serialized).toContain('Read file, Search repo')
    expect(serialized).toContain('Plan 1/2 · Patch adapter')
  })

  it('applies both model and reasoningEffort cleanly when changed together', async () => {
    const calls: Array<{ category: string; value: string }> = []
    let currentSettings = {
      model: { currentValue: 'small', options: [{ value: 'small', name: 'Small' }, { value: 'large', name: 'Large' }] },
      thought_level: { currentValue: 'low', options: [{ value: 'low', name: 'Low' }] },
    }
    const dir = withAcpModels(
      { store: { getSnapshot: () => ({ groups: [], current: null, status: 'idle', pending: null, failures: [], error: null }), subscribe: () => () => {} }, load: async () => ({} as never), select: async () => ({ ok: true, value: undefined }) },
      {
        getSnapshot: () => ({
          route: { backend: 'fake', label: 'Fake' },
          settings: currentSettings,
          model: { groups: [], current: null, status: 'ready', pending: null, failures: [], error: null },
        }),
        subscribe: () => () => {},
        load: async () => {},
        select: async change => {
          calls.push(change)
          if (change.category === 'model') {
            currentSettings = {
              model: { currentValue: 'large', options: currentSettings.model.options },
              thought_level: { currentValue: 'medium', options: [{ value: 'medium', name: 'Medium' }, { value: 'xhigh', name: 'XHigh' }] },
            }
          }
          return { ok: true, value: undefined }
        },
      },
    )
    const result = await dir.select({ provider: 'fake', model: 'large', reasoningEffort: 'xhigh' })
    expect(result).toEqual({ ok: true, value: undefined })
    expect(calls).toEqual([
      { category: 'model', value: 'large' },
      { category: 'thought_level', value: 'xhigh' },
    ])
  })

  it('keeps en/zh locale dictionaries in full key parity', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
  })
})
