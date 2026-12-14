import { describe, expect, it } from 'vitest'
import { AcpError, formatStderrTail, mapJsonRpcError, redactSecrets } from '../../src/acp/errors'
import { decideForApproval } from '../../src/acp/permission-gate'
import { AcpTransport } from '../../src/acp/transport'

describe('errors', () => {
  it('redacts credential-shaped fragments', () => {
    const text = 'token=supersecret sk-abcdefghijklmnopqrstuvwxyz AIzaSyA1234567890abcdefghijklmnop Bearer abc.def'
    const redacted = redactSecrets(text)
    expect(redacted).not.toContain('supersecret')
    expect(redacted).not.toContain('sk-abcdefghijklmnopqrstuvwxyz')
    expect(redacted).not.toContain('AIzaSyA1234567890abcdefghijklmnop')
    expect(redacted).toContain('[REDACTED]')
  })

  it('bounds and tails the stderr diagnostic', () => {
    const lines = Array.from({ length: 100 }, (_value, index) => `line ${String(index)}`)
    const tail = formatStderrTail(lines.join('\n'))
    expect(tail).toContain('line 99')
    expect(tail).not.toContain('line 0\n')
    expect(tail.split('\n').length).toBeLessThanOrEqual(30)
  })

  it('maps auth errors with an actionable hint', () => {
    const error = mapJsonRpcError(
      { code: -32000, message: 'Authentication required' },
      { phase: 'new', label: 'Codex', authHint: 'Run `codex login`.', authMethods: [{ id: 'oauth', name: 'OAuth' }] },
    )
    expect(error.code).toBe('ACP_AUTH_REQUIRED')
    expect(error.message).toContain('codex login')
    expect(error.message).toContain('OAuth')
  })

  it('maps resume-specific errors as recoverable', () => {
    const error = mapJsonRpcError({ code: -32002, message: 'Resource not found' }, { phase: 'resume', label: 'Codex' })
    expect(error.code).toBe('ACP_RESUME_UNAVAILABLE')
    expect(error.recoverable).toBe(true)
  })

  it('maps malformed-params errors to protocol errors', () => {
    const error = mapJsonRpcError({ code: -32602, message: 'Invalid params' }, { phase: 'prompt', label: 'Codex' })
    expect(error.code).toBe('ACP_PROTOCOL_ERROR')
  })

  it('maps other agent failures to ACP_AGENT_ERROR', () => {
    const error = mapJsonRpcError({ code: -32603, message: 'Internal error' }, { phase: 'prompt', label: 'Codex' })
    expect(error.code).toBe('ACP_AGENT_ERROR')
  })

  it('exposes the AcpError taxonomy', () => {
    const error = new AcpError('ACP_TIMEOUT', 'slow', { recoverable: true })
    expect(error).toBeInstanceOf(Error)
    expect(error.code).toBe('ACP_TIMEOUT')
    expect(error.recoverable).toBe(true)
  })

  it('never lets a one-shot approval become allow_always', () => {
    const decision = decideForApproval('allowed-once', [{ optionId: 'always', kind: 'allow_always' }])
    expect(decision).toEqual({ kind: 'cancelled' })
  })

  it('reports ACP_INVALID_CWD instead of ACP_BINARY_NOT_FOUND when spawn fails in a missing directory', async () => {
    const transport = new AcpTransport({
      spawner: {
        resolveExecutable: async () => '/usr/bin/fake-cli',
        spawn: () => { throw new Error('spawn ENOENT') },
      },
      spec: {
        label: 'Antigravity',
        command: 'agy',
        args: ['acp'],
        cwd: '/nonexistent-dsh-acp-worktree-dir-for-test',
      },
      timeouts: { resolveTimeoutMs: 1_000, eofExitGraceMs: 100, terminateWaitMs: 100 },
      onMessage: () => {},
      onFramingError: () => {},
      onExit: () => {},
    })
    await expect(transport.start()).rejects.toMatchObject({
      code: 'ACP_INVALID_CWD',
      phase: 'spawn',
    })
  })
})
