import { describe, expect, it } from 'vitest'
import { encodeNdjson, NdjsonFramer } from '../../src/acp/ndjson'
import { AcpError } from '../../src/acp/errors'

function framer(options: Partial<ConstructorParameters<typeof NdjsonFramer>[0]> = {}, sink: unknown[] = []) {
  const messages = sink
  const instance = new NdjsonFramer({
    onMessage: value => messages.push(value),
    ...options,
  })
  return { instance, messages }
}

describe('NdjsonFramer', () => {
  it('splits multiple JSON lines, tolerates CRLF and blank lines', () => {
    const { instance, messages } = framer()
    instance.push('{"a":1}\r\n\n{"b":2}\n')
    expect(messages).toEqual([{ a: 1 }, { b: 2 }])
  })

  it('reassembles multi-byte UTF-8 characters split across chunks', () => {
    const { instance, messages } = framer()
    const line = Buffer.from('{"text":"你好🙂"}\n', 'utf8')
    for (const byte of line) instance.push(Buffer.from([byte]))
    expect(messages).toEqual([{ text: '你好🙂' }])
  })

  it('processes a trailing unterminated line on end()', () => {
    const { instance, messages } = framer()
    instance.push('{"a":1}')
    expect(messages).toEqual([])
    instance.end()
    expect(messages).toEqual([{ a: 1 }])
  })

  it('tolerates bounded non-JSON startup noise before strict mode', () => {
    const { instance, messages } = framer({ startupNoise: { maxLines: 2, maxBytes: 128 } })
    instance.push('banner one\n{"a":1}\nbanner two\n')
    expect(messages).toEqual([{ a: 1 }])
    expect(instance.startupNoise()).toEqual(['banner one', 'banner two'])
  })

  it('rejects excess startup noise', () => {
    const { instance } = framer({ startupNoise: { maxLines: 1, maxBytes: 128 } })
    expect(() => instance.push('one\ntwo\n{"a":1}\n')).toThrowError(/too much non-JSON startup output/)
  })

  it('rejects any non-JSON line after markStrict', () => {
    const { instance } = framer()
    instance.push('noise\n')
    instance.markStrict()
    expect(() => instance.push('more noise\n')).toThrowError(/non-JSON output after the protocol handshake/)
  })

  it('enforces the per-line byte cap', () => {
    const { instance } = framer({ maxLineBytes: 32 })
    expect(() => instance.push(`${'x'.repeat(64)}\n`)).toThrowError(AcpError)
    try {
      instance.push('{"a":1}\n')
    } catch {
      /* already failed */
    }
    expect(() => instance.push('{"a":1}\n')).toThrowError(/protocol line larger than 32 bytes/)
  })

  it('encodes exactly one trailing newline', () => {
    expect(encodeNdjson({ jsonrpc: '2.0', id: 1 })).toBe('{"jsonrpc":"2.0","id":1}\n')
  })
})
