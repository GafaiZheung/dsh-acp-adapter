import { describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  BackendCommandRegistrar,
  RESERVED_CLIENT_COMMAND_NAMES,
  RESERVED_HOST_BUILTIN_COMMAND_NAMES,
  resolveBackendCommands,
} from '../../src/backend-commands'
import { AcpBridgeService } from '../../src/bridge'
import { resolveConfig } from '../../src/config'
import { createRecordingSpawner, FAKE_ACP_PATH } from '../helpers'
import { createFakeAgent, silentLogger } from './fixtures'

interface RegisteredDef {
  name: string
  description: string
  input?: { hint: string; attachments?: true }
  recordInput?: boolean
  handler: (invocation: {
    agent: Agent
    rawInput: string
    attachments: readonly unknown[]
    signal: AbortSignal
  }) => Promise<{ kind: 'success' | 'error'; text?: string }> | { kind: 'success' | 'error'; text?: string }
}

/** Minimal ScopedLayers-like command registry double supporting global + per-agent layers. */
function createScopedCommandRegistry(initialGlobalNames: readonly string[] = []) {
  const globalLayer = new Map<string, RegisteredDef>()
  const agentLayers = new Map<Agent, Map<string, RegisteredDef>>()

  for (const name of initialGlobalNames) {
    globalLayer.set(name, {
      name,
      description: `Global /${name}`,
      handler: () => ({ kind: 'success', text: `global:${name}` }),
    })
  }

  function effectiveFor(agent: Agent): Map<string, RegisteredDef> {
    const merged = new Map(globalLayer)
    const scoped = agentLayers.get(agent)
    if (scoped !== undefined) {
      for (const [k, v] of scoped) merged.set(k, v)
    }
    return merged
  }

  return {
    globalFace: {
      register(def: RegisteredDef): () => void {
        if (globalLayer.has(def.name)) throw new Error(`duplicate global command ${def.name}`)
        globalLayer.set(def.name, def)
        return () => { globalLayer.delete(def.name) }
      },
      list(agent: Agent) {
        return [...effectiveFor(agent).values()].map(d => ({ name: d.name, description: d.description }))
      },
    },
    faceForAgent(agent: Agent) {
      return {
        register(def: RegisteredDef): () => void {
          let layer = agentLayers.get(agent)
          if (layer === undefined) {
            layer = new Map()
            agentLayers.set(agent, layer)
          }
          if (layer.has(def.name)) throw new Error(`duplicate scoped command ${def.name}`)
          layer.set(def.name, def)
          return () => {
            layer?.delete(def.name)
            if (layer?.size === 0) agentLayers.delete(agent)
          }
        },
        list(target: Agent) {
          return [...effectiveFor(target).values()].map(d => ({ name: d.name, description: d.description }))
        },
      }
    },
    effectiveNames(agent: Agent): string[] {
      return [...effectiveFor(agent).keys()].sort()
    },
    scopedDef(agent: Agent, name: string): RegisteredDef | undefined {
      return agentLayers.get(agent)?.get(name)
    },
    globalNames(): string[] {
      return [...globalLayer.keys()].sort()
    },
  }
}

