import { describe, expect, it, vi } from 'vitest'
import en from '../../locale/en.json'
import zh from '../../locale/zh.json'
import { createStatusDock } from '../../src/client/components/status-dock'
import { createHeaderPill } from '../../src/client/components/header-pill'
import type { DshUiPrimitives } from '../../src/client/host-compat/ui-primitives'
import { withAcpModels } from '../../src/client/host-compat/model-directory-bridge'

interface FakeElement {
  type: unknown
  props: Record<string, unknown>
  children: unknown[]
}

const fakeReact = {
  createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): FakeElement => ({
    type,
    props: props ?? {},
    children,
  }),
  useSyncExternalStore: <T>(_sub: unknown, read: () => T) => read(),
}

function createStatefulReact() {
  let slotValue: unknown
  let initialized = false
  return {
    reset() {
      slotValue = undefined
      initialized = false
    },
    react: {
      createElement: fakeReact.createElement,
      useSyncExternalStore: fakeReact.useSyncExternalStore,
      useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
        if (!initialized) {
          slotValue = typeof initial === 'function' ? (initial as () => T)() : initial
          initialized = true
        }
        return [
          slotValue as T,
          next => {
            slotValue = typeof next === 'function' ? (next as (prev: T) => T)(slotValue as T) : next
          },
        ]
      },
    },
  }
}

const fakePrimitives: DshUiPrimitives = {
  Button: 'DshButton',
  Menu: 'DshMenu',
  StateDot: 'DshStateDot',
  Tooltip: 'DshTooltip',
  IconChecklistOutlineRegular: 'IconChecklist',
  IconChevronDownOutlineRegular: 'IconChevronDown',
  IconChevronUpOutlineRegular: 'IconChevronUp',
  IconCopyOutlineRegular: 'IconCopy',
  IconInfoOutlineRegular: 'IconInfo',
  IconNewChatOutlineRegular: 'IconNewChat',
  IconPauseOutlineRegular: 'IconPause',
  IconPlayOutlineRegular: 'IconPlay',
  IconRefreshOutlineRegular: 'IconRefresh',
  IconWarningOutlineRegular: 'IconWarning',
}

