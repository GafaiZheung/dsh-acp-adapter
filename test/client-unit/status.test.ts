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
  }],
}

describe('ACP backend status settings row', () => {
  it('loads the cached snapshot and registers one settings item', async () => {
    const list = vi.fn(async () => ({ ok: true as const, value: snapshot }))
    const refresh = vi.fn(async () => ({ ok: true as const, value: snapshot }))
    const check = vi.fn(async () => ({ ok: true as const, value: snapshot }))
    let registration: { options: Record<string, unknown>; component: (props: Record<string, unknown>) => Element | null } | undefined
    let itemName: string | undefined
    const ctx = {
      remote: {
        acpStatus: { list, refresh, check },
      },
      slots: {
        inject: (name: string, register: () => unknown) => {
          itemName = name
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
    expect(itemName).toBe('settings.general.item')
    expect(registration?.options).toMatchObject({ id: 'acp-backend-status', order: 40 })
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1))
    const inject = registration?.options['inject'] as (() => { status: unknown }) | undefined
    const status = inject?.().status
    const rendered = registration?.component({
      t: (key: string) => key,
      status,
    })
    const text = JSON.stringify(rendered)
    expect(text).toContain('acpStatusTitle')
    expect(text).toContain('Codex CLI')
    expect(text).toContain('npm install -g @agentclientprotocol/codex-acp')
  })
})
