import { describe, expect, it, vi } from 'vitest'
import {
  ACP_SETTINGS_NS,
  AcpSettingsController,
  PLUGIN_BUNDLE_CONFIG_SLOT,
  registerPluginSettings,
} from '../../src/client/plugin-settings'
import type { ConfigFormScope, ConfigFormSnapshot, SettingsPathOp } from '../../src/client/plugin-settings'
import { installPresetI18nBridge } from '../../src/client/host-compat/preset-i18n-bridge'
import { DICTIONARIES, PLUGIN_ID } from '../../src/client/index'

function createScope(initial: Partial<ConfigFormSnapshot<Record<string, unknown>>> = {}) {
  let state: ConfigFormSnapshot<Record<string, unknown>> = {
    status: 'ready',
    value: {
      includeBuiltins: true,
      registerPresets: true,
      sidebarIconPlacement: 'trailing',
      shellPathProbe: false,
      maxConcurrentSessions: 4,
      catalogCacheTtlMs: 86_400_000,
      debug: false,
      backends: {},
    },
    base: {
      includeBuiltins: true,
      registerPresets: true,
      sidebarIconPlacement: 'trailing',
      shellPathProbe: false,
      maxConcurrentSessions: 4,
      catalogCacheTtlMs: 86_400_000,
      debug: false,
      backends: {},
    },
    user: {},
    revision: 3,
    writable: true,
    ...initial,
  }
  const listeners = new Set<() => void>()
  const mutate = vi.fn(async (_ops: readonly SettingsPathOp[], _rev?: number) => true)
  const scope: ConfigFormScope<Record<string, unknown>> = {
    getSnapshot: () => state,
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    mutate,
  }
  const update = (next: Partial<ConfigFormSnapshot<Record<string, unknown>>>) => {
    state = { ...state, ...next }
    for (const fn of [...listeners]) fn()
  }
  return { scope, mutate, update }
}

describe('DSH plugin settings page (`plugins.bundle.config`)', () => {
  it('stages validated edits, tracks overrides/resets, and commits atomically via scope.mutate', async () => {
    const { scope, mutate } = createScope({
      user: { maxConcurrentSessions: 6, backends: { codex: { enabled: false } } },
      value: {
        includeBuiltins: true,
        registerPresets: true,
        sidebarIconPlacement: 'trailing',
        shellPathProbe: false,
        maxConcurrentSessions: 6,
        catalogCacheTtlMs: 86_400_000,
        debug: false,
        backends: { codex: { enabled: false } },
      },
    })
    const ctrl = new AcpSettingsController(scope)
    expect(ctrl.getSnapshot().maxConcurrentSessions).toEqual({ text: '6', overridden: true, invalid: false })
    expect(ctrl.getSnapshot().backends.find(b => b.id === 'codex')?.enabled).toBe(false)
    expect(ctrl.getSnapshot().backends.find(b => b.id === 'codex')?.enabledOverridden).toBe(true)

    // Invalid value blocks save.
    ctrl.edit(['maxConcurrentSessions'], '0')
    expect(ctrl.getSnapshot().maxConcurrentSessions.invalid).toBe(true)
    expect(ctrl.getSnapshot().invalid).toBe(true)
    expect(await ctrl.commit()).toBe(false)
    expect(mutate).not.toHaveBeenCalled()

    expect(ctrl.getSnapshot().experimentalAcpV2).toBe(true)
    ctrl.edit(['experimentalAcpV2'], 'false')
    ctrl.edit(['backends', 'antigravity', 'promptTimeoutMs'], '0')
    expect(ctrl.getSnapshot().experimentalAcpV2).toBe(false)
    expect(ctrl.getSnapshot().backends.find(b => b.id === 'antigravity')?.promptTimeoutMs).toEqual({
      text: '0',
      overridden: false,
      invalid: false,
    })

    // Valid edits + field reset commit in a single revision-fenced mutate().
    ctrl.edit(['maxConcurrentSessions'], '8')
    ctrl.edit(['sidebarIconPlacement'], 'leading')
    ctrl.edit(['backends', 'antigravity', 'command'], '/opt/agy')
    ctrl.resetField(['backends', 'codex', 'enabled'])
    expect(ctrl.getSnapshot().invalid).toBe(false)
    expect(ctrl.getSnapshot().dirty).toBe(true)

    expect(await ctrl.commit()).toBe(true)
    expect(mutate).toHaveBeenCalledTimes(1)
    const [ops, rev] = mutate.mock.calls[0]!
    expect(rev).toBe(3)
    expect(ops).toEqual(expect.arrayContaining([
      { op: 'set', path: ['experimentalAcpV2'], value: false },
      { op: 'set', path: ['backends', 'antigravity', 'promptTimeoutMs'], value: 0 },
      { op: 'set', path: ['maxConcurrentSessions'], value: 8 },
      { op: 'set', path: ['sidebarIconPlacement'], value: 'leading' },
      { op: 'set', path: ['backends', 'antigravity', 'command'], value: '/opt/agy' },
      { op: 'unset', path: ['backends', 'codex', 'enabled'] },
    ]))
    expect(ctrl.getSnapshot().dirty).toBe(false)
    ctrl.dispose()
  })

  it('keeps drafts and marks failed when Host refuses a save', async () => {
    const { scope, mutate } = createScope()
    mutate.mockResolvedValueOnce(false)
    const ctrl = new AcpSettingsController(scope)
    ctrl.edit(['debug'], 'true')
    expect(await ctrl.commit()).toBe(false)
    expect(ctrl.getSnapshot().failed).toBe(true)
    expect(ctrl.getSnapshot().dirty).toBe(true)
    expect(ctrl.getSnapshot().debug).toBe(true)
    ctrl.discard()
    expect(ctrl.getSnapshot().failed).toBe(false)
    expect(ctrl.getSnapshot().dirty).toBe(false)
    expect(ctrl.getSnapshot().debug).toBe(false)
    ctrl.dispose()
  })

  it('registers into plugins.bundle.config via whileServed, syncs sidebarIconPlacement, and uses DSH SettingsForm primitive', () => {
    const { scope, update } = createScope()
    const registered: Array<{ options: Record<string, unknown>; component: (props: Record<string, unknown>) => unknown }> = []
    const placements: string[] = []
    const cleanups: Array<() => void> = []
    const SettingsForm = vi.fn(() => 'SETTINGS_FORM')
    const SettingsValueField = vi.fn(() => 'VALUE_FIELD')
    const Switch = vi.fn(() => 'SWITCH')

    const ctx = {
      configForms: {
        get: vi.fn(() => scope) as unknown as <T>() => ConfigFormScope<T>,
        whileServed: vi.fn((namespaces: readonly string[], register: (served: ReadonlySet<string>) => () => void) => {
          expect(namespaces).toEqual([ACP_SETTINGS_NS])
          return register(new Set([ACP_SETTINGS_NS]))
        }),
      },
      slots: {
        inject: (_name: string, register: () => unknown) => register(),
        register: (options: Record<string, unknown>, component: (props: Record<string, unknown>) => unknown) => {
          registered.push({ options, component })
          return () => {}
        },
      },
      effect: (body: () => () => void) => { cleanups.push(body()) },
    }
    const React = {
      createElement: (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) => ({ type, props, children }),
      useSyncExternalStore: <T>(_s: unknown, read: () => T) => read(),
    }

    registerPluginSettings(ctx, React, PLUGIN_ID, 'acpBridge', { SettingsForm, SettingsValueField, Switch }, p => placements.push(p))
    expect(registered).toHaveLength(1)
    expect(registered[0]!.options).toEqual({ name: PLUGIN_BUNDLE_CONFIG_SLOT, key: PLUGIN_ID, locale: 'acpBridge' })
    expect(placements).toEqual(['trailing'])

    update({ value: { ...scope.getSnapshot().value, sidebarIconPlacement: 'leading' } })
    expect(placements).toEqual(['trailing', 'leading'])

    const tree = registered[0]!.component({ t: (k: string) => DICTIONARIES.zh?.[k] ?? k }) as { type: unknown; props: Record<string, unknown> }
    expect(tree.type).toBe(SettingsForm)
    expect((tree.props.labels as Record<string, string>).save).toBe('保存')

    for (const cleanup of cleanups) cleanup()
  })
})

