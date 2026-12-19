import { describe, expect, it, vi } from 'vitest'
import { resolveConfig } from '../../src/config'
import { ExecutableResolver } from '../../src/backends/executable-resolver'
import { filterStderrNoise, resolveBackendDialect, shouldRecycleAfterCancel } from '../../src/backends/registry'
import {
  ANTIGRAVITY_ORCHESTRATOR_EFFORT_UNAVAILABLE,
  antigravityDialect,
  isAntigravityOrchestratorModel,
} from '../../src/backends/builtins/antigravity'
import type { AcpSessionOption } from '../../src/acp/interaction'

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

  it('recognizes Antigravity Orchestrator models and annotates server-managed limitations cleanly', () => {
    expect(isAntigravityOrchestratorModel('gemini-pro-orchestrator', 'Orchestrator')).toBe(true)
    expect(isAntigravityOrchestratorModel('gemini-pro-orchestrator-neon', 'Orchestrator (Neon)')).toBe(true)
    expect(isAntigravityOrchestratorModel('gemini-pro-orchestrator-argon')).toBe(true)
    expect(isAntigravityOrchestratorModel('gemini-pro-orchestrator-g1-pro')).toBe(true)
    expect(isAntigravityOrchestratorModel('model:gemini-pro-orchestrator')).toBe(true)
    expect(isAntigravityOrchestratorModel('MODEL_PLACEHOLDER_M999', 'Orchestrator (Carbon)')).toBe(true)
    expect(isAntigravityOrchestratorModel('gemini-flash-worker-agy', 'Gemini 4 Hydrogen (Orchestrator)')).toBe(false)
    expect(isAntigravityOrchestratorModel('model:gemini-4-neon', 'Gemini 4 Neon')).toBe(false)

    const rawOptions: AcpSessionOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        currentValue: 'gemini-pro-orchestrator',
        options: [
          { value: 'model:gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-pro-orchestrator', name: 'Orchestrator' },
          { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator', description: 'Experimental' },
          { value: 'gemini-pro-orchestrator-argon', name: 'Orchestrator (Argon)' },
        ],
      },
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        currentValue: 'auto',
        options: [{ value: 'auto', name: 'Auto' }],
      },
    ]

    const normalized = antigravityDialect.normalizeSessionOptions!(rawOptions)
    const model = normalized.find(option => option.category === 'model')!
    expect(model.options.map(choice => choice.value)).toEqual([
      'model:gemini-4-neon',
      'gemini-pro-orchestrator',
      'gemini-pro-orchestrator-neon',
      'gemini-pro-orchestrator-argon',
    ])
    expect(model.options.map(choice => choice.name)).toEqual([
      'Gemini 4 Neon',
      'Orchestrator',
      'Orchestrator (Neon)',
      'Orchestrator (Argon)',
    ])
    expect(model.options[0]?.description).toBeUndefined()
    expect(model.options[1]?.description).toContain('Server-managed Plan & Execute (Orchestrator)')
    expect(model.options[1]?.description).toContain('agy acp')
    expect(model.options[2]?.description).toContain('Experimental — Planner: Neon · Server-managed Plan & Execute')
    expect(model.options[3]?.description).not.toContain('Planner: Argon')
    expect(model.options[3]?.description).toContain('Server-managed Plan & Execute (Orchestrator)')

    // Idempotent when called repeatedly.
    expect(antigravityDialect.normalizeSessionOptions!(normalized)).toBe(normalized)

    // Explains unavailable thought_level specifically when an Orchestrator model is active.
    expect(antigravityDialect.describeUnavailableOption?.('thought_level', normalized)).toBe(
      ANTIGRAVITY_ORCHESTRATOR_EFFORT_UNAVAILABLE,
    )
    expect(antigravityDialect.describeUnavailableOption?.('mode', normalized)).toBeUndefined()
    expect(antigravityDialect.describeUnavailableOption?.('thought_level', [
      { ...model, currentValue: 'model:gemini-4-neon' },
    ])).toBeUndefined()

    // Forward-compatibility: steps back if upstream `agy acp` ever advertises dedicated orchestrator controls.
    const futureOptions: AcpSessionOption[] = [
      ...rawOptions,
      {
        id: 'orchestrator_executor',
        name: 'Executor Model',
        currentValue: 'gemini-4-hydrogen-high',
        options: [{ value: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' }],
      },
    ]
    expect(antigravityDialect.normalizeSessionOptions!(futureOptions)).toBe(futureOptions)

    // Classifies upstream `agy acp` thinking-level rejection errors with actionable hints.
    const orchErr = antigravityDialect.classifyError?.({
      message: 'Thinking level "high" is not offered for model "gemini-pro-orchestrator"',
    })
    expect(orchErr).toEqual({
      hint: ANTIGRAVITY_ORCHESTRATOR_EFFORT_UNAVAILABLE,
      retryable: false,
    })
    const standaloneErr = antigravityDialect.classifyError?.({
      message: 'Thinking level "max" is not offered for model "gemini-4-hydrogen"',
    })
    expect(standaloneErr?.retryable).toBe(false)
    expect(standaloneErr?.hint).toContain('/acp-model')
  })
})
