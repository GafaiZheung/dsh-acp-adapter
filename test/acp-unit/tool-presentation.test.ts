import { describe, expect, it } from 'vitest'
import { MAX_DIFF_FILES, STRUCTURED_DIFF_LIMIT, ToolCallTracker } from '../../src/acp/tool-tracker'
import type { AcpEvent } from '../../src/acp/types'
import { extractKindMetadata, inferToolKind } from '../../src/shared/tool-presentation'
import { createAcpTool } from '../../src/tools'

describe('shared tool presentation & ToolCallTracker', () => {
  it('infers semantic kinds when backends omit kind or send generic other', () => {
    expect(inferToolKind({ title: 'Tool', rawInput: { command: 'ls -la', cwd: '/tmp' } })).toBe('execute')
    expect(inferToolKind({ title: 'Modify file', rawInput: { file_path: 'a.ts', old_string: 'x', new_string: 'y' } })).toBe('edit')
    expect(inferToolKind({ title: 'Fetch page', rawInput: { url: 'https://example.com' } })).toBe('fetch')
    expect(inferToolKind({ title: 'Find files', rawInput: { pattern: '*.ts', path: 'src' } })).toBe('search')
    expect(inferToolKind({ title: 'Run schedule', rawInput: { DurationSeconds: 900, Prompt: 'Check build' } })).toBe('other')
    expect(inferToolKind({ title: 'Run schedule' })).toBe('other')
    expect(extractKindMetadata({ kind: inferToolKind({ title: 'Run schedule' }), title: 'Run schedule' }).terminal).toBeUndefined()
  })

  it('extracts structured diffs, locations, and enforces diff count & byte caps', () => {
    const events: AcpEvent[] = []
    const tracker = new ToolCallTracker({ promptSeq: 1, emit: e => events.push(e) })
    const diffs = Array.from({ length: MAX_DIFF_FILES + 2 }, (_, i) => ({
      type: 'diff',
      path: `file_${i}.ts`,
      oldText: 'old',
      newText: 'x'.repeat(STRUCTURED_DIFF_LIMIT / 4),
    }))
    tracker.handleToolCall({
      toolCallId: 'c1',
      title: 'Apply edits',
      kind: 'edit',
      rawInput: { file_path: 'file_0.ts' },
      locations: [{ path: 'file_0.ts', line: 12 }],
    })
    tracker.handleToolCallUpdate({
      toolCallId: 'c1',
      status: 'completed',
      content: diffs,
    })
    const completed = events.find(e => e.type === 'tool-update' && e.status === 'completed') as Extract<AcpEvent, { type: 'tool-update' }>
    expect(completed.details?.kind).toBe('edit')
    expect(completed.details?.locations).toContainEqual({ path: 'file_0.ts', line: 12 })
    expect((completed.details?.diffs?.length ?? 0)).toBeLessThanOrEqual(4)
  })

  it('presents terminal, diff, search, and web views cleanly while preserving fallback behavior', () => {
    const tool = createAcpTool({ completeTool: async () => ({ text: 'ok' }) })
    expect(tool.isConcurrencySafe?.({ title: 'Run', kind: 'read' })).toBe(true)

    expect(tool.presentCall?.({
      title: 'Run tests',
      kind: 'execute',
      input: JSON.stringify({ command: 'npm test', cwd: '/repo', description: 'Run suite' }),
    })).toEqual({
      card: 'terminal',
      title: 'npm test',
      cwd: '/repo',
      description: 'Run suite',
    })

    expect(tool.presentResult?.({ title: 'Edit app', kind: 'edit' }, {
      isError: false,
      content: [{ type: 'text', text: 'edited' }],
      meta: { acp: { title: 'Edit app', kind: 'edit', diffs: [{ path: 'a.ts', oldText: '1', newText: '2' }] } },
    })).toEqual({
      card: 'diff',
      title: 'Edit app',
      diffs: [{ path: 'a.ts', oldText: '1', newText: '2' }],
    })

    const webMeta = extractKindMetadata({ kind: 'fetch', title: 'Fetch', rawInput: { url: 'https://example.com' }, rawOutput: { statusCode: 200 } })
    expect(webMeta.web).toEqual({ mode: 'fetch', url: 'https://example.com', statusCode: 200 })
  })
})
