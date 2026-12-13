/**
 * Layer 3 unit tests for the browser half: slot registration, projection
 * mapping, locale dictionaries, and the built artifacts' purity (no ACP SDK, no
 * bundled React).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'

interface Element {
  type: string
  props: Record<string, unknown>
  children: unknown[]
}

function createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): Element {
  return { type: String(type), props: props ?? {}, children }
}

const fakeReact = { createElement, useSyncExternalStore: <T>(_subscribe: unknown, read: () => T) => read() }

interface Registration {
  id: string
  factory: (requireFn: (id: string) => unknown) => Record<string, unknown>
}

const registrations: Registration[] = []

beforeAll(async () => {
  ;(globalThis as { window?: unknown }).window = {
    __ModuleLoader__: {
      load: (registration: Registration) => { registrations.push(registration) },
    },
  }
  await import('../../src/client/index')
})

afterAll(() => {
  delete (globalThis as { window?: unknown }).window
})

function loadModule(): { name: string; inject: readonly string[]; apply: (ctx: never) => void } {
  const registration = registrations[0]
  if (registration === undefined) throw new Error('client bundle did not register through __ModuleLoader__')
  return registration.factory((id: string) => {
    if (id === 'react') return fakeReact
    throw new Error(`unexpected require: ${id}`)
  }) as never
}

interface SlotRegistration {
  options: Record<string, unknown>
  component: (props: Record<string, unknown>) => Element | null
}

function fakeContext() {
  const slots: Record<string, SlotRegistration[]> = {}
  const injected: string[] = []
  const locales: Array<{ namespace: string; dictionaries: Record<string, Record<string, string>> }> = []
  const effects: string[] = []
  const ctx = {
    slots: {
      inject: (name: string, register: () => unknown) => {
        injected.push(name)
        register()
        return () => {}
      },
      register: (options: Record<string, unknown>, component: SlotRegistration['component']) => {
        const name = String(options['name'])
        slots[name] ??= []
        slots[name].push({ options, component })
        return () => {}
      },
    },
    locale: {
      register: (namespace: string, dictionaries: Record<string, Record<string, string>>) => {
        locales.push({ namespace, dictionaries })
        return () => {}
      },
    },
    effect: (body: () => () => void, label?: string) => {
      effects.push(label ?? '')
      return body()
    },
  }
  return { ctx, slots, injected, locales, effects }
}

function props(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const state = {
    byId: {
      sess_1: { projectionValues: { acp: { backend: 'codex', label: 'Codex CLI', icon: 'codex' } } },
      sess_plain: { projectionValues: {} },
    },
  }
  return {
    sessionId: 'sess_1',
    useSessions: (selector: (value: unknown) => unknown) => selector(state),
    t: (key: string, params?: Record<string, string>) => `${key}:${params?.['label'] ?? ''}`,
    ...overrides,
  }
}

describe('client bundle registration', () => {
  it('registers exactly one lazy factory through window.__ModuleLoader__', () => {
    expect(registrations).toHaveLength(1)
    expect(registrations[0]?.id).toBe('@local/dsh-acp-bridge')
    expect(typeof registrations[0]?.factory).toBe('function')
  })

  it('returns a cordis client plugin shape and requires react from the host', () => {
    const plugin = loadModule()
    expect(plugin.name).toBe('@local/dsh-acp-bridge')
    expect(plugin.inject).toEqual(['slots', 'locale'])
    expect(registrations[0]?.factory(() => fakeReact)).toBeDefined()
    const failing = registrations[0]?.factory(() => { throw new Error('missing: react') }) as { apply(ctx: never): void }
    const { ctx } = fakeContext()
    expect(() => failing.apply(ctx as never)).toThrow(/missing: react/)
  })

  it('mounts the composer and backend status under one Typert package before attaching either control', async () => {
    const { ctx, slots } = fakeContext()
    type Contribution = { package: string; descriptors: { namespace: string; method: string }[] }
    let releaseMount!: () => void
    const mount = vi.fn((_contribution: Contribution) => new Promise<void>(resolve => { releaseMount = resolve }))
    const list = vi.fn(async () => ({ ok: true, value: { checkedAt: 0, backends: [] } }))
    const makeDirectory = () => ({})
    const modelDirectories = { directoryFor: makeDirectory }
    const dependencies: string[][] = []
    Object.assign(ctx, {
      modelDirectories,
      remote: { $mount: mount, acpStatus: { list }, acpComposer: {} },
      inject: (services: string[], apply: (child: typeof ctx) => void) => { dependencies.push(services); apply(ctx) },
    })
    loadModule().apply(ctx as never)
    expect(mount).toHaveBeenCalledTimes(1)
    const contribution = mount.mock.calls[0]?.[0]
    expect(contribution?.package).toBe('@local/dsh-acp-bridge')
    expect(contribution?.descriptors.map(({ namespace, method }) => `${namespace}/${method}`).sort()).toEqual([
      'acpComposer/action', 'acpComposer/contextUsage', 'acpComposer/diagnostics', 'acpComposer/list', 'acpComposer/select', 'acpComposer/sessionState', 'acpComposer/subscribeSession',
      'acpStatus/check', 'acpStatus/list', 'acpStatus/refresh',
    ])
    expect(dependencies).toEqual([
      ['sessions', 'modelDirectories'],
      ['sessions', 'sidebarRight'],
      ['configForms'],
      ['remote.agentPresets'],
      ['remote'],
    ])
    expect(modelDirectories.directoryFor).not.toBe(makeDirectory)
    releaseMount()
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1))
    expect(slots['settings.general.group']).toHaveLength(1)
    expect(dependencies[5]).toEqual(['remote.acpComposer'])
    expect(dependencies[6]).toEqual(['remote.acpStatus'])
  })

  it('activates cleanly on a real Cordis Context and switches row icon placement from status snapshot', async () => {
    const { Context, Service } = await import('@deepseek-ai/cordis')
    const root = new Context()
    const failedFibers: unknown[] = []
    root.on('internal/status', fiber => {
      if (fiber.state === 3) failedFibers.push(fiber)
    })

    const activeSlots = new Map<string, SlotRegistration[]>()
    const slotsService = {
      inject: (_name: string, register: () => unknown) => {
        const result = register()
        return typeof result === 'function' ? result : () => {}
      },
      register: (options: Record<string, unknown>, component: SlotRegistration['component']) => {
        const name = String(options['name'])
        const entry = { options, component }
        const list = activeSlots.get(name) ?? []
        list.push(entry)
        activeSlots.set(name, list)
        return () => {
          const current = activeSlots.get(name) ?? []
          activeSlots.set(name, current.filter(candidate => candidate !== entry))
        }
      },
      entries: (key: string) => activeSlots.get(key) ?? [],
      subscribe: () => () => {},
    }
    const localesRegistered: string[] = []
    const localeService = {
      register: (namespace: string) => {
        localesRegistered.push(namespace)
        return () => {}
      },
      bind: () => (key: string) => key,
    }
    const makeDirectory = () => ({
      store: { getSnapshot: () => ({ current: null, groups: [], status: 'ready' }), subscribe: () => () => {} },
      load: async () => ({ current: null, groups: [], status: 'ready' }),
      select: async () => ({ ok: true }),
    })
    const modelDirectoriesService = { directoryFor: makeDirectory }
    const sessionsService = {
      scope: () => ({ get: () => undefined, effect: (cb: () => () => void) => cb() }),
      binding: () => ({
        session: {
          getSnapshot: () => ({ running: false }),
          subscribe: () => () => {},
          projections: { faceOf: () => ({ getSnapshot: () => undefined, subscribe: () => () => {} }) },
        },
      }),
    }
    const conversationService = { input: { for: () => ({ notify: () => {} }) } }
    const statusList = vi.fn(async () => ({
      ok: true,
      value: { checkedAt: 1, sidebarIconPlacement: 'leading' as const, backends: [] },
    }))
    class FakeRemoteService extends Service {
      constructor(ctx: InstanceType<typeof Context>) {
        super(ctx, 'remote')
      }
      async $mount() {
        root.provide('remote.acpComposer', {
          list: async () => ({ ok: true, value: {} }),
          select: async () => ({ ok: true, value: {} }),
          contextUsage: async () => ({ ok: true, value: null }),
        })
        root.provide('remote.acpStatus', {
          list: statusList,
          refresh: statusList,
          check: statusList,
        })
      }
    }

    root.provide('slots', slotsService)
    root.provide('locale', localeService)
    await root.plugin(FakeRemoteService).await()
    root.provide('sessions', sessionsService)
    root.provide('conversation', conversationService)
    root.provide('modelDirectories', modelDirectoriesService)

    const plugin = loadModule()
    const fiber = root.plugin(plugin as { name: string; inject: readonly string[]; apply(ctx: never, config?: unknown): void }, {})
    await fiber.await()

    expect(failedFibers).toEqual([])
    expect(localesRegistered).toEqual(['acpBridge'])
    expect(activeSlots.get('sidebar.session.row.hover')).toHaveLength(1)
    expect(activeSlots.get('tool.call.toolview')).toHaveLength(1)

    await vi.waitFor(() => expect(statusList).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(activeSlots.get('sidebar.session.row.leading')).toHaveLength(1))
    expect(activeSlots.get('sidebar.session.row.trailing') ?? []).toHaveLength(0)
    expect(activeSlots.get('settings.general.group')).toHaveLength(1)
    expect(activeSlots.get('conversation.input.dock')).toHaveLength(1)
    expect(activeSlots.get('conversation.session.header.utilities')).toHaveLength(1)
    expect(modelDirectoriesService.directoryFor).not.toBe(makeDirectory)
    expect(failedFibers).toEqual([])
    await root.fiber.dispose()
  })
})

describe('sidebar slots', () => {
  it('registers the trailing icon and hover label with stable ids and order', () => {
    const { ctx, slots, injected } = fakeContext()
    loadModule().apply(ctx as never)
    expect(injected).toEqual(['sidebar.session.row.trailing', 'sidebar.session.row.hover', 'tool.call.toolview'])
    expect(slots['tool.call.toolview']?.[0]?.options).toMatchObject({ key: 'acp_tool' })
    expect(slots['sidebar.session.row.trailing']?.[0]?.options).toMatchObject({
      name: 'sidebar.session.row.trailing',
      id: 'acp-backend-icon',
      order: 20,
      locale: 'acpBridge',
    })
    expect(slots['sidebar.session.row.hover']?.[0]?.options).toMatchObject({
      name: 'sidebar.session.row.hover',
      id: 'acp-backend-hover',
      order: 20,
      locale: 'acpBridge',
    })
  })

  it('renders distinct 16px badges with accessible names per backend', () => {
    const { ctx, slots } = fakeContext()
    loadModule().apply(ctx as never)
    const component = slots['sidebar.session.row.trailing']?.[0]?.component
    const images = new Set()
    for (const acp of [
      { backend: 'codex', icon: 'codex', label: 'Codex CLI' },
      { backend: 'claude-code', icon: 'claude', label: 'Claude Code' },
      { backend: 'antigravity', icon: 'antigravity', label: 'Antigravity' },
      { backend: 'opencode', icon: 'opencode', label: 'OpenCode' },
      { backend: 'custom', icon: 'generic', label: 'Custom' },
    ]) {
      const icon = component?.(props({ useSessions: () => acp }))
      expect(icon?.type).toBe(acp.icon === 'generic' ? 'svg' : 'span')
      expect(icon?.props).toMatchObject({
        role: 'img', 'aria-label': `acpIconTitle:${acp.label}`, 'data-acp-backend': acp.backend,
      })
      if (icon?.type === 'span') {
        const [light, dark] = icon.children as Element[]
        expect(light?.props).toMatchObject({ className: 'acp-provider-icon-light', width: 16, height: 16 })
        expect(dark?.props).toMatchObject({ className: 'acp-provider-icon-dark', width: 16, height: 16 })
        expect(light?.props['src']).not.toBe(dark?.props['src'])
        images.add(light?.props['src'])
      }
    }
    expect(images.size).toBe(4)
  })

  it('uses the same badge in the hover card alongside a localized text label using DSH hovercard tokens', () => {
    const { ctx, slots } = fakeContext()
    loadModule().apply(ctx as never)
    const rowBadge = slots['sidebar.session.row.trailing']?.[0]?.component(props())
    const hover = slots['sidebar.session.row.hover']?.[0]?.component(props())
    const hoverBadge = hover?.children[0] as Element
    expect(hover?.type).toBe('span')
    expect(hover?.props['className']).toBe('acp-backend-hover')
    expect(hover?.props['style']).toMatchObject({ color: 'var(--dsw-alias-hovercard-label-secondary, #cfd3d6)' })
    expect(hoverBadge.props['aria-hidden']).toBe(true)
    expect(hoverBadge.children).toEqual(rowBadge?.children)
    expect(hover?.children[1]).toBe('acpHoverLabel:Codex CLI')
  })

  it('renders nothing for ordinary sessions or missing projections', () => {
    const { ctx, slots } = fakeContext()
    loadModule().apply(ctx as never)
    const icon = slots['sidebar.session.row.trailing']?.[0]?.component
    const hover = slots['sidebar.session.row.hover']?.[0]?.component
    expect(icon?.(props({ sessionId: 'sess_plain' }))).toBeNull()
    expect(hover?.(props({ sessionId: 'sess_plain' }))).toBeNull()
    expect(icon?.({ sessionId: 'unknown', useSessions: () => null })).toBeNull()
  })

  it('falls back to the generic glyph for unknown icon keys', () => {
    const { ctx, slots } = fakeContext()
    loadModule().apply(ctx as never)
    const icon = slots['sidebar.session.row.trailing']?.[0]?.component
    const render = (key: string) => icon?.(props({ useSessions: () => ({ backend: 'custom', label: 'Custom', icon: key }) }))
    const generic = render('generic')
    expect(generic?.children).toHaveLength(2)
    expect(generic?.children[0]).toMatchObject({ type: 'path', props: { stroke: 'currentColor' } })
    expect(generic?.children[1]).toMatchObject({ type: 'circle' })
    expect(render('nope')).toEqual(generic)
    expect(render('constructor')).toEqual(generic)
  })
})

describe('native ACP tool views', () => {
  it('uses the registered host rows for tool output and question details', () => {
    const { ctx, slots } = fakeContext()
    const slot = 'tool.call.toolview'
    const revealPanel = vi.fn()
    Object.assign(ctx.slots, {
      entries: () => [
        { options: { key: 'get_goal' }, locale: 'conversation', component: 'native-detail' },
        { options: { key: 'ask_user_question' }, locale: 'conversation', component: 'native-question',
          inject: () => ({ revealPanel }) },
      ],
    })
    Object.assign(ctx.locale, { bind: () => (key: string) => `native:${key}` })
    loadModule().apply(ctx as never)
    const view = slots[slot]?.[0]?.component
    const useDisclosure = () => ({ expanded: false, toggle: () => {} })
    const tool = view?.(props({ callId: 'call_1', useDisclosure, block: {
      kind: 'tool-result', call: { argsRaw: '{"title":"Initial title"}' },
      content: [{ type: 'text', text: 'result' }],
      meta: { acp: { title: 'Actual ACP title', rawInput: '{"file":"index.ts"}' } },
    } }))
    expect(tool).toMatchObject({ type: 'native-detail', props: {
      callId: 'call_1', useDisclosure,
      block: { call: { argsRaw: '{"file":"index.ts"}' }, content: [{ type: 'text', text: 'result' }] },
    } })
    const toolT = tool?.props.t as (key: string) => string
    expect(toolT('tool.title.generic')).toBe('Actual ACP title')
    expect(toolT('row.output')).toBe('native:row.output')
    const input = JSON.stringify({
      message: 'Which path?', requestedSchema: { properties: {
        path: { type: 'string', title: 'Path', description: 'Pick a path', oneOf: [
          { const: 'fast', title: 'Fast', description: 'Fast path' },
          { const: 'None of the above', title: 'None of the above', description: 'Provide a different answer in the note field.' },
        ] },
        note: { type: 'string', title: 'Additional answer or note', _meta: { codex: { questionId: 'path', role: 'user_note' } } },
      } },
    })
    const question = view?.(props({ callId: 'question_1', block: {
      argsRaw: JSON.stringify({ title: 'Choose a path', kind: 'question', input }),
    } }))
    expect(question).toMatchObject({ type: 'native-question', props: { callId: 'question_1', revealPanel, toolName: 'ask_user_question' } })
    const questionT = question?.props.t as (key: string) => string
    expect(questionT('ask.rowTitle')).toBe('Choose a path')
    expect(questionT('ask.waiting')).toBe('Which path?')
    const displayed = JSON.parse((question?.props.block as { argsRaw: string }).argsRaw).questions
    expect(displayed).toHaveLength(1)
    expect(displayed[0]).toMatchObject({ id: 'path', question: 'Which path?', options: [{ label: 'Fast', description: 'Fast path' }] })

    const antigravityInput = JSON.stringify({
      message: 'The agent has 2 questions.', requestedSchema: { properties: {
        q1: { type: 'string', title: 'Pick one', oneOf: [{ const: '1', title: 'One' }] },
        q1_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Pick one' },
        q2: { type: 'array', title: 'Pick several', items: { anyOf: [{ const: '2', title: 'Two' }] } },
        q2_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Pick several' },
      } },
    })
    const antigravity = view?.(props({ callId: 'question_2', block: {
      argsRaw: JSON.stringify({ title: 'Antigravity question', kind: 'question', input: antigravityInput }),
    } }))
    const shown = JSON.parse((antigravity?.props.block as { argsRaw: string }).argsRaw).questions
    expect(shown).toMatchObject([
      { id: 'q1', multi_select: false, options: [{ label: 'One' }] },
      { id: 'q2', multi_select: true, options: [{ label: 'Two' }] },
    ])

    const opencodeInput = JSON.stringify({
      message: 'Questions', requestedSchema: { properties: {
        q0: { type: 'string', title: 'Pick one', oneOf: [{ const: 'a', title: 'A' }] },
        q0_custom: { type: 'string', title: 'Pick one (other)', description: 'Type your own answer' },
        q1: { type: 'array', title: 'Pick several', items: { anyOf: [{ const: 'b', title: 'B' }] } },
        q1_custom: { type: 'string', title: 'Pick several (other)', description: 'Add your own answer' },
      } },
    })
    const opencode = view?.(props({ callId: 'question_3', block: {
      argsRaw: JSON.stringify({ title: 'OpenCode question', kind: 'question', input: opencodeInput }),
    } }))
    const folded = JSON.parse((opencode?.props.block as { argsRaw: string }).argsRaw).questions
    expect(folded).toMatchObject([
      { id: 'q0', multi_select: false, options: [{ label: 'A' }] },
      { id: 'q1', multi_select: true, options: [{ label: 'B' }] },
    ])
  })
})

describe('locale dictionaries', () => {
  it('registers both baseline locales under the acpBridge namespace', () => {
    const { ctx, locales, effects } = fakeContext()
    loadModule().apply(ctx as never)
    expect(effects[0]).toContain('locale')
    expect(locales).toHaveLength(1)
    expect(locales[0]?.namespace).toBe('acpBridge')
    expect(Object.keys(locales[0]?.dictionaries ?? {}).sort()).toEqual(['en', 'zh'])
  })

  it('keeps en/zh key sets and placeholders identical', () => {
    const { ctx, locales } = fakeContext()
    loadModule().apply(ctx as never)
    const en = locales[0]?.dictionaries['en'] ?? {}
    const zh = locales[0]?.dictionaries['zh'] ?? {}
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
    for (const key of Object.keys(en)) {
      const placeholders = (value: string): string[] => [...value.matchAll(/\{(\w+)\}/g)].map(match => match[1] ?? '')
      expect(placeholders(zh[key] ?? '').sort(), `placeholder mismatch for ${key}`).toEqual(placeholders(en[key] ?? '').sort())
    }
    expect(en['acpIconTitle']).toContain('{label}')
    expect(en['acpHoverLabel']).toContain('{label}')
  })

  it('declares plugin detail documents that exist on disk', () => {
    const en = JSON.parse(readFileSync(join(process.cwd(), 'locale/en.json'), 'utf8')) as { meta?: { detail?: string } }
    const zh = JSON.parse(readFileSync(join(process.cwd(), 'locale/zh.json'), 'utf8')) as { meta?: { detail?: string } }
    expect(en.meta?.detail).toBe('docs/DETAIL.md')
    expect(zh.meta?.detail).toBe('docs/DETAIL.zh.md')
    expect(existsSync(join(process.cwd(), String(en.meta?.detail)))).toBe(true)
    expect(existsSync(join(process.cwd(), String(zh.meta?.detail)))).toBe(true)
  })
})

describe('built artifacts', () => {
  it('host bundle contains no @agentclientprotocol/sdk and externalizes DSH packages', async () => {
    const { build } = await import('esbuild')
    const result = await build({
      entryPoints: [join(process.cwd(), 'src/index.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      write: false,
      external: ['@deepseek-ai/*'],
      logLevel: 'silent',
    })
    const text = result.outputFiles[0]?.text ?? ''
    expect(text).not.toContain('@agentclientprotocol/sdk')
    expect(text).toContain('acp_tool')
    // The only bare imports left must be DSH packages (external), never ACP SDK.
    const imports = [...text.matchAll(/(?:^|\n)import\s+(?:[^'"]*from\s+)?['"]([^'"]+)['"]/g)].map(match => match[1] ?? '')
    for (const specifier of imports) {
      const allowed = specifier.startsWith('@deepseek-ai/') || specifier.startsWith('node:')
      expect(allowed, `unexpected external import ${specifier}`).toBe(true)
    }
  })

  it('client bundle is an IIFE that registers via __ModuleLoader__ and bundles no React', async () => {
    const { build } = await import('esbuild')
    const result = await build({
      entryPoints: [join(process.cwd(), 'src/client/index.ts')],
      bundle: true,
      platform: 'browser',
      format: 'iife',
      target: 'es2022',
      minify: true,
      write: false,
      logLevel: 'silent',
    })
    const text = result.outputFiles[0]?.text ?? ''
    expect(text).toContain('__ModuleLoader__')
    expect(text).toContain('.load(')
    expect(text).not.toContain('@agentclientprotocol/sdk')
    expect(text).not.toContain('react-dom')
    expect(text).not.toContain('react.production')
    // React is requested from the host module table at factory time.
    expect(text).toContain('"react"')
  })

  it('executes the built client bundle in a browser-like context and registers the factory', async () => {
    const { build } = await import('esbuild')
    const result = await build({
      entryPoints: [join(process.cwd(), 'src/client/index.ts')],
      bundle: true,
      platform: 'browser',
      format: 'iife',
      target: 'es2022',
      minify: true,
      write: false,
      logLevel: 'silent',
    })
    const text = result.outputFiles[0]?.text ?? ''
    const loaded: unknown[] = []
    const context = {
      window: { __ModuleLoader__: { load: (registration: unknown) => loaded.push(registration) } },
      globalThis: undefined as unknown,
      console,
      setTimeout,
      clearTimeout,
      URL,
    }
    context.globalThis = context
    vm.runInNewContext(text, context)
    expect(loaded).toHaveLength(1)
    const registration = loaded[0] as Registration
    expect(registration.id).toBe('@local/dsh-acp-bridge')
    const module = registration.factory((id: string) => {
      if (id === 'react') return fakeReact
      throw new Error(id)
    })
    expect(module['name']).toBe('@local/dsh-acp-bridge')
  })

  it('does not ship a second copy of React in the client bundle', async () => {
    const { build } = await import('esbuild')
    const result = await build({
      entryPoints: [join(process.cwd(), 'src/client/index.ts')],
      bundle: true,
      platform: 'browser',
      format: 'iife',
      target: 'es2022',
      minify: true,
      write: false,
      logLevel: 'silent',
    })
    const text = result.outputFiles[0]?.text ?? ''
    expect(text.length).toBeLessThan(200_000)
    expect(text).not.toContain('ReactCurrentDispatcher')
    expect(text).not.toContain('__SECRET_INTERNALS_DO_NOT_USE')
  })
})