describe('conflict-free ACP backend slash command registration', () => {
  it('registers unique commands directly, aliases DSH collisions with backend prefix, and sanitizes plugin names', () => {
    const resolved = resolveBackendCommands({
      backendId: 'antigravity',
      backendLabel: 'Antigravity',
      slashPrefix: 'agy',
      dynamicReserved: new Set(['schedule', 'custom-host-cmd']),
      commands: [
        { name: '/grill-me', description: 'Challenge my plan', inputHint: 'Topic' },
        { name: 'plan', description: 'Antigravity plan mode' },
        { name: 'compact', description: 'Antigravity compact' },
        { name: 'goal', description: 'Antigravity goal' },
        { name: 'model', description: 'Backend model selector' },
        { name: 'file', description: 'Backend file picker' },
        { name: 'schedule', description: 'Antigravity schedule' },
        { name: 'acp-status', description: 'Must not collide with plugin namespace' },
        { name: 'commit-commands:commit', description: 'Commit helper' },
        { name: '  ', description: 'Ignored blank' },
      ],
    })

    const byWire = new Map(resolved.map(entry => [entry.wireName, entry]))
    expect(byWire.get('grill-me')).toMatchObject({
      dshName: 'grill-me',
      wireName: 'grill-me',
      aliased: false,
      avoidedCollision: false,
      inputHint: 'Topic',
    })
    expect(byWire.get('plan')).toMatchObject({
      dshName: 'agy-plan',
      wireName: 'plan',
      aliased: true,
      avoidedCollision: true,
    })
    expect(byWire.get('compact')?.dshName).toBe('agy-compact')
    expect(byWire.get('goal')?.dshName).toBe('agy-goal')
    // Client-owned commandUi contributions (`model`, `file`) are never shadowed.
    expect(byWire.get('model')?.dshName).toBe('agy-model')
    expect(byWire.get('file')?.dshName).toBe('agy-file')
    // Dynamically discovered Host commands (`schedule`) and plugin `/acp-*` commands are never shadowed.
    expect(byWire.get('schedule')?.dshName).toBe('agy-schedule')
    expect(byWire.get('acp-status')?.dshName).toBe('agy-acp-status')
    // Plugin command with `:` is sanitized for DSH COMMAND_NAME while preserving exact wireName.
    expect(byWire.get('commit-commands:commit')).toMatchObject({
      dshName: 'commit-commands-commit',
      wireName: 'commit-commands:commit',
      aliased: true,
      avoidedCollision: false,
    })
    for (const reserved of [...RESERVED_CLIENT_COMMAND_NAMES, ...RESERVED_HOST_BUILTIN_COMMAND_NAMES]) {
      expect(resolved.some(entry => entry.dshName === reserved)).toBe(false)
    }
  })

  it('scopes commands strictly per ACP agent, forwards leading /wireName + attachments, and cleans up on dispose', () => {
    const registry = createScopedCommandRegistry(['plan', 'compact', 'goal', 'acp-cmd'])
    const agyFake = createFakeAgent({ sessionId: 'sess_agy', provider: 'acp', model: 'antigravity', cwd: '/tmp' })
    const otherFake = createFakeAgent({ sessionId: 'sess_normal', provider: 'deepseek', model: 'deepseek-chat', cwd: '/tmp' })

    const followups: unknown[] = []
    ;(agyFake.agent as unknown as { followup: (m: unknown) => void }).followup = (m) => { followups.push(m) }
    ;(agyFake.agent.ctx as unknown as { get: (name: string) => unknown }).get = (name: string) => (
      name === 'commands' ? registry.faceForAgent(agyFake.agent) : undefined
    )

    let paused = false
    let promptOpen = false
    let supportsImg: boolean | undefined = true
    const registrar = new BackendCommandRegistrar({
      agent: agyFake.agent,
      backendId: 'antigravity',
      backendLabel: 'Antigravity',
      slashPrefix: 'agy',
      enabled: true,
      logger: silentLogger,
      getBinding: () => ({ paused, promptOpen }),
      supportsImages: () => supportsImg,
    })

    registrar.sync([
      { name: 'grill-me', description: 'Design interview', inputHint: 'Topic' },
      { name: 'plan', description: 'Antigravity plan' },
      { name: 'commit-commands:commit', description: 'Plugin commit' },
    ])

    // Agent-scoped isolation: visible on agyFake, completely absent on otherFake and global layer.
    expect(registry.effectiveNames(agyFake.agent)).toContain('grill-me')
    expect(registry.effectiveNames(agyFake.agent)).toContain('agy-plan')
    expect(registry.effectiveNames(agyFake.agent)).toContain('commit-commands-commit')
    expect(registry.effectiveNames(otherFake.agent)).not.toContain('grill-me')
    expect(registry.effectiveNames(otherFake.agent)).not.toContain('agy-plan')
    expect(registry.globalNames()).not.toContain('grill-me')

    // DSH's global /plan is untouched.
    expect(registry.scopedDef(agyFake.agent, 'plan')).toBeUndefined()

    // Execute /agy-plan with attachments -> sends canonical `/plan ...` first + attachments.
    const planCmd = registry.scopedDef(agyFake.agent, 'agy-plan')!
    expect(planCmd.input).toEqual({ hint: 'Optional arguments (or press Enter)', attachments: true })
    const imgBlock = { type: 'image', attachment: { id: 'img_1' } }
    const res1 = planCmd.handler({
      agent: agyFake.agent,
      rawInput: 'Design auth flow',
      attachments: [imgBlock],
      signal: new AbortController().signal,
    })
    expect(res1).toEqual({ kind: 'success' })
    expect(followups).toHaveLength(1)
    expect((followups[0] as { content: unknown[] }).content).toEqual([
      { type: 'text', text: '/plan Design auth flow' },
      imgBlock,
    ])

    // Execute sanitized plugin command with empty args -> sends exact `/commit-commands:commit`.
    const pluginCmd = registry.scopedDef(agyFake.agent, 'commit-commands-commit')!
    const res2 = pluginCmd.handler({
      agent: agyFake.agent,
      rawInput: '   ',
      attachments: [],
      signal: new AbortController().signal,
    })
    expect(res2).toEqual({ kind: 'success' })
    expect((followups[1] as { content: unknown[] }).content).toEqual([
      { type: 'text', text: '/commit-commands:commit' },
    ])

    // While paused -> refuses cleanly so composer keeps draft and attachments.
    paused = true
    const pausedRes = pluginCmd.handler({
      agent: agyFake.agent,
      rawInput: 'msg',
      attachments: [],
      signal: new AbortController().signal,
    })
    expect(pausedRes).toMatchObject({ kind: 'error' })

    // Unsupported images refused early.
    paused = false
    supportsImg = false
    const imgRes = planCmd.handler({
      agent: agyFake.agent,
      rawInput: '',
      attachments: [imgBlock],
      signal: new AbortController().signal,
    })
    expect(imgRes).toMatchObject({ kind: 'error' })

    // Running turn queues cleanly and returns a queued notice.
    supportsImg = true
    promptOpen = true
    const queuedRes = registry.scopedDef(agyFake.agent, 'grill-me')!.handler({
      agent: agyFake.agent,
      rawInput: 'review api',
      attachments: [],
      signal: new AbortController().signal,
    })
    expect(queuedRes).toMatchObject({ kind: 'success', text: expect.stringContaining('Queued /grill-me') })

    // Live toggle off removes all commands; toggle back on restores them; dispose clears permanently.
    registrar.setEnabled(false)
    expect(registry.effectiveNames(agyFake.agent)).not.toContain('grill-me')
    registrar.setEnabled(true)
    expect(registry.effectiveNames(agyFake.agent)).toContain('grill-me')
    registrar.dispose()
    expect(registry.effectiveNames(agyFake.agent)).not.toContain('grill-me')
    expect(registry.effectiveNames(agyFake.agent)).not.toContain('agy-plan')
  })

  it('hydrates Antigravity static commands at attach time with zero CLI spawn, updates on live commands, and caches across sessions', async () => {
    const registry = createScopedCommandRegistry(['plan', 'compact', 'goal'])
    const spawner = createRecordingSpawner()
    const agentsMap = new Map<string, Agent>()
    const agy1 = createFakeAgent({ sessionId: 'sess_agy_cold_1', agentPreset: 'acp-antigravity', cwd: '/tmp' })
    const agy2 = createFakeAgent({ sessionId: 'sess_agy_cold_2', agentPreset: 'acp-antigravity', cwd: '/tmp' })
    for (const fake of [agy1, agy2]) {
      ;(fake.agent.ctx as unknown as { get: (name: string) => unknown }).get = (name: string) => (
        name === 'commands' ? registry.faceForAgent(fake.agent) : undefined
      )
      agentsMap.set(fake.sessionId, fake.agent)
    }

    const ctx = {
      logger: silentLogger,
      get: (name: string) => {
        if (name === 'agents') return { list: () => [...agentsMap.values()], get: (id: string) => agentsMap.get(String(id)) }
        if (name === 'commands') return registry.globalFace
        return undefined
      },
      effect: () => () => {},
      inject: (_deps: string[], fn: (child: unknown) => void) => fn({
        get: (name: string) => (name === 'commands' ? registry.globalFace : undefined),
        effect: (fn2: () => () => void) => fn2(),
      }),
    }

    const config = resolveConfig({
      includeBuiltins: false,
      registerPresets: false,
      registerBackendCommands: true,
      backends: {
        antigravity: {
          command: process.execPath,
          args: [FAKE_ACP_PATH],
          env: { FAKE_ACP_MODE: 'default' },
        },
      },
    })
    const bridge = new AcpBridgeService(ctx as never, config)
    // Inject recording spawner to verify zero CLI spawns on attach.
    ;(bridge as unknown as { spawner: unknown }).spawner = spawner
    await bridge.start()

    // Attach session 1 — static Antigravity commands are registered immediately without spawning.
    bridge.onAgentCreated({ agent: agy1.agent })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(spawner.pids).toHaveLength(0)
    expect(registry.effectiveNames(agy1.agent)).toContain('grill-me')
    expect(registry.effectiveNames(agy1.agent)).toContain('agy-plan')
    expect(registry.effectiveNames(agy1.agent)).toContain('agy-compact')
    expect(registry.scopedDef(agy1.agent, 'plan')).toBeUndefined()

    // Trigger live turn emitting `available_commands_update` (adds `commit-commands:commit`).
    const binding1 = bridge.bindingFor(agy1.sessionId as never)!
    const ac = new AbortController()
    await binding1.ensurePrompt('/scenario agy-slash-commands', ac.signal)
    for await (const _chunk of binding1.consume(ac.signal)) { /* drain */ }

    expect(registry.effectiveNames(agy1.agent)).toContain('commit-commands-commit')
    expect(registry.effectiveNames(agy1.agent)).toContain('agy-model')
    expect(registry.effectiveNames(agy1.agent)).not.toContain('model')

    // Brand-new session 2 in the same cwd immediately inherits the cached workspace commands without spawning!
    const spawnsBefore = spawner.pids.length
    bridge.onAgentCreated({ agent: agy2.agent })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(spawner.pids).toHaveLength(spawnsBefore)
    expect(registry.effectiveNames(agy2.agent)).toContain('commit-commands-commit')
    expect(registry.effectiveNames(agy2.agent)).toContain('grill-me')

    // Missing worktree session under `<cwd>/.agents/worktrees/<name>` also inherits parent repo cached commands without spawning!
    const agyMissingWt = createFakeAgent({
      sessionId: 'sess_agy_missing_wt',
      agentPreset: 'acp-antigravity',
      cwd: '/tmp/.agents/worktrees/dsh-deleted-wt',
    })
    ;(agyMissingWt.agent.ctx as unknown as { get: (name: string) => unknown }).get = (name: string) => (
      name === 'commands' ? registry.faceForAgent(agyMissingWt.agent) : undefined
    )
    agentsMap.set(agyMissingWt.sessionId, agyMissingWt.agent)
    bridge.onAgentCreated({ agent: agyMissingWt.agent })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(spawner.pids).toHaveLength(spawnsBefore)
    expect(registry.effectiveNames(agyMissingWt.agent)).toContain('commit-commands-commit')

    // Disabling registerBackendCommands live via reconfigure unregisters from all active sessions.
    await bridge.reconfigure({ ...config, registerBackendCommands: false })
    expect(registry.effectiveNames(agy1.agent)).not.toContain('grill-me')
    expect(registry.effectiveNames(agy2.agent)).not.toContain('grill-me')

    await bridge.dispose()
  })
})