describe('ACP preset i18n bridge (`preset-i18n-bridge`)', () => {
  it('localizes ACP preset descriptions to the active DSH locale without touching non-ACP presets', async () => {
    let active: 'en' | 'zh' = 'zh'
    const rawList = vi.fn(async () => ({
      ok: true as const,
      value: {
        presets: [
          { id: 'standard', isDefault: true, name: undefined, description: undefined },
          { id: 'custom-other', isDefault: false, name: 'My Custom', description: 'User authored description' },
          { id: 'acp-codex', isDefault: false, name: 'Codex CLI', description: DICTIONARIES.en!.acpPresetCodexDescription },
          { id: 'acp-antigravity', isDefault: false, name: 'Antigravity', description: DICTIONARIES.en!.acpPresetMissingDescription },
          { id: 'acp-my-cli', isDefault: false, name: 'My CLI', description: 'Run My CLI as an external ACP agent in this session.' },
        ],
      },
    }))
    const agentPresets = { list: rawList }
    const ctx = {
      remote: { agentPresets },
      locale: {
        bind: () => (key: string, params?: Record<string, string | number>) => {
          const tpl = DICTIONARIES[active]?.[key] ?? key
          return params === undefined ? tpl : tpl.replace(/\{(\w+)\}/g, (_m, k: string) => String(params[k] ?? `{${k}}`))
        },
      },
    }

    const restore = installPresetI18nBridge(ctx, 'acpBridge')
    const zhResult = await agentPresets.list()
    expect(zhResult.ok).toBe(true)
    if (zhResult.ok) {
      expect(zhResult.value.presets[0]).toEqual({ id: 'standard', isDefault: true, name: undefined, description: undefined })
      expect(zhResult.value.presets[1]?.description).toBe('User authored description')
      expect(zhResult.value.presets[2]?.description).toBe(DICTIONARIES.zh!.acpPresetCodexDescription)
      expect(zhResult.value.presets[3]?.description).toBe(DICTIONARIES.zh!.acpPresetMissingDescription)
      expect(zhResult.value.presets[4]?.description).toBe('通过 ACP 在当前会话中使用外部代理 My CLI。')
    }

    active = 'en'
    const enResult = await agentPresets.list()
    expect(enResult.ok).toBe(true)
    if (enResult.ok) {
      expect(enResult.value.presets[2]?.description).toBe(DICTIONARIES.en!.acpPresetCodexDescription)
      expect(enResult.value.presets[3]?.description).toBe(DICTIONARIES.en!.acpPresetMissingDescription)
    }

    restore()
    expect(agentPresets.list).toBe(rawList)
  })
})
