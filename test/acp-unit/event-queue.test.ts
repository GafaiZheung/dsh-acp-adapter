import { describe, expect, it, vi } from 'vitest'
import { AcpEventQueue } from '../../src/acp/event-queue'
import type { AcpEvent } from '../../src/acp/types'

describe('AcpEventQueue', () => {
  it('coalesces consecutive text chunks', async () => {
    const queue = new AcpEventQueue()
    queue.push({ type: 'text', text: 'a' })
    queue.push({ type: 'text', text: 'b' })
    queue.push({ type: 'thought', text: 'c' })
    await expect(queue.next()).resolves.toEqual({ type: 'text', text: 'ab' })
    await expect(queue.next()).resolves.toEqual({ type: 'thought', text: 'c' })
  })

  it('delivers control-plane events ahead of a data backlog', async () => {
    const queue = new AcpEventQueue({ maxItems: 1_000 })
    for (let index = 0; index < 600; index += 1) queue.push({ type: 'text', text: 'x' })
    queue.push({ type: 'tool-update', callId: 'call_1', status: 'completed', text: 'done' })
    await expect(queue.next()).resolves.toMatchObject({ type: 'tool-update', callId: 'call_1' })
    const next = await queue.next()
    expect(next.type).toBe('text')
  })

  it('keeps text that arrived before done ahead of the terminal event', async () => {
    const queue = new AcpEventQueue()
    queue.push({ type: 'text', text: 'visible' })
    queue.push({ type: 'done', stopReason: 'end_turn' })
    await expect(queue.next()).resolves.toEqual({ type: 'text', text: 'visible' })
    await expect(queue.next()).resolves.toEqual({ type: 'done', stopReason: 'end_turn' })
  })

  it('raises then lowers the watermark around the item limit', async () => {
    const high = vi.fn()
    const low = vi.fn()
    const queue = new AcpEventQueue({ maxItems: 4, lowWatermark: 1, onHighWatermark: high, onLowWatermark: low })
    // Alternate kinds so tail coalescing cannot collapse the four items.
    queue.push({ type: 'text', text: '0' })
    queue.push({ type: 'thought', text: '1' })
    queue.push({ type: 'text', text: '2' })
    queue.push({ type: 'thought', text: '3' })
    expect(high).toHaveBeenCalledTimes(1)
    await queue.next()
    await queue.next()
    await queue.next()
    expect(low).toHaveBeenCalledTimes(1)
  })

  it('never counts control events against the data watermark', () => {
    const high = vi.fn()
    const queue = new AcpEventQueue({ maxItems: 2, onHighWatermark: high })
    for (let index = 0; index < 50; index += 1) {
      queue.push({ type: 'tool-update', callId: `c${String(index)}`, status: 'in_progress' })
    }
    expect(high).not.toHaveBeenCalled()
    expect(queue.size).toBe(0)
  })

  it('fails with ACP_OUTPUT_OVERFLOW past the hard byte cap', async () => {
    const queue = new AcpEventQueue({ maxBytes: 32, maxItems: 10_000 })
    expect(() => {
      queue.push({ type: 'text', text: 'x'.repeat(64) })
    }).toThrowError(/more than 32 bytes/)
    await expect(queue.next()).rejects.toMatchObject({ code: 'ACP_OUTPUT_OVERFLOW' })
  })

  it('rejects a waiting reader on abort', async () => {
    const queue = new AcpEventQueue()
    const controller = new AbortController()
    const pending = queue.next(controller.signal)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('rejects waiting and future readers after fail()', async () => {
    const queue = new AcpEventQueue()
    const pending = queue.next()
    const failure = new Error('boom')
    queue.fail(failure)
    await expect(pending).rejects.toBe(failure)
    await expect(queue.next()).rejects.toBe(failure)
  })

  it('drains buffered data then reports closed after close()', async () => {
    const queue = new AcpEventQueue()
    queue.push({ type: 'plan', entries: [] })
    queue.close()
    await expect(queue.next()).resolves.toMatchObject({ type: 'plan' })
    await expect(queue.next()).rejects.toMatchObject({ code: 'ACP_CLOSED' })
  })

  it('delivers an event pushed after a reader is already waiting', async () => {
    const queue = new AcpEventQueue()
    const pending = queue.next()
    queue.push({ type: 'text', text: 'hello' } as AcpEvent)
    await expect(pending).resolves.toEqual({ type: 'text', text: 'hello' })
  })
})
