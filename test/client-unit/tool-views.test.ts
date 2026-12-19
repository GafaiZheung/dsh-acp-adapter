import { describe, expect, it } from 'vitest'
import { createToolCard } from '../../src/client/tool-card'
import { createArgsView } from '../../src/client/tool-views/registry'
import { createErrorBoundaryClass, renderWithErrorBoundary } from '../../src/client/host-compat/error-boundary'
import type { ClientContextLike } from '../../src/client/index'

interface FakeToolArgs {
  isSealed: boolean
  invalid: boolean
  closed(): boolean
  keys(): string[]
  has(k: string): boolean
  complete(k: string): boolean
  text(k: string): string | undefined
  textPrefix(k: string, maxLength: number): string | undefined
  stringLength(k: string): number | undefined
  stringExceeds(k: string, maxLength: number): boolean
  value(k: string): unknown
}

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
  it('provides the full DSH ToolArgs (PartialArguments) interface on adapted blocks', () => {
    const view = createArgsView({ command: 'pnpm test', description: 'Run suite', timeoutMs: 5000 }) as unknown as FakeToolArgs
    expect(view.isSealed).toBe(true)
    expect(view.invalid).toBe(false)
    expect(view.closed()).toBe(true)
    expect(view.keys()).toEqual(['command', 'description', 'timeoutMs'])
    expect(view.has('command')).toBe(true)
    expect(view.complete('command')).toBe(true)
    expect(view.text('command')).toBe('pnpm test')
    expect(view.textPrefix('command', 4)).toBe('pnpm')
    expect(view.stringLength('command')).toBe(9)
    expect(view.stringExceeds('command', 4)).toBe(true)
    expect(view.stringExceeds('command', 20)).toBe(false)
    expect(view.text('timeoutMs')).toBeUndefined()
    expect(view.value('timeoutMs')).toBe(5000)
    expect(view.value('command')).toBeUndefined()
  })

  it('routes running and settled execute, edit, read, search, and fetch calls with exact DSH block contracts', () => {
    const { card } = makeHarness({
      bash: { component: 'native-bash' },
      apply_patch: { component: 'native-patch' },
      read: { component: 'native-read' },
      glob: { component: 'native-glob' },
      grep: { component: 'native-grep' },
      web_fetch: { component: 'native-fetch' },
      get_goal: { component: 'native-generic' },
    })

    // Running bash tool call (the exact path that previously threw args.text is not a function in BashRow).
    const runningBash = card({
      sessionId: 's1',
      callId: 'c_run_bash',
      block: {
        name: 'acp_tool',
        phase: 'start',
        argsRaw: JSON.stringify({ title: './node_modules/.bin/tsc --noEmit', kind: 'execute' }),
      },
    }) as { type: unknown; props: Record<string, unknown> }
    expect(runningBash.type).toBe('native-bash')
    const runningBashBlock = runningBash.props['block'] as { name: string; argsRaw: string; args: FakeToolArgs }
    expect(runningBashBlock.name).toBe('bash')
    expect(runningBashBlock.args.text('command')).toBe('./node_modules/.bin/tsc --noEmit')
    expect(runningBashBlock.args.text('description')).toBe('./node_modules/.bin/tsc --noEmit')

    // Settled bash tool call exposes top-level block.args AND call.name = 'bash'.
    const bash = card({
      sessionId: 's1',
      callId: 'c1',
      block: {
        kind: 'tool-result',
        call: { name: 'acp_tool', argsRaw: JSON.stringify({ title: 'Run tests', kind: 'execute', input: '{"command":"npm test","cwd":"/work"}' }) },
        content: [{ type: 'text', text: 'passed' }],
        meta: { acp: { title: 'Run tests', kind: 'execute', terminal: { command: 'npm test', cwd: '/work', exitCode: 0 } } },
      },
    }) as { type: unknown; props: Record<string, unknown> }
    expect(bash.type).toBe('native-bash')
    const bashBlock = bash.props['block'] as { call: { name: string; argsRaw: string }; args: FakeToolArgs; content: { text: string }[] }
    expect(bashBlock.call.name).toBe('bash')
    expect(bashBlock.call.argsRaw).toContain('"command":"npm test"')
    expect(bashBlock.args.text('description')).toBe('Run tests')
    expect(bashBlock.content[0]?.text).toContain('[exit code: 0]')

    // Settled diff falls back to apply_patch with valid dsh-fs-patch input when edit/write slots are absent.
    const patch = card({
      sessionId: 's1',
      callId: 'c2',
      block: {
        kind: 'tool-result',
        call: { name: 'acp_tool', argsRaw: JSON.stringify({ title: 'Edit foo.ts', kind: 'edit' }) },
        content: [],
        meta: { acp: { title: 'Edit foo.ts', kind: 'edit', diffs: [{ path: 'foo.ts', oldText: 'a', newText: 'b' }] } },
      },
    }) as { type: unknown; props: Record<string, unknown> }
    expect(patch.type).toBe('native-patch')
    const patchBlock = patch.props['block'] as { call: { name: string }; args: FakeToolArgs; meta: { diffs: unknown[] } }
    expect(patchBlock.call.name).toBe('apply_patch')
    expect(patchBlock.args.text('input')).toContain('*** Begin Patch')
    expect(patchBlock.args.text('input')).toContain('*** Update File: foo.ts')
    expect(patchBlock.meta.diffs).toHaveLength(1)

    // Running read with Antigravity "File <path>" title extracts the path and routes to native ReadRow.
    const runningRead = card({
      sessionId: 's1',
      callId: 'c_run_read',
      block: {
        name: 'acp_tool',
        phase: 'start',
        argsRaw: JSON.stringify({ title: 'File src/client/index.ts', kind: 'read' }),
      },
    }) as { type: unknown; props: Record<string, unknown> }
    expect(runningRead.type).toBe('native-read')
    const runningReadBlock = runningRead.props['block'] as { name: string; args: FakeToolArgs }
    expect(runningReadBlock.name).toBe('read')
    expect(runningReadBlock.args.text('file_path')).toBe('src/client/index.ts')

    // Settled read call.
    const read = card({
      sessionId: 's1',
      callId: 'c3',
      block: {
        kind: 'tool-result',
        call: { name: 'acp_tool', argsRaw: JSON.stringify({ title: 'Read foo.ts', kind: 'read' }) },
        content: [{ type: 'text', text: 'line1\nline2' }],
        meta: { acp: { title: 'Read foo.ts', kind: 'read', read: { path: 'src/foo.ts', offset: 10, lang: 'ts' } } },
      },
    }) as { type: unknown; props: Record<string, unknown> }
    expect(read.type).toBe('native-read')
    const readBlock = read.props['block'] as { call: { name: string }; args: FakeToolArgs; content: { text: string }[] }
    expect(readBlock.call.name).toBe('read')
    expect(readBlock.args.text('file_path')).toBe('src/foo.ts')
    expect(readBlock.content[0]?.text).toContain('<path>src/foo.ts</path>')

    // Settled fetch call.
    const fetchView = card({
      sessionId: 's1',
      callId: 'c4',
      block: {
        kind: 'tool-result',
        call: { name: 'acp_tool', argsRaw: JSON.stringify({ title: 'Fetch docs', kind: 'fetch' }) },
        content: [{ type: 'text', text: 'body' }],
        meta: { acp: { title: 'Fetch docs', kind: 'fetch', web: { mode: 'fetch', url: 'https://example.com', statusCode: 200 } } },
      },
    }) as { type: unknown; props: Record<string, unknown> }
    expect(fetchView.type).toBe('native-fetch')
    expect((fetchView.props['block'] as { call: { name: string } }).call.name).toBe('web_fetch')
  })

  it('routes single-file edit/write natively when edit and write slots are registered', () => {
    const { card } = makeHarness({
      edit: { component: 'native-edit' },
      write: { component: 'native-write' },
      apply_patch: { component: 'native-patch' },
    })

    const singleEdit = card({
      sessionId: 's1',
      callId: 'c_edit',
      block: {
        kind: 'tool-result',
        call: { name: 'acp_tool', argsRaw: JSON.stringify({ title: 'Edit foo.ts', kind: 'edit' }) },
        content: [],
        meta: { acp: { title: 'Edit foo.ts', kind: 'edit', diffs: [{ path: 'foo.ts', oldText: 'old', newText: 'new' }] } },
      },
    }) as { type: unknown; props: Record<string, unknown> }
    expect(singleEdit.type).toBe('native-edit')
    const editBlock = singleEdit.props['block'] as { call: { name: string }; args: FakeToolArgs }
    expect(editBlock.call.name).toBe('edit')
    expect(editBlock.args.text('file_path')).toBe('foo.ts')

    const singleWrite = card({
      sessionId: 's1',
      callId: 'c_write',
      block: {
        kind: 'tool-result',
        call: { name: 'acp_tool', argsRaw: JSON.stringify({ title: 'Create bar.ts', kind: 'edit' }) },
        content: [],
        meta: { acp: { title: 'Create bar.ts', kind: 'edit', diffs: [{ path: 'bar.ts', oldText: null, newText: 'export {}' }] } },
      },
    }) as { type: unknown; props: Record<string, unknown> }
    expect(singleWrite.type).toBe('native-write')
    const writeBlock = singleWrite.props['block'] as { call: { name: string }; args: FakeToolArgs }
    expect(writeBlock.call.name).toBe('write')
    expect(writeBlock.args.text('file_path')).toBe('bar.ts')

    // Antigravity "Run schedule" must NOT be misrouted to native bash with synthetic `{ command: "schedule" }`.
    const { card: cardWithBash } = makeHarness({
      bash: { component: 'native-bash' },
      get_goal: { component: 'native-generic' },
    })
    const scheduleCard = cardWithBash({
      sessionId: 's1',
      callId: 'c_schedule',
      block: {
        kind: 'tool-result',
        call: {
          name: 'acp_tool',
          argsRaw: JSON.stringify({
            title: 'Run schedule',
            input: JSON.stringify({ DurationSeconds: 900, Prompt: 'Check deployment' }),
          }),
        },
        content: [{ type: 'text', text: 'scheduled' }],
      },
    }) as { type: unknown; props: Record<string, unknown> }
    expect(scheduleCard.type).toBe('native-generic')
  })

  it('routes 3-state update_steps to native todo_write and renders 5-state steps and manage_task with compact fallback cards', () => {
    const { card } = makeHarness({
      todo_write: { component: 'native-todo' },
      get_goal: { component: 'native-generic' },
    })

    const nativeSteps = card({
      sessionId: 's1',
      callId: 'c_steps_3',
      block: {
        kind: 'tool-result',
        call: {
          name: 'acp_tool',
          argsRaw: JSON.stringify({
            title: 'update_steps',
            kind: 'other',
            input: JSON.stringify({
              steps: [
                { title: 'Inspect', status: 'done' },
                { title: 'Edit', status: 'in_progress' },
              ],
            }),
          }),
        },
        content: [{ type: 'text', text: '- [x] Inspect\n- [/] Edit' }],
      },
    }) as { type: unknown; props: Record<string, unknown> }
    expect(nativeSteps.type).toBe('native-todo')
    const todoBlock = nativeSteps.props['block'] as { call: { name: string }; args: FakeToolArgs }
    expect(todoBlock.call.name).toBe('todo_write')
    expect(todoBlock.args.value('todos')).toEqual([
      { content: 'Inspect', status: 'completed' },
      { content: 'Edit', status: 'in_progress' },
    ])

    const fiveStateSteps = card({
      sessionId: 's1',
      callId: 'c_steps_5',
      block: {
        kind: 'tool-result',
        call: {
          name: 'acp_tool',
          argsRaw: JSON.stringify({
            title: 'update_steps',
            kind: 'other',
            input: JSON.stringify({
              steps: [
                { title: 'Inspect', status: 'done' },
                { title: 'Skip', status: 'skipped' },
                { title: 'Build', status: 'failed' },
              ],
            }),
          }),
        },
        content: [{ type: 'text', text: '- [x] Inspect\n- [-] Skip\n- [!] Build' }],
      },
    }) as { type: unknown; props: Record<string, unknown> }
    expect(fiveStateSteps.props['data-acp-tool-fallback']).toBe('plan')
    expect(JSON.stringify(fiveStateSteps)).toContain('Steps 1/3 (1 failed, 1 skipped) · Build')

    const finishedWithSkip = card({
      sessionId: 's1',
      callId: 'c_steps_skip_done',
      block: {
        kind: 'tool-result',
        call: {
          name: 'acp_tool',
          argsRaw: JSON.stringify({
            title: 'update_steps',
            kind: 'other',
            input: JSON.stringify({
              steps: [
                { title: 'Inspect', status: 'done' },
                { title: 'Optional check', status: 'skipped' },
              ],
            }),
          }),
        },
        content: [{ type: 'text', text: '- [x] Inspect\n- [-] Optional check' }],
      },
    }) as { type: unknown; props: Record<string, unknown> }
    expect(finishedWithSkip.props['data-acp-tool-fallback']).toBe('plan')
    expect(JSON.stringify(finishedWithSkip)).toContain('Steps 1/2 (1 skipped) · done')

    const manageCard = card({
      sessionId: 's1',
      callId: 'c_manage',
      block: {
        kind: 'tool-result',
        call: {
          name: 'acp_tool',
          argsRaw: JSON.stringify({
            title: 'manage_task',
            kind: 'other',
            input: JSON.stringify({ Action: 'kill', TaskId: 'conv/task-42' }),
          }),
        },
        content: [{ type: 'text', text: 'Task "conv/task-42" cancelled.' }],
      },
    }) as { type: unknown; props: Record<string, unknown> }
    expect(manageCard.props['data-acp-tool-fallback']).toBe('task')
    expect(JSON.stringify(manageCard)).toContain('Manage task · kill task-42')

    const { card: fallbackOnlyCard } = makeHarness({})
    const bgTerm = fallbackOnlyCard({
      sessionId: 's1',
      callId: 'c_bg',
      block: {
        kind: 'tool-result',
        call: {
          name: 'acp_tool',
          argsRaw: JSON.stringify({
            title: 'run_command',
            kind: 'execute',
            input: JSON.stringify({ CommandLine: 'npm run dev', toolSummary: 'Dev server' }),
          }),
        },
        content: [{ type: 'text', text: 'Tool is running as a background task with task id: conv/task-42' }],
      },
    }) as { type: unknown; props: Record<string, unknown> }
    expect(bgTerm.props['data-acp-tool-fallback']).toBe('terminal')
    expect(JSON.stringify(bgTerm)).toContain('bg: task-42')
  })

  it('wraps React.memo components inside ErrorBoundary and falls back cleanly on missing slots or errors', () => {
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

    // Plain function component gets wrapped in Boundary.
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

    // React.memo exotic object component (like DSH's BashRow) MUST ALSO be wrapped in Boundary.
    const memoComponent = { $$typeof: Symbol.for('react.memo'), type: () => 'memo-ok' }
    const wrappedMemo = renderWithErrorBoundary(
      reactWithClass,
      memoComponent,
      { callId: 'c_memo' },
      () => ({ fallback: 'memo-fallback' }),
      'c_memo',
    ) as { type: unknown; props: Record<string, unknown> }
    expect(wrappedMemo.type).toBe(Boundary)
  })
})