describe('AcpStatusDock, AcpHeaderPill, and simultaneous model+effort selection', () => {
  it('stays hidden during healthy idle and active tool runs, and surfaces errors and plans cleanly', () => {
    const stateful = createStatefulReact()
    const Dock = createStatusDock(stateful.react, undefined, fakePrimitives)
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

    // Active tool calls render in the conversation transcript, never above the chat composer.
    snapshot = {
      route: { backend: 'antigravity', label: 'Antigravity' },
      settings: {},
      model: { status: 'ready', error: null },
      sessionState: {
        connectionPhase: 'session_ready',
        turnPhase: 'waiting_tools',
        activeTools: 2,
        activeToolTitles: ['File src/client/index.ts', './node_modules/.bin/tsc --noEmit'],
        paused: false,
      },
    }
    expect(Dock({ sessionId: 's1', store })).toBeNull()

    // Routine idle_recycle notices stay quiet in the dock (Header Pill already reflects Idle).
    snapshot = {
      route: { backend: 'antigravity', label: 'Antigravity' },
      settings: {},
      model: { status: 'ready', error: null },
      sessionState: {
        connectionPhase: 'detached',
        turnPhase: 'idle',
        activeTools: 0,
        paused: false,
        notice: {
          reason: 'idle_recycle',
          message: 'Antigravity: idle process recycled; options will restore on next turn.',
          at: Date.now(),
        },
      },
    }
    expect(Dock({ sessionId: 's1', store })).toBeNull()

    // Actionable context_reset notices still render as warning banners with Dismiss.
    snapshot = {
      ...snapshot,
      sessionState: {
        ...(snapshot['sessionState'] as Record<string, unknown>),
        notice: {
          reason: 'context_reset',
          message: 'Antigravity: working directory changed; a fresh ACP context will start while keeping your options.',
          at: Date.now(),
        },
      },
    }
    const resetDock = Dock({ sessionId: 's1', store }) as FakeElement
    expect(resetDock.props['data-acp-dock-tone']).toBe('warn')

    // Structured error surfaces DSH Button actions and error tone.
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
    const rendered = Dock({ sessionId: 's1', store }) as FakeElement
    expect(rendered.props['data-acp-dock-tone']).toBe('error')
    expect(JSON.stringify(rendered)).toContain('DshButton')

    // Active multi-step plan renders a collapsible DSH-styled plan card without raw tool titles.
    stateful.reset()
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
    const planDock = Dock({ sessionId: 's1', store }) as FakeElement
    expect(planDock.type).toBe('section')
    expect(planDock.props['data-acp-dock-tone']).toBe('info')
    expect(planDock.props['data-acp-has-plan']).toBe('true')
    const serialized = JSON.stringify(planDock)
    expect(serialized).not.toContain('Read file, Search repo')
    expect(serialized).toContain('"acp-dock-plan-title"},"children":["Plan"]')
    expect(serialized).toContain('1/2 · Patch adapter')
    expect(serialized).not.toContain('Plan 1/2')

    // 5-state plan with parallel in_progress steps and skipped/failed counts.
    stateful.reset()
    snapshot = {
      route: { backend: 'antigravity', label: 'Antigravity' },
      settings: {},
      model: { status: 'ready', error: null },
      sessionState: {
        connectionPhase: 'session_ready',
        turnPhase: 'waiting_tools',
        activeTools: 0,
        plan: [
          { content: 'Done task', status: 'done' },
          { content: 'Worker A', status: 'in_progress' },
          { content: 'Worker B', status: 'in_progress' },
          { content: 'Skip task', status: 'skipped' },
          { content: 'Fail task', status: 'failed' },
        ],
        paused: false,
      },
    }
    const multiDock = Dock({ sessionId: 's1', store }) as FakeElement
    const multiText = JSON.stringify(multiDock)
    expect(multiText).toContain('1/5 (1 failed, 1 skipped) · Worker A (+1)')

    // Auto-hides once all steps are completed/skipped (no failed steps).
    stateful.reset()
    snapshot = {
      route: { backend: 'antigravity', label: 'Antigravity' },
      settings: {},
      model: { status: 'ready', error: null },
      sessionState: {
        connectionPhase: 'session_ready',
        turnPhase: 'waiting_tools',
        activeTools: 0,
        plan: [
          { content: 'Step 1', status: 'done' },
          { content: 'Step 2', status: 'skipped' },
        ],
        paused: false,
      },
    }
    expect(Dock({ sessionId: 's1', store })).toBeNull()
  })

  it('renders AcpHeaderPill using DSH Menu, Button, StateDot, and Tooltip primitives when available', () => {
    const stateful = createStatefulReact()
    const load = vi.fn(async () => ({ ok: true }))
    const select = vi.fn(async () => ({ ok: true }))
    const runAction = vi.fn(async () => ({ ok: true }))
    const copyDiagnostics = vi.fn(async () => '{"ok":true}')

    let snapshot: Record<string, unknown> = {
      route: { backend: 'antigravity', label: 'Antigravity' },
      settings: {
        extraOptions: [
          {
            id: 'orchestrator_planner_model',
            name: 'Planner Model',
            currentValue: 'model:gemini-4-neon',
            options: [
              { value: 'model:gemini-4-neon', name: 'Gemini 4 Neon' },
              { value: 'model:gemini-4-carbon', name: 'Gemini 4 Carbon' },
            ],
          },
        ],
      },
      model: { status: 'ready', error: null },
      sessionState: {
        connectionPhase: 'session_ready',
        turnPhase: 'idle',
        activeTools: 0,
        paused: false,
        processId: 4242,
        acpSessionId: 'abcdef123456',
      },
    }
    const store = {
      subscribe: () => () => {},
      getSnapshot: () => snapshot as never,
      load,
      select,
      runAction,
      copyDiagnostics,
    }

    const NativePill = createHeaderPill(stateful.react, undefined, fakePrimitives)
    const menu = NativePill({ sessionId: 's1', store }) as FakeElement
    expect(menu.type).toBe('DshMenu')
    expect(menu.props['portal']).toBe(true)
    expect(menu.props['align']).toBe('end')
    expect(menu.props['open']).toBe(false)

    const items = menu.props['items'] as Array<Record<string, unknown>>
    expect(items[0]).toEqual({ type: 'label', id: 'status', text: 'Ready · PID 4242 · abcdef12' })
    expect(items.some(item => item['id'] === 'pause')).toBe(true)
    expect(items.some(item => item['id'] === 'restart')).toBe(true)
    expect(items.some(item => item['id'] === 'diagnostics')).toBe(true)

    const tooltip = menu.props['anchor'] as FakeElement
    expect(tooltip.type).toBe('DshTooltip')
    const trigger = tooltip.children[0] as FakeElement
    expect(trigger.type).toBe('DshButton')
    expect(trigger.props['data-acp-backend']).toBe('antigravity')
    expect(trigger.props['data-acp-phase']).toBe('session_ready')
    const dot = trigger.children[0] as FakeElement
    expect(dot.type).toBe('DshStateDot')
    expect(dot.props['state']).toBe('done')

    // Toggle open and trigger menu actions.
    ;(trigger.props['onClick'] as () => void)()
    const opened = NativePill({ sessionId: 's1', store }) as FakeElement
    expect(opened.props['open']).toBe(true)
    ;(opened.props['onSelect'] as (id: string) => void)('restart')
    expect(runAction).toHaveBeenCalledWith('restart')
    ;(opened.props['onSelect'] as (id: string) => void)('refresh')
    expect(load).toHaveBeenCalledWith(true)
    ;(opened.props['onSelect'] as (id: string) => void)('diagnostics')
    expect(copyDiagnostics).toHaveBeenCalledTimes(1)
    const carbonEntry = items.find(item => item['label'] === 'Gemini 4 Carbon')
    expect(carbonEntry).toBeDefined()
    ;(opened.props['onSelect'] as (id: string) => void)(String(carbonEntry!['id']))
    expect(select).toHaveBeenCalledWith({
      category: 'extra',
      configId: 'orchestrator_planner_model',
      value: 'model:gemini-4-carbon',
    })

    // Paused state locks extraOptions menu items so clicking cannot trigger ACP_PAUSED errors.
    snapshot = {
      ...snapshot,
      sessionState: { connectionPhase: 'detached', turnPhase: 'idle', activeTools: 0, paused: true },
    }
    const pausedMenu = NativePill({ sessionId: 's1', store }) as FakeElement
    const pausedCarbon = (pausedMenu.props['items'] as Array<Record<string, unknown>>).find(item => item['label'] === 'Gemini 4 Carbon')
    expect(pausedCarbon?.['disabled']).toBe(true)

    // Connecting state maps to StateDot ongoing spinner.
    snapshot = {
      ...snapshot,
      sessionState: { connectionPhase: 'connecting', turnPhase: 'idle', activeTools: 0, paused: false },
    }
    const connecting = NativePill({ sessionId: 's1', store }) as FakeElement
    const connectingTrigger = (connecting.props['anchor'] as FakeElement).children[0] as FakeElement
    expect((connectingTrigger.children[0] as FakeElement).props['state']).toBe('ongoing')

    // Fallback without host primitives stays functional.
    const FallbackPill = createHeaderPill(fakeReact)
    const fallback = FallbackPill({ sessionId: 's1', store }) as FakeElement
    expect(fallback.type).toBe('details')
    expect(fallback.props['data-acp-backend']).toBe('antigravity')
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
