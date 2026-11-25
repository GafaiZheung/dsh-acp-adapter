import { describe, expect, it, vi } from 'vitest'
import { ToolCallTracker, boundedRawInput, renderToolContent, truncateUtf8 } from '../../src/acp/tool-tracker'
import type { AcpEvent } from '../../src/acp/types'

function tracker() {
  const events: AcpEvent[] = []
  const instance = new ToolCallTracker({ promptSeq: 3, emit: event => events.push(event) })
  return { instance, events }
}

describe('ToolCallTracker', () => {
  it('emits tool-start then a completed tool-update', () => {
    const { instance, events } = tracker()
    instance.handleToolCall({ toolCallId: 'call_1', title: 'Read file', kind: 'execute' })
    instance.handleToolCallUpdate({
      toolCallId: 'call_1',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'file content' } }],
    })
    expect(events[0]).toMatchObject({ type: 'tool-start', callId: 'call_1', title: 'Read file', kind: 'execute' })
    expect(events[1]).toMatchObject({ type: 'tool-update', callId: 'call_1', status: 'completed', text: 'file content' })
  })

  it('emits both events for a tool_call that is already terminal', () => {
    const { instance, events } = tracker()
    instance.handleToolCall({
      toolCallId: 'call_instant',
      title: 'Instant',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'immediate result' } }],
    })
    expect(events.map(event => event.type)).toEqual(['tool-start', 'tool-update'])
    expect(events[1]).toMatchObject({ status: 'completed', text: 'immediate result' })
  })

  it('upserts a missing tool-start for an update-first call', () => {
    const { instance, events } = tracker()
    instance.handleToolCallUpdate({ toolCallId: 'call_up', status: 'in_progress', title: 'Upsert tool' })
    instance.handleToolCallUpdate({ toolCallId: 'call_up', status: 'completed' })
    expect(events[0]).toMatchObject({ type: 'tool-start', callId: 'call_up', title: 'Upsert tool' })
    expect(events.at(-1)).toMatchObject({ type: 'tool-update', status: 'completed' })
  })

  it('synthesizes a deterministic call id when the backend omits one', () => {
    const { instance, events } = tracker()
    instance.handleToolCall({ title: 'No id' })
    expect(events[0]).toMatchObject({ type: 'tool-start', callId: 'acp_call_3_1' })
  })

  it('renders diff blocks with path headers', () => {
    const text = renderToolContent([
      { type: 'diff', path: 'src/example.ts', oldText: 'const a = 1', newText: 'const a = 2' },
    ], 64 * 1024)
    expect(text).toContain('--- src/example.ts')
    expect(text).toContain('+++ src/example.ts')
    expect(text).toContain('-const a = 1')
    expect(text).toContain('+const a = 2')
  })

  it('truncates raw input to 16 KiB', () => {
    const { instance, events } = tracker()
    instance.handleToolCall({ toolCallId: 'big', title: 'Big', rawInput: { blob: 'x'.repeat(32 * 1024) } })
    const raw = events[0]
    if (raw === undefined || raw.type !== 'tool-start') throw new Error('expected a tool-start event')
    expect(typeof raw.rawInput).toBe('string')
    expect(Buffer.byteLength(String(raw.rawInput), 'utf8')).toBeLessThanOrEqual(16 * 1024 + 64)
    expect(String(raw.rawInput)).toContain('[truncated:')
  })

  it('truncates result text to 64 KiB', () => {
    const { instance, events } = tracker()
    instance.handleToolCall({ toolCallId: 'big', title: 'Big' })
    instance.handleToolCallUpdate({
      toolCallId: 'big',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'y'.repeat(128 * 1024) } }],
    })
    const update = events.at(-1)
    expect(update?.type).toBe('tool-update')
    if (update?.type !== 'tool-update') return
    expect(Buffer.byteLength(update.text ?? '', 'utf8')).toBeLessThanOrEqual(64 * 1024 + 64)
  })

  it('settles unclosed calls on demand without hanging', () => {
    const { instance, events } = tracker()
    instance.handleToolCall({ toolCallId: 'a', title: 'A' })
    instance.handleToolCallUpdate({ toolCallId: 'a', status: 'in_progress' })
    instance.handleToolCall({ toolCallId: 'b', title: 'B' })
    expect(instance.openCallIds()).toEqual(['a', 'b'])
    instance.settleAll('completed')
    expect(instance.openCallIds()).toEqual([])
    expect(events.filter(event => event.type === 'tool-update').length).toBe(2)
  })

  it('ignores late updates for settled calls', () => {
    const { instance, events } = tracker()
    instance.handleToolCall({ toolCallId: 'a', title: 'A' })
    instance.handleToolCallUpdate({ toolCallId: 'a', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'one' } }] })
    const count = events.length
    instance.handleToolCallUpdate({ toolCallId: 'a', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'two' } }] })
    expect(events.length).toBe(count)
  })

  it('serializes circular and bigint raw input safely', () => {
    const circular: Record<string, unknown> = { name: 'loop' }
    circular['self'] = circular
    expect(boundedRawInput(circular)).toContain('[circular]')
    expect(boundedRawInput({ value: 10n })).toContain('10n')
  })

  it('truncateUtf8 never splits a multi-byte code point', () => {
    const text = '你好世界'
    const truncated = truncateUtf8(text, 7)
    expect(truncated).toContain('你')
    expect(() => Buffer.from(truncated, 'utf8').toString('utf8')).not.toThrow()
  })

  it('does not emit duplicate terminal updates after settleAll', () => {
    const { instance, events } = tracker()
    instance.handleToolCall({ toolCallId: 'a', title: 'A' })
    instance.settleAll('cancelled')
    const count = events.length
    instance.settleAll('cancelled')
    expect(events.length).toBe(count)
  })

  it('logs but tolerates unknown status values', () => {
    const warn = vi.fn()
    const events: AcpEvent[] = []
    const instance = new ToolCallTracker({ promptSeq: 1, emit: event => events.push(event), logger: { debug: () => {}, warn, error: () => {} } })
    instance.handleToolCall({ toolCallId: 'a', title: 'A' })
    instance.handleToolCallUpdate({ toolCallId: 'a', status: 'teleported' })
    expect(events.at(-1)).toMatchObject({ type: 'tool-start' })
  })
})
