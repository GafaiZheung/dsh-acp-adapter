import { describe, expect, it, vi } from 'vitest'
import { JsonRpcPeer, JsonRpcRemoteError, MethodNotSupportedError } from '../../src/acp/jsonrpc'
import { AcpError } from '../../src/acp/errors'

interface Harness {
  peer: JsonRpcPeer
  sent: Record<string, unknown>[]
}

function harness(overrides: Partial<ConstructorParameters<typeof JsonRpcPeer>[0]> = {}): Harness {
  const sent: Record<string, unknown>[] = []
  const peer = new JsonRpcPeer({
    label: 'test',
    send: message => sent.push(message as Record<string, unknown>),
    onRequest: () => { throw new MethodNotSupportedError('unknown') },
    onNotification: () => {},
    ...overrides,
  })
  return { peer, sent }
}

describe('JsonRpcPeer', () => {
  it('correlates concurrent request responses by id', async () => {
    const { peer, sent } = harness()
    const first = peer.request('a', { n: 1 })
    const second = peer.request('b', { n: 2 })
    expect(sent.map(message => message['id'])).toEqual([1, 2])
    peer.handleMessage({ jsonrpc: '2.0', id: 2, result: { value: 'b' } })
    peer.handleMessage({ jsonrpc: '2.0', id: 1, result: { value: 'a' } })
    await expect(first).resolves.toEqual({ value: 'a' })
    await expect(second).resolves.toEqual({ value: 'b' })
  })

  it('rejects on timeout with the requested code', async () => {
    const { peer } = harness()
    await expect(peer.request('slow', {}, { timeoutMs: 20, timeoutCode: 'ACP_START_TIMEOUT' }))
      .rejects.toMatchObject({ code: 'ACP_START_TIMEOUT' })
  })

  it('rejects on abort', async () => {
    const { peer } = harness()
    const controller = new AbortController()
    const promise = peer.request('slow', {}, { signal: controller.signal })
    controller.abort()
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('maps JSON-RPC error responses to JsonRpcRemoteError', async () => {
    const { peer } = harness()
    const promise = peer.request('session/new', {})
    peer.handleMessage({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'Authentication required' } })
    await expect(promise).rejects.toBeInstanceOf(JsonRpcRemoteError)
    await expect(promise).rejects.toMatchObject({ code: -32000 })
  })

  it('answers reverse requests and rejects unknown methods with -32601', async () => {
    const { peer, sent } = harness({
      onRequest: (method) => {
        if (method === 'session/request_permission') return Promise.resolve({ outcome: { outcome: 'cancelled' } })
        throw new MethodNotSupportedError(method)
      },
    })
    peer.handleMessage({ jsonrpc: '2.0', id: 'perm_1', method: 'session/request_permission', params: {} })
    peer.handleMessage({ jsonrpc: '2.0', id: 'fs_1', method: 'fs/read_text_file', params: {} })
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    const byId = new Map(sent.map(message => [message['id'], message]))
    expect(byId.get('perm_1')).toEqual({ jsonrpc: '2.0', id: 'perm_1', result: { outcome: { outcome: 'cancelled' } } })
    expect(byId.get('fs_1')).toMatchObject({ jsonrpc: '2.0', id: 'fs_1', error: { code: -32601 } })
  })

  it('does not block notifications while a reverse request is pending', async () => {
    const notifications: string[] = []
    let release: ((value: unknown) => void) | undefined
    const { peer, sent } = harness({
      onRequest: () => new Promise(resolve => { release = resolve }),
      onNotification: (method) => { notifications.push(method) },
    })
    peer.handleMessage({ jsonrpc: '2.0', id: 'perm', method: 'session/request_permission', params: {} })
    peer.handleMessage({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk' } } })
    expect(notifications).toEqual(['session/update'])
    release?.({ outcome: { outcome: 'cancelled' } })
    await vi.waitFor(() => expect(sent).toHaveLength(1))
  })

  it('delivers notifications synchronously in arrival order', () => {
    const seen: unknown[] = []
    const { peer } = harness({ onNotification: (_method, params) => seen.push(params) })
    peer.handleMessage({ jsonrpc: '2.0', method: 'n', params: 1 })
    peer.handleMessage({ jsonrpc: '2.0', method: 'n', params: 2 })
    expect(seen).toEqual([1, 2])
  })

  it('rejects pending requests when the peer fails', async () => {
    const { peer } = harness()
    const promise = peer.request('x', {})
    peer.fail(new AcpError('ACP_PROCESS_EXITED', 'gone'))
    await expect(promise).rejects.toMatchObject({ code: 'ACP_PROCESS_EXITED' })
    await expect(peer.request('y', {})).rejects.toMatchObject({ code: 'ACP_PROCESS_EXITED' })
  })

  it('ignores responses for unknown ids', () => {
    const { peer } = harness()
    expect(() => peer.handleMessage({ jsonrpc: '2.0', id: 99, result: {} })).not.toThrow()
  })
})
