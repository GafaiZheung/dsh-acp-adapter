import { describe, expect, it } from 'vitest'
import { createToolCard } from '../../src/client/tool-card'
import { createErrorBoundaryClass, renderWithErrorBoundary } from '../../src/client/host-compat/error-boundary'
import type { ClientContextLike } from '../../src/client/index'

function makeHarness(entries: Record<string, { component: unknown; locale?: string }> = {}) {
  const react = {
    createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({ type, props: props ?? {}, children }),
    useSyncExternalStore: <T>(_sub: unknown, snap: () => T) => snap(),
  }
  const list = Object.entries(entries).map(([key, v]) => ({
    options: { key },
    locale: v.locale ?? 'conversation',
    component: v.component,
  }))
  const ctx: ClientContextLike = {
    slots: {
      inject: () => () => {},
      register: () => () => {},
      entries: () => list,
      subscribe: () => () => {},
    },
    locale: {
      register: () => () => {},
      bind: () => (key: string) => `t:${key}`,
    },
  }
  return { react, card: createToolCard(react, ctx) }
}

describe('kind-aware client tool-view router & ErrorBoundary', () => {
  it('routes execute, edit with diff, read, and fetch calls to corresponding DSH native views', () => {
    const { card } = makeHarness({
      bash: { component: 'native-bash' },
      apply_patch: { component: 'native-patch' },
      read: { component: 'native-read' },
      glob: { component: 'native-glob' },
      web_fetch: { component: 'native-fetch' },
      get_goal: { component: 'native-generic' },
    })

    const bash = card({
      sessionId: 's1',
      callId: 'c1',
      block: {
        kind: 'tool-result',
        call: { argsRaw: JSON.stringify({ title: 'Run tests', kind: 'execute', input: '{"command":"npm test","cwd":"/work"}' }) },
        content: [{ type: 'text', text: 'passed' }],
        meta: { acp: { title: 'Run tests', kind: 'execute', terminal: { command: 'npm test', cwd: '/work', exitCode: 0 } } },
      },
    }) as { type: unknown; props: Record<string, unknown> }
    expect(bash.type).toBe('native-bash')
    expect((bash.props['block'] as { call: { argsRaw: string }; content: { text: string }[] }).call.argsRaw).toContain('"command":"npm test"')
    expect((bash.props['block'] as { content: { text: string }[] }).content[0]?.text).toContain('[exit code: 0]')

    const patch = card({
      sessionId: 's1',
      callId: 'c2',
      block: {
        kind: 'tool-result',
        call: { argsRaw: JSON.stringify({ title: 'Edit foo.ts', kind: 'edit' }) },
        content: [],
        meta: { acp: { title: 'Edit foo.ts', kind: 'edit', diffs: [{ path: 'foo.ts', oldText: 'a', newText: 'b' }] } },
      },
    }) as { type: unknown; props: Record<string, unknown> }
    expect(patch.type).toBe('native-patch')
    expect(((patch.props['block'] as { meta: { diffs: unknown[] } }).meta.diffs)).toHaveLength(1)

    const read = card({
      sessionId: 's1',
      callId: 'c3',
      block: {
        kind: 'tool-result',
        call: { argsRaw: JSON.stringify({ title: 'Read foo.ts', kind: 'read' }) },
        content: [{ type: 'text', text: 'line1\nline2' }],
        meta: { acp: { title: 'Read foo.ts', kind: 'read', read: { path: 'src/foo.ts', offset: 10, lang: 'ts' } } },
      },
    }) as { type: unknown; props: Record<string, unknown> }
    expect(read.type).toBe('native-read')
    expect((read.props['block'] as { content: { text: string }[] }).content[0]?.text).toContain('<path>src/foo.ts</path>')

    const fetchView = card({
      sessionId: 's1',
      callId: 'c4',
      block: {
        kind: 'tool-result',
        call: { argsRaw: JSON.stringify({ title: 'Fetch docs', kind: 'fetch' }) },
        content: [{ type: 'text', text: 'body' }],
        meta: { acp: { title: 'Fetch docs', kind: 'fetch', web: { mode: 'fetch', url: 'https://example.com', statusCode: 200 } } },
      },
    }) as { type: unknown }
    expect(fetchView.type).toBe('native-fetch')
  })

  it('falls back to lightweight semantic cards when native slots are absent or fail inside ErrorBoundary', () => {
    const { card } = makeHarness()
    const fallback = card({
      sessionId: 's1',
      callId: 'c_missing',
      block: {
        kind: 'tool-result',
        call: { argsRaw: JSON.stringify({ title: 'Run ls', kind: 'execute' }) },
        content: [{ type: 'text', text: 'a.txt' }],
        meta: { acp: { title: 'Run ls', kind: 'execute', terminal: { command: 'ls -la', exitCode: 0 } } },
      },
    }) as { type: string; props: Record<string, unknown> }
    expect(fallback.type).toBe('details')
    expect(fallback.props['data-acp-tool-fallback']).toBe('terminal')

    class FakeComponent {
      props: Record<string, unknown>
      state: Record<string, unknown> = {}
      constructor(props: Record<string, unknown>) { this.props = props }
    }
    const reactWithClass = {
      createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({ type, props: props ?? {}, children }),
      Component: FakeComponent as never,
    }
    const Boundary = createErrorBoundaryClass(reactWithClass)!
    const wrapped = renderWithErrorBoundary(
      reactWithClass,
      () => 'ok',
      { callId: 'c_err' },
      () => ({ fallback: true }),
      'c_err',
    ) as { type: unknown; props: Record<string, unknown> }
    expect(wrapped.type).toBe(Boundary)
    const errState = Boundary.getDerivedStateFromError?.(new Error('native crash')) ?? {}
    const inst = new Boundary(wrapped.props)
    inst.state = { ...inst.state, ...errState }
    expect(inst.render()).toEqual({ fallback: true })
  })
})
