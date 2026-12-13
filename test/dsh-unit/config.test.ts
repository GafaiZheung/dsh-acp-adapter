import { describe, expect, it } from 'vitest'
import { Config, resolveConfig } from '../../src/config'
import { BUILTIN_BACKENDS } from '../../src/acp/presets'
import { BridgeError } from '../../src/errors'

describe('resolveConfig', () => {
  it('materializes defaults and preset ids', () => {
    const resolved = resolveConfig({ backends: { codex: { command: 'codex-acp' } } })
    expect(resolved.registerPresets).toBe(true)
    expect(resolved.systemProxyFallback).toBe(true)
    expect(resolved.maxConcurrentSessions).toBe(4)
    expect(resolved.backends[0]).toMatchObject({
      id: 'codex',
      label: 'Codex CLI',
      command: 'codex-acp',
      args: [],
      env: {},
      icon: 'codex',
      presetId: 'acp-codex',
      idleTimeoutMs: 600_000,
      resume: 'auto',
      resumeStrategy: 'resume-or-load-drop-replay',
    })
  })

  it('drops disabled backends and keeps explicit values', () => {
    const resolved = resolveConfig({
      backends: {
        codex: { command: '/opt/codex-acp', enabled: false },
        'claude-code': {
          command: 'claude-agent-acp',
          label: 'Claude Code',
          args: ['--flag'],
          env: { CLAUDE_AGENT_ACP_PROTOCOL: 'v1' },
          icon: 'generic',
          presetId: 'custom-claude',
          startupTimeoutMs: 2_000,
          promptTimeoutMs: 3_000,
          resume: 'never',
        },
      },
      registerPresets: false,
      maxConcurrentSessions: 2,
      debug: true,
    })
    expect(resolved.backends).toHaveLength(1)
    expect(resolved.backends[0]).toMatchObject({
      id: 'claude-code',
      label: 'Claude Code',
      args: ['--flag'],
      icon: 'generic',
      presetId: 'custom-claude',
      resume: 'never',
    })
    expect(resolved.registerPresets).toBe(false)
    expect(resolved.maxConcurrentSessions).toBe(2)
    expect(resolved.debug).toBe(true)
  })

  it('uses the built-in Claude Code icon when none is configured', () => {
    const resolved = resolveConfig({ backends: { 'claude-code': { command: 'claude-agent-acp' } } })
    expect(resolved.backends[0]?.icon).toBe('claude')
  })

  it('ships a built-in OpenCode template with the ACP launcher and icon', () => {
    expect(BUILTIN_BACKENDS.opencode).toMatchObject({
      id: 'opencode',
      label: 'OpenCode',
      command: 'opencode',
      args: ['acp'],
      icon: 'opencode',
      startupTimeoutMs: 30_000,
    })
    const resolved = resolveConfig({ backends: { opencode: { command: 'opencode' } } })
    expect(resolved.backends[0]).toMatchObject({
      id: 'opencode',
      label: 'OpenCode',
      args: ['acp'],
      icon: 'opencode',
      presetId: 'acp-opencode',
      startupTimeoutMs: 30_000,
      authHint: 'Run `opencode auth login`.',
    })
  })

  it('ships built-in Antigravity sessionSetupTimeoutMs and allows disabling systemProxyFallback', () => {
    expect(BUILTIN_BACKENDS.antigravity?.sessionSetupTimeoutMs).toBe(35_000)
    const resolved = resolveConfig({
      includeBuiltins: true,
      systemProxyFallback: false,
    })
    expect(resolved.systemProxyFallback).toBe(false)
    expect(resolved.backends.find(b => b.id === 'antigravity')?.sessionSetupTimeoutMs).toBe(35_000)
  })

  it('accepts an explicit zero to disable the ACP prompt inactivity timeout', () => {
    const config = { backends: { codex: { command: 'codex-acp', promptTimeoutMs: 0 } } }
    expect(resolveConfig(config).backends[0]?.promptTimeoutMs).toBe(0)
  })

  it('rejects invalid backend ids', () => {
    expect(() => resolveConfig({ backends: { 'Bad Id': { command: 'x' } } }))
      .toThrowError(BridgeError)
    try {
      resolveConfig({ backends: { 'Bad Id': { command: 'x' } } })
    } catch (error) {
      expect(error).toMatchObject({ code: 'ACP_CONFIG_INVALID' })
    }
  })

  it('rejects an empty command', () => {
    expect(() => resolveConfig({ backends: { codex: { command: '  ' } } }))
      .toThrowError(/non-empty command/)
  })

  it('rejects duplicate preset ids', () => {
    expect(() => resolveConfig({
      backends: {
        codex: { command: 'codex-acp', presetId: 'dup' },
        claude: { command: 'claude-agent-acp', presetId: 'dup' },
      },
    })).toThrowError(/duplicate preset id/)
  })

  it('rejects non-string args and env values', () => {
    expect(() => resolveConfig({ backends: { codex: { command: 'x', args: [1 as never] } } }))
      .toThrowError(/args must be strings/)
    expect(() => resolveConfig({ backends: { codex: { command: 'x', env: { A: 1 as never } } } }))
      .toThrowError(/env "A" must be a string/)
  })

  it('rejects non-positive timeouts and concurrency', () => {
    expect(() => resolveConfig({ backends: { codex: { command: 'x', startupTimeoutMs: 0 } } }))
      .toThrowError(/positive integer/)
    expect(() => resolveConfig({ maxConcurrentSessions: 0 })).toThrowError(/maxConcurrentSessions/)
  })

  it('accepts an empty backend set (plugin still loads)', () => {
    const resolved = resolveConfig({})
    expect(resolved.backends).toEqual([])
  })

  it('marks runtime settings fields volatile for DSH Plugin Settings and unwraps Volatile values', () => {
    const dict = Config.dict as Record<string, { meta?: { volatile?: boolean } }>
    for (const key of [
      'includeBuiltins',
      'backends',
      'registerPresets',
      'experimentalAcpV2',
      'sidebarIconPlacement',
      'shellPathProbe',
      'maxConcurrentSessions',
      'catalogCacheTtlMs',
      'debug',
    ]) {
      expect(dict[key]?.meta?.volatile, `${key} should be volatile`).toBe(true)
    }

    const parsed = Config({
      includeBuiltins: true,
      maxConcurrentSessions: 6,
      catalogCacheTtlMs: 0,
      sidebarIconPlacement: 'leading',
      shellPathProbe: true,
      debug: true,
      backends: { codex: { enabled: false } },
    })
    const resolved = resolveConfig(parsed)
    expect(resolved.experimentalAcpV2).toBe(true)
    expect(resolved.maxConcurrentSessions).toBe(6)
    expect(resolved.catalogCacheTtlMs).toBe(0)
    expect(resolved.sidebarIconPlacement).toBe('leading')
    expect(resolved.shellPathProbe).toBe(true)
    expect(resolved.debug).toBe(true)
    expect(resolved.backends.some(b => b.id === 'codex')).toBe(false)
    expect(resolved.backends.some(b => b.id === 'claude-code')).toBe(true)
  })

  it('gates built-in Claude Code v1 protocol env on experimentalAcpV2', () => {
    const v2Enabled = resolveConfig({ includeBuiltins: true, experimentalAcpV2: true })
    const claudeV2 = v2Enabled.backends.find(b => b.id === 'claude-code')
    expect(v2Enabled.experimentalAcpV2).toBe(true)
    expect(claudeV2?.env['CLAUDE_AGENT_ACP_PROTOCOL']).toBeUndefined()

    const v2Disabled = resolveConfig({ includeBuiltins: true, experimentalAcpV2: false })
    const claudeV1 = v2Disabled.backends.find(b => b.id === 'claude-code')
    expect(v2Disabled.experimentalAcpV2).toBe(false)
    expect(claudeV1?.env['CLAUDE_AGENT_ACP_PROTOCOL']).toBe('v1')
  })
})
