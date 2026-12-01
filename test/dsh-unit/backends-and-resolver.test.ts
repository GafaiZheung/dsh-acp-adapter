import { describe, expect, it, vi } from 'vitest'
import { resolveConfig } from '../../src/config'
import { ExecutableResolver } from '../../src/backends/executable-resolver'
import { filterStderrNoise, resolveBackendDialect, shouldRecycleAfterCancel } from '../../src/backends/registry'
import { antigravityDialect } from '../../src/backends/builtins/antigravity'

describe('config includeBuiltins inheritance', () => {
  it('merges partial backend overrides onto built-in descriptors without erasing args or env', () => {
    const resolved = resolveConfig({
      includeBuiltins: true,
      backends: {
        antigravity: {
          env: { CUSTOM_FLAG: '1' },
          idleTimeoutMs: 120_000,
        },
        opencode: { enabled: false },
        custom: {
          command: '/opt/bin/custom-acp',
          args: ['--acp'],
        },
      },
    })
    const ids = resolved.backends.map(b => b.id)
    expect(ids).toEqual(['codex', 'claude-code', 'antigravity', 'custom'])
    const agy = resolved.backends.find(b => b.id === 'antigravity')!
    expect(agy.command).toBe('agy')
    expect(agy.args).toEqual(['acp'])
    expect(agy.env).toEqual({ CUSTOM_FLAG: '1' })
    expect(agy.idleTimeoutMs).toBe(120_000)
    expect(agy.probeCandidates?.darwin).toContain('~/.local/bin/agy')
  })

  it('allows partial override with builtin alias without require-command failure', () => {
    const resolved = resolveConfig({
      includeBuiltins: false,
      backends: {
        agy: { env: { FOO: 'bar' } },
      },
    })
    expect(resolved.backends[0]).toMatchObject({ id: 'agy', command: 'agy', args: ['acp'] })
  })
})

describe('ExecutableResolver', () => {
  it('resolves explicit paths, host PATH, well-known directories, and opt-in shell PATH', async () => {
    const probe = vi.fn(async (cmd: string) => {
      if (cmd === '/usr/local/bin/agy') return '/usr/local/bin/agy'
      if (cmd === '/opt/shell/my-agent') return '/opt/shell/my-agent'
      if (cmd === 'codex-acp') return '/opt/homebrew/bin/codex-acp'
      throw new Error('ENOENT')
    })

    const resolver = new ExecutableResolver({
      probe: { resolveExecutable: probe },
      shellPathProbe: true,
      platform: 'darwin',
      homeDir: '/Users/tester',
      fileExecutable: path => path === '/usr/local/bin/agy' || path === '/opt/shell/my-agent',
      readLoginShellPath: async () => ['/opt/shell'],
    })

    const host = await resolver.resolve('codex-acp')
    expect(host).toMatchObject({ resolvedPath: '/opt/homebrew/bin/codex-acp', source: 'host-path' })

    const wellKnown = await resolver.resolve('agy')
    expect(wellKnown).toMatchObject({ resolvedPath: '/usr/local/bin/agy', source: 'well-known' })

    const shellResolved = await resolver.resolve('my-agent')
    expect(shellResolved).toMatchObject({ resolvedPath: '/opt/shell/my-agent', source: 'shell-path' })
  })
})

describe('Backend dialects & Antigravity error classification', () => {
  it('resolves dialect by agentInfo even on custom backend ids', () => {
    const codex = resolveBackendDialect({
      backendId: 'work-codex',
      agentInfo: { name: '@agentclientprotocol/codex-acp', version: '2.12.0' },
    })
    const agy = resolveBackendDialect({ backendId: 'agy' })
    expect(codex.id).toBe('codex')
    expect(agy.id).toBe('antigravity')
    expect(shouldRecycleAfterCancel(codex, '2.10.0')).toBe(true)
    expect(shouldRecycleAfterCancel(agy, '1.5.17')).toBe(false)
  })

  it('detects in-band Antigravity 404 NOT_FOUND error banner and strips proxy stderr noise', () => {
    const detected = antigravityDialect.detectTurnError?.('⚠ NOT_FOUND (code 404): Requested entity was not found.')
    expect(detected).toMatchObject({
      code: 'ACP_AGENT_ERROR',
      retryable: true,
    })
    expect(detected?.message).toContain('404 NOT_FOUND')
    const cleaned = filterStderrNoise(
      '[UNDICI-EHPA] Warning: EnvHttpProxyAgent is experimental\nreal stderr line\n(node:1) --trace-warnings',
      resolveBackendDialect({ backendId: 'codex' }),
    )
    expect(cleaned).toBe('real stderr line')
  })
})
