import { describe, expect, it, vi } from 'vitest'
import en from '../../locale/en.json'
import zh from '../../locale/zh.json'
import { createStatusDock } from '../../src/client/components/status-dock'
import { createHeaderPill } from '../../src/client/components/header-pill'
import { renderQuotaPanel } from '../../src/client/components/quota-panel'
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

  it('surfaces plan quota meters, session cost, high-usage badges, and dock warnings cleanly', () => {
    const stateful = createStatefulReact()
    const runAction = vi.fn(async () => ({ ok: true }))
    const load = vi.fn(async () => ({ ok: true }))
    const copyDiagnostics = vi.fn(async () => '')
    const futureReset = new Date(Date.now() + 2 * 3600_000).toISOString()

    let snapshot: Record<string, unknown> = {
      route: { backend: 'codex', label: 'Codex CLI' },
      settings: {},
      model: { status: 'ready', error: null },
      sessionState: {
        connectionPhase: 'session_ready',
        turnPhase: 'idle',
        activeTools: 0,
        paused: false,
        sessionCost: { amount: 0.18, currency: 'USD' },
        quota: {
          updatedAt: Date.now(),
          pools: [{
            poolId: 'codex',
            label: 'Codex',
            meters: [
              { meterId: 'primary', usedPercent: 42, window: 'PT5H', resetsAt: futureReset },
              { meterId: 'secondary', usedPercent: 15, window: 'P7D', resetsAt: futureReset },
            ],
          }],
        },
      },
    }
    const store = {
      subscribe: () => () => {},
      getSnapshot: () => snapshot as never,
      load,
      runAction,
      copyDiagnostics,
    }

    const Dock = createStatusDock(stateful.react, undefined, fakePrimitives)
    const Pill = createHeaderPill(stateful.react, undefined, fakePrimitives)

    // Healthy 42% used (58% left) stays completely invisible in AcpStatusDock, while rendering the ring-based Usage panel in AcpHeaderPill Menu.
    expect(Dock({ sessionId: 's1', store })).toBeNull()
    const pill42 = Pill({ sessionId: 's1', store }) as FakeElement
    expect(pill42.type).toBe('DshMenu')
    expect(pill42.props['listClassName']).toContain('acp-header-menu-list-rich')
    const serialized42 = JSON.stringify(pill42)
    expect(serialized42).toContain('Usage')
    expect(serialized42).toContain('Codex')
    expect(serialized42).toContain('5h limit')
    expect(serialized42).toContain('58% left')
    expect(serialized42).toContain('Weekly limit')
    expect(serialized42).toContain('85% left')
    expect(serialized42).toContain('acp-quota-ring-fill')
    expect(serialized42).toContain('Session cost')
    expect(serialized42).toContain('$0.18')

    // Clicking the Usage panel header refresh Button invokes refresh_quota without duplicating it in the action list.
    const findNode = (node: unknown, predicate: (el: FakeElement) => boolean): FakeElement | undefined => {
      if (node === null || node === undefined || typeof node !== 'object') return undefined
      if (Array.isArray(node)) {
        for (const item of node) {
          const found = findNode(item, predicate)
          if (found !== undefined) return found
        }
        return undefined
      }
      const el = node as FakeElement
      if (predicate(el)) return el
      return findNode(el.children, predicate)
    }
    const refreshBtn = findNode(pill42.children, el => el.props?.['data-acp-quota-action'] === 'refresh')
    expect(refreshBtn?.type).toBe('DshButton')
    expect(findNode(pill42.children, el => el.props?.['data-acp-menu-action'] === 'refresh_quota')).toBeUndefined()
    ;(refreshBtn?.props['onClick'] as () => void)()
    expect(runAction).toHaveBeenCalledWith('refresh_quota')

    // 88% used (12% left) triggers both the HeaderPill warning badge/ring/StateDot and the Dock warning card with Dismiss.
    stateful.reset()
    snapshot = {
      ...snapshot,
      sessionState: {
        ...(snapshot['sessionState'] as Record<string, unknown>),
        quota: {
          updatedAt: Date.now(),
          pools: [{
            poolId: 'codex',
            label: 'Codex',
            meters: [{ meterId: 'primary', usedPercent: 88, window: 'PT5H', resetsAt: futureReset }],
          }],
        },
      },
    }
    const pill88 = Pill({ sessionId: 's1', store }) as FakeElement
    const trigger88 = ((pill88.props['anchor'] as FakeElement).children[0] as FakeElement)
    expect((trigger88.children[0] as FakeElement).props['state']).toBe('warning')
    expect(JSON.stringify(trigger88)).toContain('12% left')
    expect(JSON.stringify(trigger88)).toContain('acp-header-quota-ring')

    stateful.reset()
    const dock88 = Dock({ sessionId: 's1', store }) as FakeElement
    expect(dock88.props['data-acp-dock-tone']).toBe('warn')
    expect(JSON.stringify(dock88)).toContain('12% left')
    expect(JSON.stringify(dock88)).toContain('acp-quota-ring-fill')

    // Clicking Dismiss hides the warning for that quota window — even when subsequent turns report 1s resetsAt jitter.
    const actionsDiv = dock88.children[2] as FakeElement
    const dismissBtn = actionsDiv.children[0] as FakeElement
    ;(dismissBtn.props['onClick'] as () => void)()
    expect(Dock({ sessionId: 's1', store })).toBeNull()

    const jitteredReset = new Date(Date.parse(futureReset) + 2_000).toISOString()
    snapshot = {
      ...snapshot,
      sessionState: {
        ...(snapshot['sessionState'] as Record<string, unknown>),
        quota: {
          updatedAt: Date.now(),
          pools: [{
            poolId: 'codex',
            label: 'Codex',
            meters: [{ meterId: 'primary', usedPercent: 89, window: 'PT5H', resetsAt: jitteredReset }],
          }],
        },
      },
    }
    expect(Dock({ sessionId: 's1', store })).toBeNull()

    // Rolling into a brand-new 5h window (+5h resetsAt) re-surfaces the warning cleanly.
    const nextWindowReset = new Date(Date.parse(futureReset) + 5 * 3600_000).toISOString()
    snapshot = {
      ...snapshot,
      sessionState: {
        ...(snapshot['sessionState'] as Record<string, unknown>),
        quota: {
          updatedAt: Date.now(),
          pools: [{
            poolId: 'codex',
            label: 'Codex',
            meters: [{ meterId: 'primary', usedPercent: 89, window: 'PT5H', resetsAt: nextWindowReset }],
          }],
        },
      },
    }
    expect((Dock({ sessionId: 's1', store }) as FakeElement).props['data-acp-dock-tone']).toBe('warn')
    // Dismiss again before testing escalation to 100% exhausted.
    const nextDismissBtn = ((Dock({ sessionId: 's1', store }) as FakeElement).children[2] as FakeElement).children[0] as FakeElement
    ;(nextDismissBtn.props['onClick'] as () => void)()
    expect(Dock({ sessionId: 's1', store })).toBeNull()

    // Escalating to 100% exhausted (0% left) re-opens the dock in error tone with Refresh usage.
    snapshot = {
      ...snapshot,
      sessionState: {
        ...(snapshot['sessionState'] as Record<string, unknown>),
        quota: {
          updatedAt: Date.now(),
          pools: [{
            poolId: 'codex',
            label: 'Codex',
            meters: [{ meterId: 'primary', usedPercent: 100, window: 'PT5H', resetsAt: futureReset }],
          }],
        },
      },
    }
    const dock100 = Dock({ sessionId: 's1', store }) as FakeElement
    expect(dock100.props['data-acp-dock-tone']).toBe('error')
    expect(JSON.stringify(dock100)).toContain('Refresh usage')
    expect(JSON.stringify(dock100)).toContain('(5h)')
    expect(JSON.stringify(dock100)).toContain('"data-acp-quota-left":"0"')
    expect(JSON.stringify(dock100)).not.toContain('Codex · 5h')

    // Warning status without a reported percentage uses percent-less warning copy instead of fabricating a percentage.
    stateful.reset()
    snapshot = {
      ...snapshot,
      route: { backend: 'claude-code', label: 'Claude Code' },
      sessionState: {
        ...(snapshot['sessionState'] as Record<string, unknown>),
        quota: {
          updatedAt: Date.now(),
          pools: [{
            poolId: 'claude',
            label: 'Claude',
            meters: [
              { meterId: 'seven_day_sonnet', window: 'P7D', status: 'warning', resetsAt: futureReset },
              { meterId: 'seven_day_opus', window: 'P7D', usedPercent: 40, resetsAt: futureReset },
            ],
          }],
        },
      },
    }
    const dockNoPct = Dock({ sessionId: 's1', store }) as FakeElement
    expect(dockNoPct.props['data-acp-dock-tone']).toBe('warn')
    expect(JSON.stringify(dockNoPct)).toContain('nearing limit (Sonnet 7d)')
    expect(JSON.stringify(dockNoPct)).not.toContain('85%')

    const pillClaude = Pill({ sessionId: 's1', store }) as FakeElement
    const claudeSerialized = JSON.stringify(pillClaude)
    expect(claudeSerialized).toContain('Sonnet weekly limit')
    expect(claudeSerialized).toContain('Near limit')
    expect(claudeSerialized).toContain('Opus weekly limit')
    expect(claudeSerialized).toContain('60% left')

    // Multi-pool snapshots group pools cleanly with % left and circular progress rings.
    stateful.reset()
    snapshot = {
      ...snapshot,
      route: { backend: 'antigravity', label: 'Antigravity' },
      sessionState: {
        ...(snapshot['sessionState'] as Record<string, unknown>),
        sessionCost: undefined,
        quota: {
          updatedAt: Date.now(),
          pools: [
            {
              poolId: 'gemini',
              label: 'Gemini Models',
              meters: [
                { meterId: 'gemini-weekly', usedPercent: 9, window: 'P7D', resetsAt: futureReset },
                { meterId: 'gemini-5h', usedPercent: 33, window: 'PT5H', resetsAt: futureReset },
              ],
            },
            {
              poolId: 'third-party',
              label: 'Claude and GPT models',
              meters: [
                { meterId: '3p-weekly', usedPercent: 0, window: 'P7D' },
                { meterId: '3p-5h', usedPercent: 0, window: 'PT5H' },
              ],
            },
          ],
        },
      },
    }
    const multiPoolPill = Pill({ sessionId: 's1', store }) as FakeElement
    const multiPoolSerialized = JSON.stringify(multiPoolPill)
    expect(multiPoolSerialized).toContain('Gemini Models')
    expect(multiPoolSerialized).toContain('Claude and GPT models')
    expect(multiPoolSerialized).toContain('91% left')
    expect(multiPoolSerialized).toContain('67% left')
    expect(multiPoolSerialized).toContain('100% left')
  })

  it('schedules a reset-expiry refresh timer in Dock/Pill and assigns unique keys for duplicate pool/meter IDs', () => {
    vi.useFakeTimers()
    try {
      const now = Date.parse('2026-12-14T12:00:00Z')
      vi.setSystemTime(now)
      let cleanup: (() => void) | undefined
      let stateValue: unknown
      let initialized = false
      let tickCount = 0
      const reactWithEffect = {
        createElement: fakeReact.createElement,
        useSyncExternalStore: fakeReact.useSyncExternalStore,
        useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
          if (!initialized) {
            stateValue = typeof initial === 'function' ? (initial as () => T)() : initial
            initialized = true
          }
          return [
            stateValue as T,
            next => {
              stateValue = typeof next === 'function' ? (next as (prev: T) => T)(stateValue as T) : next
              tickCount += 1
            },
          ]
        },
        useEffect(fn: () => void | (() => void)) {
          cleanup?.()
          cleanup = fn() ?? undefined
        },
      }

      const Dock = createStatusDock(reactWithEffect, undefined, fakePrimitives)
      const store = {
        subscribe: () => () => {},
        getSnapshot: () => ({
          route: { backend: 'codex', label: 'Codex CLI' },
          settings: {},
          model: { status: 'ready', error: null },
          sessionState: {
            connectionPhase: 'session_ready',
            turnPhase: 'idle',
            activeTools: 0,
            paused: false,
            quota: {
              updatedAt: now,
              pools: [{
                poolId: 'codex',
                label: 'Codex',
                meters: [{ meterId: 'primary', usedPercent: 100, window: 'PT5H', resetsAt: new Date(now + 60_000).toISOString() }],
              }],
            },
          },
        }) as never,
        load: async () => ({ ok: true }),
        runAction: async () => ({ ok: true }),
        copyDiagnostics: async () => '',
      }

      const exhausted = Dock({ sessionId: 's1', store }) as FakeElement
      expect(exhausted.props['data-acp-dock-tone']).toBe('error')
      expect(tickCount).toBe(0)

      // Advancing past resetsAt triggers the scheduled tick and hides the now-expired exhaustion banner.
      vi.advanceTimersByTime(60_500)
      expect(tickCount).toBe(1)
      expect(Dock({ sessionId: 's1', store })).toBeNull()
      cleanup?.()
    } finally {
      vi.useRealTimers()
    }

    // Duplicate poolId / meterId entries get distinct index-disambiguated React keys.
    const panel = renderQuotaPanel(fakeReact, {
      quota: {
        updatedAt: 1,
        pools: [
          {
            poolId: 'dup',
            label: 'Pool A',
            meters: [
              { meterId: 'five_hour', usedPercent: 20 },
              { meterId: 'five_hour', usedPercent: 40 },
            ],
          },
          {
            poolId: 'dup',
            label: 'Pool B',
            meters: [{ meterId: 'five_hour', usedPercent: 60 }],
          },
        ],
      },
    }) as FakeElement
    const poolsContainer = panel.children.find(c => (c as FakeElement | null)?.props?.['className'] === 'acp-quota-pools') as FakeElement
    const poolKeys = (poolsContainer.children as FakeElement[]).map(el => el.props['key'])
    expect(new Set(poolKeys).size).toBe(2)
    const firstPoolMeters = ((poolsContainer.children[0] as FakeElement).children[1] as FakeElement).children as FakeElement[]
    const meterKeys = firstPoolMeters.map(el => el.props['key'])
    expect(new Set(meterKeys).size).toBe(2)
  })

  it('keeps en/zh locale dictionaries in full key parity and localizes dock/pill fallbacks cleanly', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())

    // When a host translator echoes raw keys back, Dock falls back to readable English copy;
    // when using zh translations, word-based meter IDs like `overage` render localized labels.
    const stateful = createStatefulReact()
    const echoTranslator = (key: string) => key
    const zhDict = zh as unknown as Record<string, unknown>
    const zhTranslator = (key: string) => (typeof zhDict[key] === 'string' ? zhDict[key] : key)
    const makeStore = (status: 'warning' | 'exhausted') => ({
      subscribe: () => () => {},
      getSnapshot: () => ({
        route: { backend: 'claude-code', label: 'Claude Code' },
        settings: {},
        model: { status: 'ready', error: null },
        sessionState: {
          connectionPhase: 'session_ready',
          turnPhase: 'idle',
          activeTools: 0,
          paused: false,
          quota: {
            updatedAt: Date.now(),
            pools: [{
              poolId: 'claude',
              label: 'Claude',
              meters: [{ meterId: 'overage', status }],
            }],
          },
        },
      }) as never,
      load: async () => ({ ok: true }),
      runAction: async () => ({ ok: true }),
      copyDiagnostics: async () => '',
    })

    const FallbackDock = createStatusDock(stateful.react, echoTranslator, fakePrimitives)
    const fallbackSerialized = JSON.stringify(FallbackDock({ sessionId: 's1', store: makeStore('exhausted') }))
    expect(fallbackSerialized).toContain('Use /acp-model to switch models')
    expect(fallbackSerialized).not.toContain('acpDockQuotaSwitchDetail')

    const ZhDock = createStatusDock(stateful.react, zhTranslator, fakePrimitives)
    const zhSerialized = JSON.stringify(ZhDock({ sessionId: 's1', store: makeStore('warning') }))
    expect(zhSerialized).toContain('（额外用量）')
    expect(zhSerialized).not.toContain('Extra usage')

    const ZhPill = createHeaderPill(stateful.react, zhTranslator, fakePrimitives)
    const zhPillTrigger = ((ZhPill({ sessionId: 's1', store: makeStore('warning') }) as FakeElement).props['anchor'] as FakeElement).children[0] as FakeElement
    expect(JSON.stringify(zhPillTrigger)).toContain('接近上限')

    // Rich quota menu also preserves extraOptions controls (e.g. Antigravity Orchestrator planner) simultaneously.
    const selectExtra = vi.fn(async () => ({}))
    const combinedPill = ZhPill({
      sessionId: 's1',
      store: {
        ...makeStore('warning'),
        select: selectExtra,
        getSnapshot: () => ({
          route: { backend: 'antigravity', label: 'Antigravity' },
          settings: {
            extraOptions: [{
              id: 'orchestrator_planner',
              name: 'Planner',
              currentValue: 'neon',
              options: [
                { value: 'neon', name: 'Neon' },
                { value: 'argon', name: 'Argon' },
              ],
            }],
          },
          model: { status: 'ready', error: null },
          sessionState: {
            connectionPhase: 'session_ready',
            turnPhase: 'idle',
            activeTools: 0,
            paused: false,
            quota: {
              updatedAt: Date.now(),
              pools: [{ poolId: 'gemini', label: 'Gemini', meters: [{ meterId: 'g-5h', usedPercent: 30, window: 'PT5H' }] }],
            },
          },
        }) as never,
      },
    }) as FakeElement
    const findNode = (node: unknown, predicate: (el: FakeElement) => boolean): FakeElement | undefined => {
      if (node === null || node === undefined || typeof node !== 'object') return undefined
      if (Array.isArray(node)) {
        for (const item of node) {
          const found = findNode(item, predicate)
          if (found !== undefined) return found
        }
        return undefined
      }
      const el = node as FakeElement
      if (predicate(el)) return el
      return findNode(el.children, predicate)
    }
    const argonBtn = findNode(combinedPill.children, el => el.props?.['data-acp-extra-option'] === 'orchestrator_planner:argon')
    expect(argonBtn?.type).toBe('DshButton')
    ;(argonBtn?.props['onClick'] as () => void)()
    expect(selectExtra).toHaveBeenCalledWith({ category: 'extra', configId: 'orchestrator_planner', value: 'argon' })
  })
})
