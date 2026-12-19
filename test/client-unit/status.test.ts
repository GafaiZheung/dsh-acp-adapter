import { describe, expect, it, vi } from 'vitest'
import { registerStatusControls } from '../../src/client/status'
import type { BackendStatusSnapshot } from '../../src/backend-guidance'

interface Element {
  type: string
  props: Record<string, unknown>
  children: unknown[]
}

const fakeReact = {
  createElement: (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): Element => ({
    type: String(type), props: props ?? {}, children,
  }),
  useSyncExternalStore: <T>(_subscribe: unknown, read: () => T): T => read(),
}

const snapshot: BackendStatusSnapshot = {
  checkedAt: 1,
  backends: [{
    id: 'codex',
    label: 'Codex CLI',
    command: 'codex-acp',
    readiness: { status: 'missing', error: 'ENOENT', checkedAt: 1 },
    install: ['npm install -g @agentclientprotocol/codex-acp'],
    login: ['codex login'],
    env: ['OPENAI_API_KEY'],
    verify: ['codex login status'],
    docs: 'https://github.com/agentclientprotocol/codex-acp',
    quota: {
      updatedAt: 1,
      pools: [{
        poolId: 'codex',
        label: 'Codex',
        meters: [{ meterId: 'primary', usedPercent: 55, window: 'PT5H' }],
      }],
    },
  }],
}

describe('ACP backend status settings group', () => {
  it('loads the cached snapshot and registers one settings.general.group card', async () => {
    const list = vi.fn(async () => ({ ok: true as const, value: snapshot }))
    const refresh = vi.fn(async () => ({ ok: true as const, value: snapshot }))
    const check = vi.fn(async () => ({ ok: true as const, value: snapshot }))
    let registration: { options: Record<string, unknown>; component: (props: Record<string, unknown>) => Element | null } | undefined
    let slotName: string | undefined
    const ctx = {
      remote: {
        acpStatus: { list, refresh, check },
      },
      locale: {
        bind: () => (key: string) => key,
      },
      slots: {
        inject: (name: string, register: () => unknown) => {
          slotName = name
          register()
          return () => {}
        },
        register: (options: Record<string, unknown>, component: (props: Record<string, unknown>) => Element | null) => {
          registration = { options, component }
          return () => {}
        },
      },
      effect: (body: () => () => void) => body(),
    }
    registerStatusControls(ctx as never, fakeReact, 'acpBridge')
    expect(slotName).toBe('settings.general.group')
    expect(registration?.options).toMatchObject({ id: 'acp-backend-status', order: 55 })
    const labelThunk = registration?.options['label'] as (() => string) | undefined
    expect(typeof labelThunk).toBe('function')
    expect(labelThunk?.()).toBe('acpStatusTitle')
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1))
    const inject = registration?.options['inject'] as (() => { status: unknown }) | undefined
    const status = inject?.().status
    const rendered = registration?.component({
      t: (key: string) => key,
      status,
    })
    expect((rendered?.props?.['style'] as Record<string, unknown> | undefined)?.['borderBottom']).toBeUndefined()
    const text = JSON.stringify(rendered)
    expect(text).toContain('acpStatusDescription')
    expect(text).toContain('Codex CLI')
    expect(text).toContain('npm install -g @agentclientprotocol/codex-acp')
    expect(text).toContain('Codex')
    expect(text).toContain('5h limit')
    expect(text).toContain('45% left')
    expect(text).toContain('acp-quota-ring-fill')
  })

  it('uses DSH Button, StateDot, and Tag primitives when supplied', async () => {
    const list = vi.fn(async () => ({ ok: true as const, value: snapshot }))
    const refresh = vi.fn(async () => ({ ok: true as const, value: snapshot }))
    const check = vi.fn(async () => ({ ok: true as const, value: snapshot }))
    let registration: { options: Record<string, unknown>; component: (props: Record<string, unknown>) => Element | null } | undefined
    const ctx = {
      remote: { acpStatus: { list, refresh, check } },
      locale: { bind: () => (key: string) => key },
      slots: {
        inject: (_name: string, register: () => unknown) => { register(); return () => {} },
        register: (options: Record<string, unknown>, component: (props: Record<string, unknown>) => Element | null) => {
          registration = { options, component }
          return () => {}
        },
      },
      effect: (body: () => () => void) => body(),
    }
    registerStatusControls(ctx as never, fakeReact, 'acpBridge', undefined, {
      Button: 'DshButton',
      StateDot: 'DshStateDot',
      Tag: 'DshTag',
    })
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1))
    const status = (registration?.options['inject'] as () => { status: unknown })().status
    const rendered = registration?.component({ status })
    const serialized = JSON.stringify(rendered)
    expect(serialized).toContain('DshButton')
    expect(serialized).toContain('DshStateDot')
    expect(serialized).toContain('DshTag')
    expect(serialized).toContain('45% left')
  })
})
