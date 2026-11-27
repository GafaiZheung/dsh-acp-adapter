import { describe, expect, it, vi } from 'vitest'
import { AcpNormalizer, extractContentText } from '../../src/acp/normalizer'
import { ToolCallTracker } from '../../src/acp/tool-tracker'
import type { AcpEvent } from '../../src/acp/types'

function normalizer(events: AcpEvent[] = [], onSessionInfo?: (sessionId: string, title: string) => void) {
  const tracker = new ToolCallTracker({ promptSeq: 1, emit: event => events.push(event) })
  const instance = new AcpNormalizer({
    emit: event => events.push(event),
    tracker,
    ...onSessionInfo === undefined ? {} : { onSessionInfo },
  })
  return { instance, events, tracker }
}

function envelope(update: Record<string, unknown>): Record<string, unknown> {
  return { sessionId: 's1', update }
}

describe('AcpNormalizer', () => {
  it('maps agent text and thought chunks', () => {
    const { instance, events } = normalizer()
    instance.handleUpdate(envelope({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello' } }))
    instance.handleUpdate(envelope({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking' } }))
    expect(events).toEqual([
      { type: 'text', text: 'Hello' },
      { type: 'thought', text: 'Thinking' },
    ])
  })

  it('renders resource links and omits media content', () => {
    const { instance, events } = normalizer()
    instance.handleUpdate(envelope({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'resource_link', name: 'notes.txt', uri: 'file:///tmp/notes.txt' },
    }))
    instance.handleUpdate(envelope({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'image', mimeType: 'image/png', data: 'xxx' },
    }))
    expect(events[0]).toEqual({ type: 'text', text: '[resource: notes.txt (file:///tmp/notes.txt)]' })
    expect(events[1]).toEqual({ type: 'text', text: '[image content omitted in v1]' })
  })

  it('routes tool updates through the tracker', () => {
    const { instance, events } = normalizer()
    instance.handleUpdate(envelope({ sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'Do', status: 'pending' }))
    instance.handleUpdate(envelope({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed' }))
    expect(events.map(event => event.type)).toEqual(['tool-start', 'tool-update'])
  })

  it('emits plan events and records the entries', () => {
    const { instance, events } = normalizer()
    const entries = [{ content: 'step', status: 'pending' }]
    instance.handleUpdate(envelope({ sessionUpdate: 'plan', entries }))
    expect(events).toEqual([{ type: 'plan', entries }])
    expect(instance.lastPlanEntries).toEqual(entries)
  })

  it('reports context occupancy without emitting step usage', () => {
    const events: AcpEvent[] = []
    const emit = (event: AcpEvent) => events.push(event)
    const onContextUsage = vi.fn()
    const instance = new AcpNormalizer({ emit, tracker: new ToolCallTracker({ promptSeq: 1, emit }), onContextUsage })
    instance.handleUpdate(envelope({ sessionUpdate: 'usage_update', used: 10, size: 100 }))
    instance.handleUpdate(envelope({ sessionUpdate: 'usage_update', used: 10, size: 0 }))
    instance.handleUpdate(envelope({ sessionUpdate: 'usage_update', used: -1, size: 100 }))
    expect(onContextUsage).toHaveBeenCalledExactlyOnceWith('s1', { used: 10, size: 100 })
    expect(events).toEqual([])
  })

  it('reports session_info_update titles even while replay is suppressed', () => {
    const titles: Array<{ sessionId: string; title: string }> = []
    const { instance, events } = normalizer([], (sessionId, title) => titles.push({ sessionId, title }))
    instance.setReplaySuppression(true)
    instance.handleUpdate(envelope({ sessionUpdate: 'session_info_update', title: 'Loaded title' }))
    instance.handleUpdate(envelope({ sessionUpdate: 'session_info_update', title: '  ' }))
    instance.handleUpdate(envelope({ sessionUpdate: 'session_info_update', title: null }))
    instance.handleUpdate(envelope({ sessionUpdate: 'session_info_update', title: 'Live title' }))
    expect(titles).toEqual([
      { sessionId: 's1', title: 'Loaded title' },
      { sessionId: 's1', title: 'Live title' },
    ])
    expect(events).toEqual([])
  })

  it('ignores unknown and forward-compatible updates without throwing', () => {
    const { instance, events } = normalizer()
    const debug = vi.fn()
    void debug
    expect(() => instance.handleUpdate(envelope({ sessionUpdate: 'brand_new_update', whatever: 1 }))).not.toThrow()
    expect(events).toEqual([])
  })

  it('suppresses replayed transcript updates during session load', () => {
    const { instance, events } = normalizer()
    instance.setReplaySuppression(true)
    instance.handleUpdate(envelope({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replayed' } }))
    expect(events).toEqual([])
    instance.setReplaySuppression(false)
    instance.handleUpdate(envelope({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'live' } }))
    expect(events).toEqual([{ type: 'text', text: 'live' }])
  })

  it('raises a protocol error on a malformed envelope', () => {
    const { instance } = normalizer()
    expect(() => instance.handleUpdate({ update: {} })).toThrowError(/protocol error/)
  })

  it('ignores user echo chunks', () => {
    const { instance, events } = normalizer()
    instance.handleUpdate(envelope({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'echo' } }))
    expect(events).toEqual([])
  })

  it('extractContentText handles text, arrays, resource and embedded resources', () => {
    expect(extractContentText({ type: 'text', text: 'hi' })).toBe('hi')
    expect(extractContentText([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }])).toBe('ab')
    expect(extractContentText({ type: 'resource', resource: { uri: 'x', text: 'inline' } })).toBe('inline')
    expect(extractContentText({ type: 'resource', resource: { uri: 'x', blob: 'abc' } })).toBe('[binary resource: x]')
    expect(extractContentText(undefined)).toBe('')
  })
})
