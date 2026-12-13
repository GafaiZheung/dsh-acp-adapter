import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { AcpProcessHandle, AcpProcessSpawner } from '../../src/acp/types'
import {
  parseAntigravityUsageJson,
  probeAntigravityQuota,
  supportsAntigravityUsageCli,
} from '../../src/backends/builtins/antigravity-quota'
import { extractClaudeUsageMeta } from '../../src/backends/builtins/claude-code'
import { probeCodexLocalQuota } from '../../src/backends/builtins/codex-quota'
import { extractOpencodeUsageMeta } from '../../src/backends/builtins/opencode'
import { AcpBridgeService } from '../../src/bridge'
import { registerAcpCommands } from '../../src/commands'
import { AcpComposerService } from '../../src/composer'
import { resolveConfig } from '../../src/config'
import { createFakeAgent } from './fixtures'

describe('backend dialect quota extraction, local probes, and Host /acp-usage integration', () => {
  it('reads the latest rate_limits from $CODEX_HOME/sessions JSONL tails (>64 KiB)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codex-quota-test-'))
    try {
      const dayDir = join(dir, 'sessions', '2026', '12', '13')
      await mkdir(dayDir, { recursive: true })
      const padding = `${JSON.stringify({ type: 'other', text: 'x'.repeat(70_000) })}\n`
      const olderEvent = `${JSON.stringify({
        timestamp: '2026-12-13T10:00:00.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          rate_limits: {
            plan_type: 'plus',
            primary: { used_percent: 25, window_minutes: 300, resets_at: 1797200000 },
          },
        },
      })}\n`
      const newerEvent = `${JSON.stringify({
        timestamp: '2026-12-13T11:30:00.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { total_token_usage: { total_tokens: 15000 } },
          rate_limits: {
            plan_type: 'pro',
            primary: { used_percent: 64, window_minutes: 300, resets_at: 1797210000 },
            secondary: { used_percent: 19, window_minutes: 10080, resets_at: 1797800000 },
          },
        },
      })}\n`
      await writeFile(join(dayDir, 'rollout-1.jsonl'), padding + olderEvent + newerEvent, 'utf8')

      const dummySpawner: AcpProcessSpawner = {
        resolveExecutable: async cmd => cmd,
        spawn: () => { throw new Error('codex probe must not spawn a process') },
      }
      const snapshot = await probeCodexLocalQuota({
        backendId: 'codex',
        command: 'codex-acp',
        env: { CODEX_HOME: dir },
        cwd: dir,
        spawner: dummySpawner,
        signal: new AbortController().signal,
      })

      expect(snapshot).toBeDefined()
      expect(snapshot?.source).toBe('probe')
      expect(snapshot?.pools[0]?.label).toBe('Codex (Pro)')
      expect(snapshot?.pools[0]?.meters).toEqual([
        {
          meterId: 'primary',
          usedPercent: 64,
          window: 'PT5H',
          resetsAt: new Date(1797210000 * 1000).toISOString(),
        },
        {
          meterId: 'secondary',
          usedPercent: 19,
          window: 'P7D',
          resetsAt: new Date(1797800000 * 1000).toISOString(),
        },
      ])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('parses Antigravity `agy usage --json` buckets and skips spawning on agy < 1.5.22', async () => {
    expect(supportsAntigravityUsageCli('1.5.17')).toBe(false)
    expect(supportsAntigravityUsageCli('1.5.22')).toBe(true)
    expect(supportsAntigravityUsageCli('agy version 1.6.0')).toBe(true)
    expect(supportsAntigravityUsageCli(undefined)).toBe('unknown')

    const spawnSpy = vi.fn()
    const skipped = await probeAntigravityQuota({
      backendId: 'antigravity',
      command: 'agy',
      version: '1.5.17',
      env: {},
      cwd: '/tmp',
      spawner: { resolveExecutable: async () => '/usr/local/bin/agy', spawn: spawnSpy as never },
      signal: new AbortController().signal,
    })
    expect(spawnSpy).not.toHaveBeenCalled()
    expect(skipped?.pools).toEqual([])
    expect(skipped?.note).toContain('v1.5.22+')

    const payload = JSON.stringify({
      status: 'success',
      command: {
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                { id: 'gemini-5h', window: '5 hours', remaining_fraction: 0.72, reset_time: '2026-12-14T05:00:00Z' },
                { id: 'gemini-weekly', window: '7 days', remaining_fraction: 0.9, reset_time: '2026-12-20T05:00:00Z' },
              ],
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                { id: '3p-weekly', window: '7 days', remaining_fraction: 0, reset_time: '2026-12-18T18:00:00Z' },
              ],
            },
          ],
        },
      },
    })

    const parsedDirect = parseAntigravityUsageJson(payload, 123)
    expect(parsedDirect?.pools).toHaveLength(2)
    expect(parsedDirect?.pools[0]?.meters[0]).toMatchObject({ meterId: 'gemini-5h', usedPercent: 28 })
    expect(parsedDirect?.pools[1]?.meters[0]).toMatchObject({ meterId: '3p-weekly', usedPercent: 100 })

    let terminated = false
    const fakeSpawner: AcpProcessSpawner = {
      resolveExecutable: async () => '/Users/test/.local/bin/agy',
      spawn: (spec): AcpProcessHandle => {
        expect(spec.argv).toEqual(['/Users/test/.local/bin/agy', 'usage', '--json'])
        const stdin = new PassThrough()
        const stdout = new PassThrough()
        queueMicrotask(() => {
          stdout.write(payload)
          stdout.end()
        })
        return {
          stdin,
          stdout,
          done: Promise.resolve({ exitCode: 0, signal: null }),
          readStderrTail: () => '',
          terminate: () => { terminated = true },
          waitForExit: async () => true,
        }
      },
    }

    const probed = await probeAntigravityQuota({
      backendId: 'antigravity',
      command: 'agy',
      version: '1.5.24',
      env: {},
      cwd: '/tmp',
      spawner: fakeSpawner,
      signal: new AbortController().signal,
    })
    expect(terminated).toBe(true)
    expect(probed?.pools[0]?.label).toBe('Gemini Models')
    expect(probed?.pools[0]?.meters[0]?.usedPercent).toBe(28)
  })

  it('extracts Claude and OpenCode rate-limit metadata from usage_update._meta without touching credentials', () => {
    const claudeSnap = extractClaudeUsageMeta({
      '_claude/rateLimit': {
        status: 'allowed_warning',
        rateLimitType: 'five_hour',
        utilization: 0.86,
        resetsAt: 1797210000,
      },
    }, 500)
    expect(claudeSnap?.source).toBe('meta')
    expect(claudeSnap?.pools[0]).toEqual({
      poolId: 'claude',
      label: 'Claude',
      meters: [{
        meterId: 'five_hour',
        usedPercent: 86,
        window: 'PT5H',
        resetsAt: new Date(1797210000 * 1000).toISOString(),
        status: 'warning',
      }],
    })

    const opencodeSnap = extractOpencodeUsageMeta({
      opencode: {
        five_hour: { usedPercent: 35, resetsAt: '2026-12-14T04:00:00Z' },
        weekly: { usedPercent: 12, resetsAt: '2026-12-20T00:00:00Z' },
      },
    }, 600)
    expect(opencodeSnap?.pools[0]?.meters.map(m => [m.meterId, m.usedPercent])).toEqual([
      ['five_hour', 35],
      ['weekly', 12],
    ])
  })

  it('surfaces cached & probed quota through AcpBridgeService, /acp-status, /acp-usage, and acpComposer', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bridge-quota-test-'))
    try {
      const dayDir = join(dir, 'sessions', '2026', '12', '13')
      await mkdir(dayDir, { recursive: true })
      await writeFile(join(dayDir, 'rollout.jsonl'), `${JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          rate_limits: {
            plan_type: 'plus',
            primary: { used_percent: 48, window_minutes: 300, resets_at: Math.floor((Date.now() + 7_200_000) / 1000) },
          },
        },
      })}\n`, 'utf8')

      const registeredCommands = new Map<string, (inv: { agent: unknown; rawInput: string; attachments: never[]; signal: AbortSignal }) => Promise<{ kind: string; text: string }>>()
      const fakeAgent = createFakeAgent({ sessionId: 'sess_quota', agentPreset: 'acp-codex', provider: 'acp', model: 'codex', cwd: dir })

      const fakeCtx = {
        logger: { debug: () => {}, warn: () => {}, error: () => {} },
        effect: (fn: () => () => void) => fn(),
        inject: (_deps: unknown, cb: (c: unknown) => void) => cb(fakeCtx),
        get: (name: string) => {
          if (name === 'subprocess') {
            return {
              resolveExecutable: async () => '/usr/local/bin/codex-acp',
              spawn: () => { throw new Error('should not spawn during local codex quota probe') },
            }
          }
          if (name === 'agents') {
            return {
              list: () => [fakeAgent.agent],
              get: (id: unknown) => (String(id) === 'sess_quota' ? fakeAgent.agent : undefined),
            }
          }
          if (name === 'commands') {
            return {
              register: (def: { name: string; handler: (inv: never) => Promise<{ kind: string; text: string }> }) => {
                registeredCommands.set(def.name, def.handler as never)
                return () => {}
              },
            }
          }
          return undefined
        },
      } as unknown as Context

      const resolved = resolveConfig({
        includeBuiltins: false,
        registerPresets: false,
        backends: {
          codex: {
            command: 'codex-acp',
            label: 'Codex CLI',
            env: { CODEX_HOME: dir },
          },
        },
      })
      const bridge = new AcpBridgeService(fakeCtx, resolved)
      await bridge.start()
      await bridge.ensureAttached('sess_quota' as never, resolved.backends[0]!)
      registerAcpCommands(fakeCtx, bridge)

      expect(registeredCommands.has('acp-usage')).toBe(true)
      const usageHandler = registeredCommands.get('acp-usage')!
      const usageOut = await usageHandler({
        agent: fakeAgent.agent,
        rawInput: '',
        attachments: [],
        signal: new AbortController().signal,
      })
      expect(usageOut.kind).toBe('success')
      expect(usageOut.text).toContain('Codex CLI (codex) — session & plan usage')
      expect(usageOut.text).toContain('5h: 48%')

      // /acp-status also includes the cached quota summary.
      expect(bridge.formatStatus()).toContain('quota: 5h: 48%')

      // acpComposer action('refresh_quota') returns updated quota in ComposerSessionState.
      const composer = new AcpComposerService(new Context(), bridge)
      const actionRes = await composer.action(fakeAgent.agent, 'codex', 'refresh_quota', new AbortController().signal)
      expect(actionRes.ok).toBe(true)
      expect(actionRes.state.quota?.pools[0]?.meters[0]?.usedPercent).toBe(48)

      await bridge.dispose()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
