import { describe, expect, it } from 'vitest'
import {
  formatStatusSnapshot,
  missingExecutableMessage,
  presetDescription,
  probeBackend,
  statusView,
  defaultAuthHint,
} from '../../src/backend-guidance'
import { BUILTIN_BACKENDS } from '../../src/acp/presets'
import { resolveConfig } from '../../src/config'

const codexBuiltin = BUILTIN_BACKENDS.codex!
const claudeBuiltin = BUILTIN_BACKENDS['claude-code']!

const codex = {
  id: 'codex',
  label: 'Codex CLI',
  command: 'codex-acp',
  setup: codexBuiltin.setup,
  authHint: codexBuiltin.authHint,
}

describe('backend guidance', () => {
  it('exposes install, login, verification, and docs metadata for every built-in backend', () => {
    for (const backend of Object.values(BUILTIN_BACKENDS)) {
      expect(backend.setup.install.length).toBeGreaterThan(0)
      expect(backend.setup.login.length).toBeGreaterThan(0)
      expect(backend.setup.verify.length).toBeGreaterThan(0)
      expect(backend.setup.docs).toMatch(/^https:\/\//)
      expect(backend.authHint).toContain('`')
    }
    expect(defaultAuthHint(claudeBuiltin.setup)).toContain('claude auth login')
  })

  it('renders concise localized preset descriptions for ready, missing, and error states', () => {
    const readyEn = presetDescription(codex, { status: 'ready', checkedAt: 0 }, 'en')
    const readyZh = presetDescription(codex, { status: 'ready', checkedAt: 0 }, 'zh-CN')
    expect(readyEn).toContain('Codex CLI')
    expect(readyEn).not.toContain('npm install')
    expect(readyEn).not.toContain('`')
    expect(readyZh).toContain('Codex CLI')
    expect(readyZh).toContain('ACP')

    const missingEn = presetDescription(codex, { status: 'missing', checkedAt: 0 }, 'en')
    const missingZh = presetDescription(codex, { status: 'missing', checkedAt: 0 }, 'zh')
    expect(missingEn).toContain('CLI not installed')
    expect(missingEn).toContain('/acp-status')
    expect(missingZh).toContain('尚未安装')
    expect(missingZh).toContain('/acp-status')

    const errorEn = presetDescription(codex, { status: 'error', checkedAt: 0 }, 'en')
    const errorZh = presetDescription(codex, { status: 'error', checkedAt: 0 }, 'zh')
    expect(errorEn).toContain('startup failed')
    expect(errorZh).toContain('启动失败')

    const customZh = presetDescription({ id: 'my-agent', label: 'My Agent', command: 'my-acp' }, { status: 'ready', checkedAt: 0 }, 'zh')
    expect(customZh).toContain('My Agent')
  })

  it('makes missing-executable errors actionable', () => {
    const message = missingExecutableMessage(codex, new Error('ENOENT'))
    expect(message).toContain('cannot find executable "codex-acp"')
    expect(message).toContain('npm install -g @agentclientprotocol/codex-acp')
    expect(message).toContain('backends.codex.command')
    expect(message).toContain('codex login')
    expect(message).toContain('https://github.com/agentclientprotocol/codex-acp')
  })

  it('renders a status snapshot with install/login guidance and auth state', () => {
    const snapshot = {
      checkedAt: 1,
      backends: [
        statusView(codex, { status: 'missing', error: 'ENOENT', checkedAt: 1 }),
        statusView(
          { ...codex, id: 'claude-code', label: 'Claude Code', command: 'claude-agent-acp', setup: claudeBuiltin.setup },
          { status: 'ready', resolvedPath: '/opt/claude-agent-acp', checkedAt: 1 },
          { state: 'unauthenticated', checkedAt: 1, source: 'probe' },
          '0.112.0',
        ),
      ],
    }
    const output = formatStatusSnapshot(snapshot)
    expect(output).toContain('1/2 ready')
    expect(output).toContain('not installed')
    expect(output).toContain('npm install -g @agentclientprotocol/codex-acp')
    expect(output).toContain('claude auth login')
    expect(output).toContain('auth: unauthenticated')
    expect(output).toContain('0.112.0')
  })

  it('probes executables with the Host resolver', async () => {
    const ready = await probeBackend({
      resolveExecutable: async () => '/usr/local/bin/codex-acp',
    }, codex)
    expect(ready).toMatchObject({ status: 'ready', resolvedPath: '/usr/local/bin/codex-acp' })
    const missing = await probeBackend({
      resolveExecutable: async () => { throw new Error('not found') },
    }, codex)
    expect(missing).toMatchObject({ status: 'missing', error: 'not found' })
  })

  it('resolves setup metadata into the plugin config', () => {
    const backend = resolveConfig({ backends: { codex: { command: 'codex-acp' } } }).backends[0]
    expect(backend?.setup?.install[0]).toContain('codex-acp')
    expect(backend?.installHint).toContain('npm install -g @agentclientprotocol/codex-acp')
    expect(backend?.docsUrl).toContain('github.com/agentclientprotocol/codex-acp')
    expect(backend?.authHint).toContain('codex login')
  })
})
