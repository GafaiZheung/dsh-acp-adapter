import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises'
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
import { parseCodexRateLimits, probeCodexLocalQuota } from '../../src/backends/builtins/codex-quota'
import { extractOpencodeUsageMeta } from '../../src/backends/builtins/opencode'
import { AcpBridgeService } from '../../src/bridge'
import { AcpSessionBinding } from '../../src/bindings'
import { registerAcpCommands } from '../../src/commands'
import { AcpComposerService } from '../../src/composer'
import { resolveConfig } from '../../src/config'
import { classifyQuotaMeterStatus, effectiveMeterPercent, formatMeterLabel } from '../../src/shared/quota-model'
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
      expect(usageOut.text).toContain('5h: 48% used')

      // /acp-status also includes the cached quota summary.
      expect(bridge.formatStatus()).toContain('quota: 5h: 48% used')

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

  it('handles Codex mtime ordering across >4 daily files, large trailing tool outputs, and has_credits=false', async () => {
    expect(parseCodexRateLimits({
      plan_type: 'plus',
      primary: { used_percent: 30, window_minutes: 300 },
      credits: { has_credits: false, unlimited: false, balance: '0' },
    })?.pools[0]?.meters).toEqual([
      { meterId: 'primary', usedPercent: 30, window: 'PT5H' },
    ])

    const dir = await mkdtemp(join(tmpdir(), 'codex-quota-edge-'))
    try {
      const dayDir = join(dir, 'sessions', '2026', '12', '13')
      await mkdir(dayDir, { recursive: true })
      const olderTime = new Date('2026-12-13T10:00:00Z')
      const newerTime = new Date('2026-12-13T15:00:00Z')

      // Four newer-named files with older mtime.
      for (const idx of [2, 3, 4, 5]) {
        const file = join(dayDir, `rollout-2026-12-13T1${String(idx)}-00-00.jsonl`)
        await writeFile(file, `${JSON.stringify({
          type: 'event_msg',
          payload: { type: 'token_count', rate_limits: { primary: { used_percent: 11, window_minutes: 300 } } },
        })}\n`, 'utf8')
        await utimes(file, olderTime, olderTime)
      }

      // An earlier-named long-running session updated most recently, with >64 KiB of trailing tool output.
      const activeFile = join(dayDir, 'rollout-2026-12-13T09-00-00.jsonl')
      const tokenEvent = `${JSON.stringify({
        type: 'event_msg',
        payload: { type: 'token_count', rate_limits: { primary: { used_percent: 77, window_minutes: 300 } } },
      })}\n`
      const largeTrailingToolOutput = `${JSON.stringify({ type: 'tool_output', content: 'z'.repeat(90_000) })}\n`
      await writeFile(activeFile, tokenEvent + largeTrailingToolOutput, 'utf8')
      await utimes(activeFile, newerTime, newerTime)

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
      expect(snapshot?.pools[0]?.meters[0]?.usedPercent).toBe(77)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('drains delayed Antigravity stdout after handle.done, absorbs stdin EPIPE, and parses camelCase fields', async () => {
    const camelPayload = JSON.stringify({
      groups: [{
        name: 'Gemini Models',
        buckets: [{ id: 'gemini-5h', window: '5 hours', remainingFraction: 0.25, resetTime: '2026-12-14T18:00:00Z' }],
      }],
    })
    expect(parseAntigravityUsageJson(camelPayload, 42)?.pools[0]?.meters[0]).toMatchObject({
      meterId: 'gemini-5h',
      usedPercent: 75,
      resetsAt: '2026-12-14T18:00:00.000Z',
    })

    const fakeSpawner: AcpProcessSpawner = {
      resolveExecutable: async () => '/usr/local/bin/agy',
      spawn: (): AcpProcessHandle => {
        const stdin = new PassThrough()
        const stdout = new PassThrough()
        // Simulate stdin EPIPE and delayed macrotask stdout delivery after process exit.
        queueMicrotask(() => {
          stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
        })
        setTimeout(() => {
          stdout.write(camelPayload)
          stdout.end()
        }, 25)
        return {
          stdin,
          stdout,
          done: Promise.resolve({ exitCode: 0, signal: null }),
          readStderrTail: () => '',
          terminate: () => {},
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
    expect(probed?.pools[0]?.meters[0]?.usedPercent).toBe(75)
  })

  it('distinguishes Claude model-scoped 7d meters and validates OpenCode _meta pools cleanly', () => {
    const claudeMulti = extractClaudeUsageMeta({
      '_claude/rateLimit': {
        seven_day: { utilization: 0.3, status: 'allowed' },
        seven_day_sonnet: { utilization: 0.85, status: 'allowed_warning' },
        seven_day_opus: { utilization: 0.92, status: 'allowed_warning' },
      },
    }, 100)
    expect(claudeMulti?.pools[0]?.meters.map(m => formatMeterLabel(m))).toEqual([
      '7d',
      'Sonnet 7d',
      'Opus 7d',
    ])

    const opencodeValidated = extractOpencodeUsageMeta({
      opencode: {
        pools: [
          { poolId: '   ', meters: [{ meterId: 'bad', usedPercent: 50 }] },
          {
            poolId: 'go',
            label: 'OpenCode Go',
            meters: [
              { meterId: '   ', usedPercent: 50 },
              { meterId: 'monthly', used: 12, limit: 50, unit: 'USD', usedPercent: 1500, status: 'warning' },
            ],
          },
        ],
      },
    }, 200)
    expect(opencodeValidated?.pools).toEqual([{
      poolId: 'go',
      label: 'OpenCode Go',
      meters: [{
        meterId: 'monthly',
        used: 12,
        limit: 50,
        unit: 'USD',
        usedPercent: 1000,
        status: 'warning',
      }],
    }])
  })

  it('isolates caller aborts on shared quota probes and syncs/invalidates agentVersions for Antigravity', async () => {
    const spawnSpy = vi.fn()
    let resolveProbeWrite!: () => void
    let releaseFirstSpawn!: () => void
    const firstSpawnStarted = new Promise<void>(resolve => { resolveProbeWrite = resolve })
    const allowFirstSpawnExit = new Promise<void>(resolve => { releaseFirstSpawn = resolve })
    let resolvedBin = '/opt/agy-v1/agy'
    let spawnCount = 0

    const fakeAgent = createFakeAgent({ sessionId: 'sess_agy', agentPreset: 'acp-antigravity', provider: 'acp', model: 'antigravity', cwd: '/tmp' })

    const fakeCtx = {
      logger: { debug: () => {}, warn: () => {}, error: () => {} },
      effect: (fn: () => () => void) => fn(),
      inject: (_deps: unknown, cb: (c: unknown) => void) => cb(fakeCtx),
      get: (name: string) => {
        if (name === 'agents') {
          return {
            list: () => [fakeAgent.agent],
            get: (id: unknown) => (String(id) === 'sess_agy' ? fakeAgent.agent : undefined),
          }
        }
        if (name === 'subprocess') {
          return {
            resolveExecutable: async () => resolvedBin,
            spawn: (spec: { argv: readonly string[] }) => {
              spawnSpy(spec.argv)
              spawnCount += 1
              const stdin = new PassThrough()
              const stdout = new PassThrough()
              const done = (async () => {
                resolveProbeWrite()
                await allowFirstSpawnExit
                stdout.write(JSON.stringify({
                  groups: [{ name: 'Gemini', buckets: [{ id: 'gemini-5h', window: '5 hours', remaining_fraction: 0.6 }] }],
                }))
                stdout.end()
                return { exitCode: 0, signal: null }
              })()
              return {
                stdin,
                stdout,
                collected: {},
                done,
                terminate: () => {},
                waitForExit: async () => true,
              }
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
        antigravity: {
          command: 'agy',
          label: 'Antigravity',
          dialect: 'antigravity',
        },
      },
    })
    const bridge = new AcpBridgeService(fakeCtx, resolved)
    await bridge.start()

    // Caller A starts a shared probe and aborts; caller B still receives the completed probe result.
    const callerA = new AbortController()
    const callerB = new AbortController()
    const pA = bridge.refreshQuota('antigravity', { force: true, signal: callerA.signal })
    const pB = bridge.refreshQuota('antigravity', { force: true, signal: callerB.signal })
    await firstSpawnStarted
    callerA.abort()
    const resA = await pA
    expect(resA).toBeUndefined()
    releaseFirstSpawn()
    const resB = await pB
    expect(spawnCount).toBe(1)
    expect(resB?.pools[0]?.meters[0]?.usedPercent).toBe(40)

    // When a binding observes agentInfo < 1.5.22 (via normal session handshake), Antigravity skips spawning.
    const binding = await bridge.ensureAttached(fakeAgent.agent.session.id, resolved.backends[0]!)
    expect(binding).toBeDefined()
    ;(binding as unknown as { lastAgentInfo: { name: string; version: string } }).lastAgentInfo = { name: 'agy', version: '1.5.17' }
    const skipped = await bridge.refreshQuota('antigravity', { force: true })
    expect(spawnCount).toBe(1)
    expect(skipped?.note).toContain('v1.5.22+')

    // Changing working directory clears stale sessionCost along with acpSessionId.
    ;(binding as unknown as { sessionCostValue: { amount: number; currency: string } }).sessionCostValue = { amount: 0.42, currency: 'USD' }
    expect(binding?.sessionCost).toEqual({ amount: 0.42, currency: 'USD' })
    await binding?.syncWorkingDirectory('/var/tmp')
    expect(binding?.sessionCost).toBeUndefined()

    // Upgrading binary path/fingerprint clears stale cached quota and version state on refreshReadiness(),
    // and notifies subscribed bindings so live UIs drop stale quota immediately.
    let stateChanges = 0
    const unsub = binding!.onStateChange(() => { stateChanges += 1 })
    bridge.recordQuotaStatus('antigravity', {
      updatedAt: Date.now(),
      source: 'probe',
      pools: [{ poolId: 'gemini', label: 'Gemini', meters: [{ meterId: 'gemini-5h', usedPercent: 40 }] }],
    })
    const beforeRefreshChanges = stateChanges
    resolvedBin = '/opt/agy-v2/agy'
    await bridge.refreshReadiness()
    expect(bridge.quotaFor('antigravity')).toBeUndefined()
    expect(stateChanges).toBeGreaterThan(beforeRefreshChanges)
    unsub()
    await bridge.dispose()
  })

  it('preserves 99.6% non-exhausted fractions in Antigravity/Claude, ignores non-numeric Codex session entries, and falls back from missing probe cwd', async () => {
    // 99.6% must stay <100 so effectiveMeterPercent guards against premature exhaustion.
    const agyNearLimit = parseAntigravityUsageJson(JSON.stringify({
      groups: [{ name: 'Gemini', buckets: [{ id: 'gemini-5h', remaining_fraction: 0.004 }] }],
    }))
    const agyMeter = agyNearLimit?.pools[0]?.meters[0]
    expect(agyMeter?.usedPercent).toBe(99.6)
    expect(effectiveMeterPercent(agyMeter!)).toBe(99)
    expect(classifyQuotaMeterStatus(agyMeter!)).toBe('warning')

    const claudeNearLimit = extractClaudeUsageMeta({
      '_claude/rateLimit': { rateLimitType: 'five_hour', utilization: 0.996, status: 'allowed_warning' },
    })
    const claudeMeter = claudeNearLimit?.pools[0]?.meters[0]
    expect(claudeMeter?.usedPercent).toBe(99.6)
    expect(effectiveMeterPercent(claudeMeter!)).toBe(99)
    expect(classifyQuotaMeterStatus(claudeMeter!)).toBe('warning')

    // Non-numeric folders/files in $CODEX_HOME/sessions must not crowd out YYYY/MM/DD directories.
    const dir = await mkdtemp(join(tmpdir(), 'codex-non-numeric-'))
    try {
      await mkdir(join(dir, 'sessions', 'archive'), { recursive: true })
      await mkdir(join(dir, 'sessions', 'tmp'), { recursive: true })
      await writeFile(join(dir, 'sessions', 'index.json'), '{}', 'utf8')
      const dayDir = join(dir, 'sessions', '2026', '12', '13')
      await mkdir(dayDir, { recursive: true })
      await writeFile(join(dir, 'sessions', '2026', 'notes.txt'), 'ignore', 'utf8')
      await writeFile(join(dir, 'sessions', '2026', '12', 'zz-meta'), 'ignore', 'utf8')
      await writeFile(join(dayDir, 'rollout.jsonl'), `${JSON.stringify({
        type: 'event_msg',
        payload: { type: 'token_count', rate_limits: { primary: { used_percent: 51, window_minutes: 300 } } },
      })}\n`, 'utf8')

      const snapshot = await probeCodexLocalQuota({
        backendId: 'codex',
        command: 'codex-acp',
        env: { CODEX_HOME: dir },
        cwd: dir,
        spawner: {
          resolveExecutable: async cmd => cmd,
          spawn: () => { throw new Error('codex probe must not spawn') },
        },
        signal: new AbortController().signal,
      })
      expect(snapshot?.pools[0]?.meters[0]?.usedPercent).toBe(51)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }

    // Deleted/missing worktree cwd falls back to process.cwd() when spawning `agy usage --json`.
    let observedCwd: string | undefined
    const probed = await probeAntigravityQuota({
      backendId: 'antigravity',
      command: 'agy',
      version: '1.5.24',
      env: {},
      cwd: join(tmpdir(), 'nonexistent-deleted-worktree-path-12345'),
      spawner: {
        resolveExecutable: async () => '/usr/local/bin/agy',
        spawn: (spec): AcpProcessHandle => {
          observedCwd = spec.cwd
          const stdin = new PassThrough()
          const stdout = new PassThrough()
          queueMicrotask(() => {
            stdout.write(JSON.stringify({ groups: [{ name: 'Gemini', buckets: [{ id: 'g', remaining_fraction: 0.5 }] }] }))
            stdout.end()
          })
          return {
            stdin,
            stdout,
            done: Promise.resolve({ exitCode: 0, signal: null }),
            readStderrTail: () => '',
            terminate: () => {},
            waitForExit: async () => true,
          }
        },
      },
      signal: new AbortController().signal,
    })
    expect(observedCwd).toBe(process.cwd())
    expect(probed?.pools[0]?.meters[0]?.usedPercent).toBe(50)
  })

  it('invalidates cached quota on env reconfigure and forces quota refresh + forwards hints on ACP_QUOTA_EXCEEDED', async () => {
    const dirA = await mkdtemp(join(tmpdir(), 'codex-reconf-a-'))
    const dirB = await mkdtemp(join(tmpdir(), 'codex-reconf-b-'))
    try {
      const fakeAgent = createFakeAgent({ sessionId: 'sess_reconf', agentPreset: 'acp-codex', provider: 'acp', model: 'codex', cwd: dirA })
      const fakeCtx = {
        logger: { debug: () => {}, warn: () => {}, error: () => {} },
        effect: (fn: () => () => void) => fn(),
        inject: (_deps: unknown, cb: (c: unknown) => void) => cb(fakeCtx),
        get: (name: string) => {
          if (name === 'subprocess') {
            return {
              resolveExecutable: async () => '/usr/local/bin/codex-acp',
              spawn: () => { throw new Error('unused') },
            }
          }
          if (name === 'agents') {
            return {
              list: () => [fakeAgent.agent],
              get: (id: unknown) => (String(id) === 'sess_reconf' ? fakeAgent.agent : undefined),
            }
          }
          return undefined
        },
      } as unknown as Context

      const configA = resolveConfig({
        includeBuiltins: false,
        registerPresets: false,
        backends: { codex: { command: 'codex-acp', label: 'Codex CLI', env: { CODEX_HOME: dirA } } },
      })
      const bridge = new AcpBridgeService(fakeCtx, configA)
      await bridge.start()
      const binding = await bridge.ensureAttached(fakeAgent.agent.session.id, configA.backends[0]!)
      let notifies = 0
      const unsub = binding!.onStateChange(() => { notifies += 1 })
      bridge.recordQuotaStatus('codex', {
        updatedAt: Date.now(),
        source: 'probe',
        pools: [{ poolId: 'codex', label: 'Codex', meters: [{ meterId: 'primary', usedPercent: 30 }] }],
      })
      const beforeReconf = notifies

      // Changing env (CODEX_HOME) without changing the binary path must clear and broadcast stale quota.
      const configB = resolveConfig({
        includeBuiltins: false,
        registerPresets: false,
        backends: { codex: { command: 'codex-acp', label: 'Codex CLI', env: { CODEX_HOME: dirB } } },
      })
      await bridge.reconfigure(configB)
      expect(bridge.quotaFor('codex')).toBeUndefined()
      expect(notifies).toBeGreaterThan(beforeReconf)
      unsub()
      await bridge.dispose()
    } finally {
      await rm(dirA, { recursive: true, force: true })
      await rm(dirB, { recursive: true, force: true })
    }

    // Binding turn settlement: ACP_QUOTA_EXCEEDED forces quota refresh and forwards hint; ACP_AUTH_REQUIRED does not trigger probe.
    const settledCalls: Array<{ forceQuotaRefresh: boolean }> = []
    const fakeAgent2 = createFakeAgent({ sessionId: 'sess_err', agentPreset: 'acp-codex', provider: 'acp', model: 'codex', cwd: '/tmp' })
    const binding2 = new AcpSessionBinding({
      sessionId: fakeAgent2.agent.session.id,
      agent: fakeAgent2.agent,
      backend: resolveConfig({
        includeBuiltins: false,
        registerPresets: false,
        backends: { codex: { command: 'codex-acp', label: 'Codex CLI' } },
      }).backends[0]!,
      cwd: '/tmp',
      spawner: { resolveExecutable: async c => c, spawn: () => { throw new Error('unused') } },
      storage: { get: () => undefined, put: async () => {}, delete: async () => {} } as never,
      approval: undefined,
      logger: { debug: () => {}, warn: () => {}, error: () => {} },
      liveClientCount: () => 0,
      maxConcurrentSessions: 4,
      onClientStateChange: () => {},
      onTurnSettled: info => { settledCalls.push(info) },
    })

    // Simulate ACP_QUOTA_EXCEEDED event with hint through consume().
    const { AcpEventQueue } = await import('../../src/acp/event-queue')
    const queue = new AcpEventQueue({ label: 'Codex CLI' })
    queue.push({
      type: 'error',
      code: 'ACP_QUOTA_EXCEEDED',
      message: 'Codex CLI quota exceeded',
      hint: 'Wait until 2026-12-14T18:00:00Z or switch models with /acp-model.',
      retryable: true,
    })
    ;(binding2 as unknown as { streamQueue: unknown }).streamQueue = queue
    const chunks = []
    for await (const chunk of binding2.consume(new AbortController().signal)) {
      chunks.push(chunk)
    }
    expect(chunks).toEqual([{
      type: 'finish',
      reason: {
        kind: 'error',
        failure: {
          code: 'ACP_QUOTA_EXCEEDED',
          message: 'Codex CLI quota exceeded — Wait until 2026-12-14T18:00:00Z or switch models with /acp-model.',
        },
      },
    }])

    // markPromptSettled distinguishes ACP_QUOTA_EXCEEDED (force=true) vs ACP_AUTH_REQUIRED (skip).
    ;(binding2 as unknown as { promptSettled: boolean }).promptSettled = false
    ;(binding2 as unknown as { markPromptSettled: (ok?: boolean, meta?: { errorCode?: string }) => void }).markPromptSettled(false, { errorCode: 'ACP_AUTH_REQUIRED' })
    await Promise.resolve()
    expect(settledCalls).toEqual([])

    ;(binding2 as unknown as { promptSettled: boolean }).promptSettled = false
    ;(binding2 as unknown as { markPromptSettled: (ok?: boolean, meta?: { errorCode?: string }) => void }).markPromptSettled(false, { errorCode: 'ACP_QUOTA_EXCEEDED' })
    await Promise.resolve()
    expect(settledCalls).toEqual([{ forceQuotaRefresh: true }])
  })

  it('maps Antigravity RESOURCE_EXHAUSTED in-band errors to ACP_QUOTA_EXCEEDED, aborts in-flight probes on reconfigure, and skips checkBackends quota probe when unauthenticated', async () => {
    const { antigravityDialect } = await import('../../src/backends/builtins/antigravity')
    const turnErr = antigravityDialect.detectTurnError?.('⚠ RESOURCE_EXHAUSTED (code 429): Gemini quota exhausted')
    expect(turnErr?.code).toBe('ACP_QUOTA_EXCEEDED')
    expect(turnErr?.retryable).toBe(true)

    // Trailing CLI log lines after JSON object do not break Antigravity usage parsing,
    // and real agy 1.5.30 generic window names ("Weekly Limit Remaining" / "Five Hour Limit Remaining")
    // defer to `window` so localized headings ("每周限额" / "5 小时限额") take effect while custom bucket names stay intact.
    const withTrailingLog = parseAntigravityUsageJson(
      `{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-weekly","name":"Weekly Limit Remaining","window":"weekly","remaining_fraction":0.132176},{"id":"gemini-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":0.897222},{"id":"imagen","name":"Imagen Generations","window":"weekly","remaining_fraction":0.5}]}]}\n[agy] telemetry flushed`,
    )
    expect(withTrailingLog?.pools[0]?.meters[0]).toMatchObject({ meterId: 'gemini-weekly', window: 'weekly', usedPercent: 86.78 })
    expect(withTrailingLog?.pools[0]?.meters[0]?.label).toBeUndefined()
    expect(withTrailingLog?.pools[0]?.meters[1]).toMatchObject({ meterId: 'gemini-5h', window: '5h', usedPercent: 10.28 })
    expect(withTrailingLog?.pools[0]?.meters[1]?.label).toBeUndefined()
    expect(withTrailingLog?.pools[0]?.meters[2]?.label).toBe('Imagen Generations')

    // An in-flight probe started under configA is aborted on reconfigure(configB) and never poisons quotaStatuses.
    let probeAborted = false
    let releaseStaleProbe!: () => void
    let markProbeStarted!: () => void
    const probeStarted = new Promise<void>(resolve => { markProbeStarted = resolve })
    const staleProbeGate = new Promise<void>(resolve => { releaseStaleProbe = resolve })
    let usageSpawnCount = 0
    let liveAcpCount = 0
    let liveAcpDuringUsageProbe = -1
    let authState: 'unauthenticated' | 'authenticated' = 'unauthenticated'
    let gateUsageProbe = true

    const fakeCtx = {
      logger: { debug: () => {}, warn: () => {}, error: () => {} },
      effect: (fn: () => () => void) => fn(),
      inject: (_deps: unknown, cb: (c: unknown) => void) => cb(fakeCtx),
      get: (name: string) => {
        if (name === 'subprocess') {
          return {
            resolveExecutable: async () => '/usr/local/bin/agy',
            spawn: (spec: { argv: readonly string[]; signal?: AbortSignal }) => {
              const stdin = new PassThrough()
              const stdout = new PassThrough()
              if (spec.argv.includes('usage')) {
                usageSpawnCount += 1
                liveAcpDuringUsageProbe = liveAcpCount
                spec.signal?.addEventListener('abort', () => { probeAborted = true }, { once: true })
                const done = (async () => {
                  markProbeStarted()
                  if (gateUsageProbe) await staleProbeGate
                  stdout.write(JSON.stringify({
                    groups: [{ name: 'Gemini', buckets: [{ id: 'g', remaining_fraction: 0.2 }] }],
                  }))
                  stdout.end()
                  return { exitCode: 0, signal: null }
                })()
                return {
                  stdin,
                  stdout,
                  collected: {},
                  done,
                  terminate: () => { probeAborted = true },
                  waitForExit: async () => { await done; return true },
                }
              }
              // `agy acp` initialize handshake during checkBackends.
              liveAcpCount += 1
              let closed = false
              let resolveExit!: () => void
              const exited = new Promise<void>(resolve => { resolveExit = resolve })
              const finishAcp = () => {
                if (closed) return
                closed = true
                liveAcpCount -= 1
                stdout.end()
                resolveExit()
              }
              let buf = ''
              stdin.on('data', (chunk: Buffer | string) => {
                buf += chunk.toString()
                const lines = buf.split('\n')
                buf = lines.pop() ?? ''
                for (const line of lines) {
                  if (!line.trim()) continue
                  const msg = JSON.parse(line) as { id?: unknown; method?: string }
                  if (msg.method === 'initialize') {
                    stdout.write(`${JSON.stringify({
                      jsonrpc: '2.0',
                      id: msg.id,
                      result: {
                        protocolVersion: 2,
                        agentInfo: { name: 'antigravity', version: '1.5.30' },
                        capabilities: { auth: { status: {} } },
                      },
                    })}\n`)
                  } else if (msg.method === 'auth/status') {
                    stdout.write(`${JSON.stringify({
                      jsonrpc: '2.0',
                      id: msg.id,
                      result: { state: authState },
                    })}\n`)
                  }
                }
              })
              stdin.on('finish', finishAcp)
              stdin.on('end', finishAcp)
              const done = exited.then(() => ({ exitCode: 0, signal: null }))
              return {
                stdin,
                stdout,
                collected: {},
                done,
                terminate: finishAcp,
                waitForExit: async () => { await exited; return true },
              }
            },
          }
        }
        return undefined
      },
    } as unknown as Context

    const confA = resolveConfig({
      includeBuiltins: false,
      registerPresets: false,
      backends: {
        antigravity: { command: 'agy', args: ['acp'], label: 'Antigravity', dialect: 'antigravity', env: { AGY_PROFILE: 'a' } },
      },
    })
    const bridge = new AcpBridgeService(fakeCtx, confA)
    await bridge.start()

    const inFlightRefresh = bridge.refreshQuota('antigravity', { force: true })
    await probeStarted
    expect(usageSpawnCount).toBe(1)

    const confB = resolveConfig({
      includeBuiltins: false,
      registerPresets: false,
      backends: {
        antigravity: { command: 'agy', args: ['acp'], label: 'Antigravity', dialect: 'antigravity', env: { AGY_PROFILE: 'b' } },
      },
    })
    await bridge.reconfigure(confB)
    expect(probeAborted).toBe(true)
    releaseStaleProbe()
    await inFlightRefresh
    expect(bridge.quotaFor('antigravity')).toBeUndefined()

    // checkBackends skips spawning `agy usage --json` when auth/status reports unauthenticated.
    gateUsageProbe = false
    await bridge.checkBackends('antigravity', new AbortController().signal)
    expect(bridge.statusSnapshot().backends[0]?.auth?.state).toBe('unauthenticated')
    expect(bridge.quotaFor('antigravity')).toBeUndefined()
    expect(usageSpawnCount).toBe(1)
    expect(liveAcpCount).toBe(0)

    // When authenticated, checkBackends closes the initialize `agy acp` process BEFORE spawning `agy usage --json`.
    authState = 'authenticated'
    await bridge.checkBackends('antigravity', new AbortController().signal)
    expect(usageSpawnCount).toBe(2)
    expect(liveAcpDuringUsageProbe).toBe(0)
    expect(bridge.quotaFor('antigravity')?.pools[0]?.meters[0]?.usedPercent).toBe(80)
    await bridge.dispose()

    // Opening a session in AcpComposerService.list() prewarms uncached backend quota asynchronously.
    const prewarmCalls: string[] = []
    const prewarmAgent = createFakeAgent({ sessionId: 'sess_prewarm', agentPreset: 'acp-antigravity', provider: 'acp', model: 'antigravity', cwd: '/tmp' })
    const fakeBinding = {
      cwd: '/tmp',
      paused: false,
      confirmedOptions: [{ id: 'model', name: 'Model', category: 'model' as const, currentValue: 'gemini', options: [{ value: 'gemini', name: 'Gemini' }] }],
      syncLatestCwd: async () => {},
    }
    const fakeBridgeForComposer = {
      bindingForCommand: async () => fakeBinding,
      quotaFor: () => undefined,
      refreshQuota: async (id: string) => { prewarmCalls.push(id); return undefined },
    }
    const composer = new AcpComposerService(
      new Context(),
      fakeBridgeForComposer as unknown as AcpBridgeService,
    )
    const listed = await composer.list(prewarmAgent.agent, 'antigravity', false, new AbortController().signal)
    expect(listed.source).toBe('session')
    expect(prewarmCalls).toEqual(['antigravity'])
  })
})
