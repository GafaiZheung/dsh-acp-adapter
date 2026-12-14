import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AcpSessionOption } from '../../src/acp/interaction'
import { AcpSessionBinding } from '../../src/bindings'
import { AcpBridgeService } from '../../src/bridge'
import { SessionDiagnostics } from '../../src/bridge/diagnostics'
import { resolveConfig } from '../../src/config'
import { registerAcpRemotes } from '../../src/remotes'
import { AcpCacheStore, AcpSessionStore } from '../../src/storage'
import {
  directoryExists,
  inspectLinkedWorktree,
  parseCreatedWorktreeProjection,
  parseForgeWorktreeRecord,
  resolveWorktreeAdditionalDirectories,
} from '../../src/worktree'
import { createRecordingSpawner, FAKE_ACP_PATH } from '../helpers'
import { backend as makeBackend, createFakeAgent, memoryStore, silentLogger } from './fixtures'

const disposers: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) {
    await Promise.resolve(dispose()).catch(() => {})
  }
})

function createTempGitWorktreeFixture(): {
  root: string
  repoRoot: string
  commonDir: string
  worktreePath: string
  worktreeSubdir: string
  submodulePath: string
} {
  const rawRoot = mkdtempSync(join(tmpdir(), 'dsh-acp-wt-'))
  const root = realpathSync(rawRoot)
  disposers.push(() => rmSync(root, { recursive: true, force: true }))

  const repoRoot = join(root, 'repo')
  const commonDir = join(repoRoot, '.git')
  const wtAdminDir = join(commonDir, 'worktrees', 'dsh-feat')
  const worktreePath = join(repoRoot, '.agents', 'worktrees', 'dsh-feat')
  const worktreeSubdir = join(worktreePath, 'packages', 'app')
  const subAdminDir = join(commonDir, 'modules', 'sub')
  const submodulePath = join(repoRoot, 'sub')

  mkdirSync(wtAdminDir, { recursive: true })
  mkdirSync(worktreeSubdir, { recursive: true })
  mkdirSync(subAdminDir, { recursive: true })
  mkdirSync(submodulePath, { recursive: true })

  writeFileSync(join(wtAdminDir, 'commondir'), '../..\n', 'utf8')
  writeFileSync(join(worktreePath, '.git'), `gitdir: ${wtAdminDir}\n`, 'utf8')
  writeFileSync(join(submodulePath, '.git'), `gitdir: ${subAdminDir}\n`, 'utf8')

  return { root, repoRoot, commonDir, worktreePath, worktreeSubdir, submodulePath }
}

describe('linked Git worktree inspection and Forge record parsing', () => {
  it('identifies linked Git worktrees and excludes main checkouts and submodules', () => {
    const fx = createTempGitWorktreeFixture()

    expect(inspectLinkedWorktree(fx.repoRoot)).toBeUndefined()
    expect(resolveWorktreeAdditionalDirectories(fx.repoRoot)).toEqual([])

    expect(inspectLinkedWorktree(fx.submodulePath)).toBeUndefined()
    expect(resolveWorktreeAdditionalDirectories(fx.submodulePath)).toEqual([])

    const info = inspectLinkedWorktree(fx.worktreeSubdir)
    expect(info).toEqual({
      worktreeRoot: fx.worktreePath,
      gitDir: join(fx.commonDir, 'worktrees', 'dsh-feat'),
      commonDir: fx.commonDir,
      repositoryRoot: fx.repoRoot,
    })
    expect(resolveWorktreeAdditionalDirectories(fx.worktreeSubdir)).toEqual([fx.commonDir])
  })

  it('validates Forge worktree plugin record payloads defensively', () => {
    expect(parseForgeWorktreeRecord({ action: 'request', from: 'main' })).toEqual({ action: 'request', from: 'main' })
    expect(parseForgeWorktreeRecord({ action: 'request', from: null })).toEqual({ action: 'request', from: null })
    expect(parseForgeWorktreeRecord({ action: 'cancel' })).toEqual({ action: 'cancel' })
    expect(parseForgeWorktreeRecord({ action: 'restored' })).toEqual({ action: 'restored' })
    expect(parseForgeWorktreeRecord({ action: 'unknown' })).toBeUndefined()
    expect(parseForgeWorktreeRecord(null)).toBeUndefined()
  })

  it('extracts recorded worktree projections and checks directory existence safely', () => {
    const fx = createTempGitWorktreeFixture()
    expect(directoryExists(fx.worktreePath)).toBe(true)
    expect(directoryExists(join(fx.root, 'missing-dir'))).toBe(false)
    expect(directoryExists('relative/path')).toBe(false)

    const fromForge = parseCreatedWorktreeProjection({
      forgeWorktree: {
        path: fx.worktreePath,
        branch: 'dsh-feat',
        repositoryRoot: fx.repoRoot,
      },
    }, fx.worktreeSubdir)
    expect(fromForge).toEqual({
      path: fx.worktreePath,
      branch: 'dsh-feat',
      repositoryRoot: fx.repoRoot,
    })

    const fromWorktreeList = parseCreatedWorktreeProjection({
      forgeWorktree: null,
      worktree: [
        { worktree: { path: fx.worktreePath, branch: 'dsh-feat', repositoryRoot: fx.repoRoot }, owned: true },
      ],
    }, fx.worktreePath)
    expect(fromWorktreeList).toEqual({
      path: fx.worktreePath,
      branch: 'dsh-feat',
      repositoryRoot: fx.repoRoot,
    })

    // Outside the recorded worktree -> undefined.
    expect(parseCreatedWorktreeProjection({
      forgeWorktree: { path: fx.worktreePath, branch: 'dsh-feat', repositoryRoot: fx.repoRoot },
    }, fx.repoRoot)).toBeUndefined()
  })
})

describe('DSH worktree integration: dynamic cwd sync, restoration, and additionalDirectories', () => {
  it('silently rebinds a blank session from repoRoot to a newly checked-out worktree while preserving options and passing additionalDirectories', async () => {
    const fx = createTempGitWorktreeFixture()
    const spawner = createRecordingSpawner()
    const storage = memoryStore()
    const cacheStore = new AcpCacheStore(undefined, silentLogger)
    const diagnostics = new SessionDiagnostics(20)
    let effectiveCwd = fx.repoRoot

    const fake = createFakeAgent({
      sessionId: 'sess_wt_preturn',
      provider: 'acp',
      model: 'codex',
      cwd: fx.repoRoot,
    })
    const binding = new AcpSessionBinding({
      sessionId: fake.sessionId as never,
      agent: fake.agent,
      backend: makeBackend({
        id: 'codex',
        label: 'Codex CLI',
        command: process.execPath,
        args: [FAKE_ACP_PATH],
        env: {
          FAKE_ACP_MODE: 'resume-resets-options',
          FAKE_ACP_CAPS: JSON.stringify({ sessionCapabilities: { additionalDirectories: {} } }),
        },
      }),
      cwd: fx.repoRoot,
      spawner,
      storage,
      cacheStore,
      diagnostics,
      approval: undefined,
      logger: silentLogger,
      liveClientCount: () => 0,
      maxConcurrentSessions: 4,
      onClientStateChange: () => {},
      resolveCurrentCwd: async () => effectiveCwd,
    })
    disposers.push(() => binding.dispose())

    const signal = new AbortController().signal
    // User configures options on the blank session in repoRoot before ticking "New worktree".
    await binding.selectOption('model', 'large', signal)
    await binding.selectOption('thought_level', 'xhigh', signal)
    await binding.selectOption('mode', 'review', signal)
    const pidBefore = binding.clientProcessId
    expect(pidBefore).toBeDefined()

    // Forge creates the linked worktree and commits `working-directory/change` just before Turn 1.
    effectiveCwd = fx.worktreePath
    await binding.ensurePrompt('Implement feature in worktree', signal, 1)
    for await (const _chunk of binding.consume(signal)) { /* drain */ }

    expect(binding.cwd).toBe(fx.worktreePath)
    expect(binding.clientProcessId).not.toBe(pidBefore)
    // Pre-first-turn worktree checkout must NOT show a noisy context_reset warning.
    expect(binding.notice).toBeUndefined()

    const newCalls = spawner.messages.filter(m => m.raw['method'] === 'session/new')
    const worktreeNew = newCalls.at(-1)?.raw['params'] as Record<string, unknown>
    expect(worktreeNew['cwd']).toBe(fx.worktreePath)
    expect(worktreeNew['additionalDirectories']).toEqual([fx.commonDir])

    // All user-selected options must be preserved and restored inside the worktree session.
    const liveOptions = binding.confirmedOptions ?? []
    expect(liveOptions.find(o => o.category === 'model')?.currentValue).toBe('large')
    expect(liveOptions.find(o => o.category === 'thought_level')?.currentValue).toBe('xhigh')
    expect(liveOptions.find(o => o.category === 'mode')?.currentValue).toBe('review')
  })

  it('omits additionalDirectories when the backend does not advertise sessionCapabilities.additionalDirectories', async () => {
    const fx = createTempGitWorktreeFixture()
    const spawner = createRecordingSpawner()
    const fake = createFakeAgent({ sessionId: 'sess_wt_no_cap', provider: 'acp', model: 'antigravity', cwd: fx.worktreePath })
    const binding = new AcpSessionBinding({
      sessionId: fake.sessionId as never,
      agent: fake.agent,
      backend: makeBackend({
        id: 'antigravity',
        label: 'Antigravity',
        command: process.execPath,
        args: [FAKE_ACP_PATH],
      }),
      cwd: fx.worktreePath,
      spawner,
      storage: memoryStore(),
      approval: undefined,
      logger: silentLogger,
      liveClientCount: () => 0,
      maxConcurrentSessions: 4,
      onClientStateChange: () => {},
    })
    disposers.push(() => binding.dispose())

    await binding.ensureClient(new AbortController().signal)
    const newParams = spawner.messages.find(m => m.raw['method'] === 'session/new')?.raw['params'] as Record<string, unknown>
    expect(newParams['cwd']).toBe(fx.worktreePath)
    expect(newParams).not.toHaveProperty('additionalDirectories')
  })

  it('raises context_reset on mid-session cwd switch (continueInProject), clears it on the next turn, and recycles on same-path worktree restore while preserving acpSessionId', async () => {
    const fx = createTempGitWorktreeFixture()
    const spawner = createRecordingSpawner()
    const storage = memoryStore()
    let effectiveCwd = fx.worktreePath

    const fake = createFakeAgent({
      sessionId: 'sess_wt_mid',
      provider: 'acp',
      model: 'antigravity',
      cwd: fx.worktreePath,
    })
    const binding = new AcpSessionBinding({
      sessionId: fake.sessionId as never,
      agent: fake.agent,
      backend: makeBackend({
        id: 'antigravity',
        label: 'Antigravity',
        command: process.execPath,
        args: [FAKE_ACP_PATH],
        env: { FAKE_ACP_MODE: 'resume-resets-options' },
      }),
      cwd: fx.worktreePath,
      spawner,
      storage,
      approval: undefined,
      logger: silentLogger,
      liveClientCount: () => 0,
      maxConcurrentSessions: 4,
      onClientStateChange: () => {},
      resolveCurrentCwd: async () => effectiveCwd,
    })
    disposers.push(() => binding.dispose())

    const signal = new AbortController().signal
    await binding.selectOption('model', 'large', signal)
    await binding.ensurePrompt('Turn 1 in worktree', signal, 1)
    for await (const _chunk of binding.consume(signal)) { /* drain */ }

    const pidInWorktree = binding.clientProcessId
    const sessionIdInWorktree = binding.acpSessionIdValue
    expect(sessionIdInWorktree).toBeDefined()

    // Same-path worktree restoration recycles the process (fresh inode) while keeping acpSessionId.
    await binding.handleWorktreeRestored()
    expect(binding.hasLiveClient).toBe(false)
    expect(binding.acpSessionIdValue).toBe(sessionIdInWorktree)
    expect(binding.notice).toBeUndefined()

    await binding.ensureClient(signal)
    expect(binding.clientProcessId).not.toBe(pidInWorktree)
    expect(spawner.messages.some(m => m.raw['method'] === 'session/resume')).toBe(true)

    // Mid-session switch back to project root (Forge "continueInProject").
    effectiveCwd = fx.repoRoot
    await binding.syncWorkingDirectory(fx.repoRoot)
    expect(binding.cwd).toBe(fx.repoRoot)
    expect(binding.acpSessionIdValue).toBeUndefined()
    expect(binding.notice?.reason).toBe('context_reset')
    expect(binding.selectedOptionsSnapshot.model).toBe('large')

    // Sending the next turn auto-clears the prior context_reset notice and starts fresh in repoRoot.
    await binding.ensurePrompt('Turn 2 in repo root', signal, 2)
    for await (const _chunk of binding.consume(signal)) { /* drain */ }
    expect(binding.notice).toBeUndefined()
    expect(binding.confirmedOptions?.find(o => o.category === 'model')?.currentValue).toBe('large')
  })

  it('wires bridge.onWorkingDirectoryChanged and bridge.onForgeWorktreeEvent cleanly', async () => {
    const fx = createTempGitWorktreeFixture()
    const fake = createFakeAgent({ sessionId: 'sess_bridge_wt', agentPreset: 'acp-antigravity', cwd: fx.repoRoot })
    let currentDir = fx.repoRoot
    const ctx = {
      logger: silentLogger,
      get: (name: string) => {
        if (name === 'agents') return { list: () => [fake.agent], get: () => fake.agent }
        if (name === 'workingDirectory') return { get: () => currentDir, ensure: async () => currentDir }
        if (name === 'subprocess') return { resolveExecutable: async () => process.execPath, spawn: () => { throw new Error('unused') } }
        return undefined
      },
      effect: () => () => {},
      on: () => () => {},
    } as unknown as Context

    const bridge = new AcpBridgeService(ctx, resolveConfig({
      backends: { antigravity: { command: process.execPath, args: [FAKE_ACP_PATH], label: 'Antigravity' } },
      registerPresets: false,
    }))
    disposers.push(() => bridge.dispose())
    await bridge.start()
    bridge.onAgentCreated({ agent: fake.agent })
    await vi.waitFor(() => expect(bridge.bindingFor('sess_bridge_wt' as never)).toBeDefined())

    const binding = bridge.bindingFor('sess_bridge_wt' as never)!
    expect(binding.cwd).toBe(fx.repoRoot)

    currentDir = fx.worktreePath
    bridge.onWorkingDirectoryChanged('sess_bridge_wt' as never, fx.worktreePath)
    await vi.waitFor(() => expect(binding.cwd).toBe(fx.worktreePath))

    const restoreSpy = vi.spyOn(binding, 'handleWorktreeRestored')
    bridge.onForgeWorktreeEvent('sess_bridge_wt' as never, { action: 'request', from: 'main' })
    await Promise.resolve()
    expect(restoreSpy).not.toHaveBeenCalled()

    bridge.onForgeWorktreeEvent('sess_bridge_wt' as never, { action: 'restored' })
    await vi.waitFor(() => expect(restoreSpy).toHaveBeenCalledTimes(1))
  })

  it('shares cached model/mode catalogs from repositoryRoot to a linked worktree session', async () => {
    const fx = createTempGitWorktreeFixture()
    const ctx = new Context()
    const mainAgent = createFakeAgent({ provider: 'acp', model: 'antigravity', sessionId: 'main_sess', cwd: fx.repoRoot }).agent
    const wtAgent = createFakeAgent({ provider: 'acp', model: 'antigravity', sessionId: 'wt_sess', cwd: fx.worktreePath }).agent
    const discovery: AcpSessionOption[] = [
      { id: 'model', name: 'Model', category: 'model', currentValue: 'gemini-4', options: [{ value: 'gemini-4', name: 'Gemini 4' }] },
      { id: 'mode', name: 'Mode', category: 'mode', currentValue: 'auto', options: [{ value: 'auto', name: 'Auto' }] },
    ]
    const loadOptions = vi.fn(async () => ({ options: discovery, confirmed: false }))
    const bridge = {
      async bindingForCommand(agent: typeof mainAgent) {
        return {
          cwd: agent === mainAgent ? fx.repoRoot : fx.worktreePath,
          paused: false,
          promptOpen: false,
          confirmedOptions: undefined,
          syncLatestCwd: async () => {},
          loadOptions,
        }
      },
    } as unknown as AcpBridgeService
    ctx.provide('typert', { register: (_c: { invocations: TypertRemoteContribution['descriptors'] }) => () => {} } as unknown as Context['typert'])
    registerAcpRemotes(ctx, bridge)
    const service = await vi.waitFor(() => {
      const remote = ctx.get('acpComposer', false)
      expect(remote).toBeDefined()
      return remote as { list(agent: typeof mainAgent, backend: string, fresh: boolean, signal: AbortSignal): Promise<Record<string, unknown>> }
    })

    const signal = new AbortController().signal
    expect((await service.list(mainAgent, 'antigravity', false, signal)).source).toBe('discovery')
    expect(loadOptions).toHaveBeenCalledTimes(1)

    // Linked worktree session immediately hits the parent repository's warm catalog cache!
    const wtCached = await service.list(wtAgent, 'antigravity', false, signal)
    expect(wtCached).toMatchObject({
      source: 'cache',
      model: { currentValue: 'gemini-4' },
      mode: { currentValue: 'auto' },
    })
    expect(loadOptions).toHaveBeenCalledTimes(1)
  })

  it('preserves missing worktree cwd for DSH Forge restoration instead of reverting via workingDirectory.ensure, then resumes after restore or resets after continueInProject', async () => {
    const fx = createTempGitWorktreeFixture()
    const spawner = createRecordingSpawner()
    let currentDir = fx.worktreePath
    const acpFake = createFakeAgent({
      sessionId: 'sess_missing_wt',
      agentPreset: 'acp-antigravity',
      provider: 'acp',
      model: 'antigravity',
      cwd: fx.repoRoot,
      messages: [{ role: 'assistant', content: [{ type: 'text', text: 'Earlier turn in worktree' }] }],
    })
    const nativeFake = createFakeAgent({
      sessionId: 'sess_native_wt',
      agentPreset: 'default',
      provider: 'deepseek',
      model: 'deepseek-chat',
      cwd: fx.repoRoot,
    })

    // Simulate real DSH WorkingDirectoryService: `get` is read-only, while `ensure`
    // mutates `currentDir` back to `header.cwd` when the directory is missing!
    const ensureSpy = vi.fn(async () => {
      if (!directoryExists(currentDir)) currentDir = fx.repoRoot
      return currentDir
    })
    const storageMemory = new Map<string, unknown>([
      ['sess_missing_wt', {
        backend: 'antigravity',
        acpSessionId: 'agy-saved-wt-session',
        cwd: fx.worktreePath,
        createdAt: Date.now() - 10_000,
        lastUsedAt: Date.now() - 5_000,
        selectedOptions: { model: 'large', mode: 'review' },
      }],
    ])
    const storageDomain = {
      open: async (spec: { name: string }) => {
        if (spec.name === 'acp_bridge') {
          return {
            table: () => ({
              get: (k: string) => storageMemory.get(k),
              put: async (k: string, v: unknown) => { storageMemory.set(k, v) },
              delete: async (k: string) => { storageMemory.delete(k) },
            }),
            close: async () => {},
          }
        }
        const catalogs = new Map<string, unknown>()
        const prefs = new Map<string, unknown>()
        return {
          table: (name: string) => {
            const map = name === 'catalogs' ? catalogs : prefs
            return {
              get: (k: string) => map.get(k),
              put: async (k: string, v: unknown) => { map.set(k, v) },
              delete: async (k: string) => { map.delete(k) },
              entries: () => map.entries(),
            }
          },
          close: async () => {},
        }
      },
    }
    const forgeProjection = {
      path: fx.worktreePath,
      branch: 'dsh-feat',
      repositoryRoot: fx.repoRoot,
    }
    const projectionHandle = { dispose: vi.fn(async () => {}), stateOf: () => null, readerFor: () => () => null }
    const ctx = {
      logger: silentLogger,
      get: (name: string) => {
        if (name === 'agents') {
          return {
            list: () => [acpFake.agent, nativeFake.agent],
            get: (id: unknown) => String(id) === 'sess_missing_wt' ? acpFake.agent : String(id) === 'sess_native_wt' ? nativeFake.agent : undefined,
          }
        }
        if (name === 'workingDirectory') return { get: () => currentDir, ensure: ensureSpy }
        if (name === 'sessionProjections') {
          return {
            register: async () => projectionHandle,
            snapshot: () => ({ values: { forgeWorktree: forgeProjection } }),
          }
        }
        if (name === 'storageDomain') return storageDomain
        if (name === 'subprocess') {
          return {
            resolveExecutable: async () => process.execPath,
            spawn: (spec: Parameters<typeof spawner.spawn>[0]) => {
              const handle = spawner.spawn({
                argv: spec.argv,
                cwd: spec.cwd,
                env: spec.env,
                graceMs: spec.graceMs ?? 5_000,
                stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 16_384 } },
              })
              return {
                stdin: handle.stdin,
                stdout: handle.stdout,
                done: handle.done,
                collected: { stderr: { readFrom: () => ({ text: handle.readStderrTail() }) } },
                terminate: () => handle.terminate(),
                waitForExit: (s?: AbortSignal) => handle.waitForExit(s),
                pid: handle.processId?.(),
              }
            },
          }
        }
        return undefined
      },
      effect: () => () => {},
      on: () => () => {},
    } as unknown as Context

    const bridge = new AcpBridgeService(ctx, resolveConfig({
      backends: {
        antigravity: {
          command: process.execPath,
          args: [FAKE_ACP_PATH],
          label: 'Antigravity',
          env: { FAKE_ACP_MODE: 'resume-resets-options' },
        },
      },
      registerPresets: false,
    }))
    disposers.push(() => bridge.dispose())
    await bridge.start()

    // Seed warm repository-root catalog cache (as if the user ran earlier turns in this repo).
    const fingerprint = bridge.readinessFingerprint('antigravity')
    await bridge.cacheStore.putCatalog({
      key: JSON.stringify(['antigravity', fingerprint, fx.repoRoot]),
      backend: 'antigravity',
      executableFingerprint: fingerprint,
      cwd: fx.repoRoot,
      model: { currentValue: 'large', options: [{ value: 'large', name: 'Large' }] },
      mode: { currentValue: 'review', options: [{ value: 'review', name: 'Review' }] },
      updatedAt: Date.now(),
    })

    // Delete the worktree directory (simulating manual deletion or archive auto-cleanup).
    rmSync(fx.worktreePath, { recursive: true, force: true })
    expect(directoryExists(fx.worktreePath)).toBe(false)

    // Reopen / resume the ACP session: must read cwd via `workingDirectory.get()` without calling `ensure()`.
    bridge.onAgentCreated({ agent: acpFake.agent, source: 'resume' })
    await vi.waitFor(() => expect(bridge.bindingFor('sess_missing_wt' as never)).toBeDefined())
    const binding = bridge.bindingFor('sess_missing_wt' as never)!

    expect(ensureSpy).not.toHaveBeenCalled()
    expect(currentDir).toBe(fx.worktreePath)
    expect(binding.cwd).toBe(fx.worktreePath)
    expect(binding.acpSessionIdValue).toBe('agy-saved-wt-session')
    expect(binding.notice).toBeUndefined()
    expect(bridge.missingWorktreeFor(acpFake.agent, binding.cwd)).toEqual(forgeProjection)

    // Guarding `working-directory/access`:
    // 1. `ensure()` (`path === null`) on this ACP session returns the worktree path without calling `next()`.
    const signal = new AbortController().signal
    const nextEnsure = vi.fn(async () => fx.repoRoot)
    await expect(bridge.onWorkingDirectoryAccess({ agent: acpFake.agent, path: null, signal }, nextEnsure)).resolves.toBe(fx.worktreePath)
    expect(nextEnsure).not.toHaveBeenCalled()

    // 2. Non-ACP sessions pass straight through to `next()`.
    const nextNative = vi.fn(async () => fx.repoRoot)
    await expect(bridge.onWorkingDirectoryAccess({ agent: nativeFake.agent, path: null, signal }, nextNative)).resolves.toBe(fx.repoRoot)
    expect(nextNative).toHaveBeenCalledTimes(1)

    // 3. Explicit `workingDirectory.set()` (e.g. Forge `continueInProject`, `path !== null`) passes straight through!
    const nextExplicitSet = vi.fn(async () => fx.repoRoot)
    await expect(bridge.onWorkingDirectoryAccess({ agent: acpFake.agent, path: fx.repoRoot, signal }, nextExplicitSet)).resolves.toBe(fx.repoRoot)
    expect(nextExplicitSet).toHaveBeenCalledTimes(1)

    // Composer list & sessionState stay quiet while worktree is missing: warm repo cache hits, no CLI spawn, no red error!
    const remoteCtx = new Context()
    remoteCtx.provide('typert', { register: () => () => {} } as unknown as Context['typert'])
    registerAcpRemotes(remoteCtx, bridge)
    const composer = await vi.waitFor(() => {
      const remote = remoteCtx.get('acpComposer', false)
      expect(remote).toBeDefined()
      return remote as {
        list(agent: typeof acpFake.agent, backend: string, fresh: boolean, s: AbortSignal): Promise<Record<string, unknown>>
        sessionState(agent: typeof acpFake.agent, backend: string, s: AbortSignal): Record<string, unknown>
      }
    })
    const listed = await composer.list(acpFake.agent, 'antigravity', true, signal)
    expect(listed).toMatchObject({
      source: 'cache',
      worktreeMissing: true,
      modelStatus: 'ready',
      modeStatus: 'ready',
      model: { currentValue: 'large' },
      mode: { currentValue: 'review' },
    })
    expect(listed).not.toHaveProperty('problem')
    expect(spawner.pids).toHaveLength(0)
    expect(composer.sessionState(acpFake.agent, 'antigravity', signal)).toMatchObject({
      cwd: fx.worktreePath,
      worktreeMissing: true,
    })

    // Direct CLI connection attempt while worktree is missing fails cleanly with ACP_WORKTREE_MISSING without spawning.
    await expect(binding.ensureClient(signal)).rejects.toMatchObject({
      code: 'ACP_WORKTREE_MISSING',
      recoverable: true,
    })
    expect(spawner.pids).toHaveLength(0)
    expect(binding.acpSessionIdValue).toBe('agy-saved-wt-session')

    // Forge restores the worktree at the same path and emits `{ action: 'restored' }`!
    const stateChanges = vi.fn()
    const unsub = binding.onStateChange(stateChanges)
    mkdirSync(fx.worktreePath, { recursive: true })
    writeFileSync(join(fx.worktreePath, '.git'), `gitdir: ${join(fx.commonDir, 'worktrees', 'dsh-feat')}\n`, 'utf8')
    bridge.onForgeWorktreeEvent('sess_missing_wt' as never, { action: 'restored' })
    await vi.waitFor(() => expect(stateChanges).toHaveBeenCalledTimes(1))
    unsub()

    expect(bridge.missingWorktreeFor(acpFake.agent, binding.cwd)).toBeUndefined()
    expect(composer.sessionState(acpFake.agent, 'antigravity', signal)).not.toHaveProperty('worktreeMissing')

    // Now `working-directory/access` passes through to `next()` and the next turn resumes the saved ACP session!
    const nextAfterRestore = vi.fn(async () => fx.worktreePath)
    await expect(bridge.onWorkingDirectoryAccess({ agent: acpFake.agent, path: null, signal }, nextAfterRestore)).resolves.toBe(fx.worktreePath)
    expect(nextAfterRestore).toHaveBeenCalledTimes(1)

    await binding.ensurePrompt('Continue after worktree restore', signal, 2)
    for await (const _chunk of binding.consume(signal)) { /* drain */ }
    expect(binding.cwd).toBe(fx.worktreePath)
    expect(binding.notice).toBeUndefined()
    expect(spawner.messages.some(m => m.raw['method'] === 'session/resume')).toBe(true)

    // Finally, if the user explicitly clicks Forge "Continue in project", cwd switches to repoRoot with context_reset.
    currentDir = fx.repoRoot
    bridge.onWorkingDirectoryChanged('sess_missing_wt' as never, fx.repoRoot)
    await vi.waitFor(() => expect(binding.cwd).toBe(fx.repoRoot))
    expect(binding.acpSessionIdValue).toBeUndefined()
    expect(binding.notice?.reason).toBe('context_reset')
    expect(binding.selectedOptionsSnapshot).toEqual({ model: 'large', mode: 'review' })
  })
})

describe('idle process recycle and transient notice auto-clear', () => {
  it('silently recycles idle Antigravity processes without raising a dock notice, renews idle timer on selectOption, and restores options on next turn', async () => {
    const spawner = createRecordingSpawner()
    const storage = new AcpSessionStore(undefined, silentLogger)
    const diagnostics = new SessionDiagnostics(20)
    const fake = createFakeAgent({ sessionId: 'sess_idle_agy', provider: 'acp', model: 'antigravity', cwd: '/tmp' })
    const binding = new AcpSessionBinding({
      sessionId: fake.sessionId as never,
      agent: fake.agent,
      backend: makeBackend({
        id: 'antigravity',
        label: 'Antigravity',
        command: process.execPath,
        args: [FAKE_ACP_PATH],
        env: { FAKE_ACP_MODE: 'resume-resets-options' },
        idleTimeoutMs: 120,
      }),
      cwd: '/tmp',
      spawner,
      storage,
      diagnostics,
      approval: undefined,
      logger: silentLogger,
      liveClientCount: () => 0,
      maxConcurrentSessions: 4,
      onClientStateChange: () => {},
    })
    disposers.push(() => binding.dispose())

    const signal = new AbortController().signal
    await binding.selectOption('model', 'large', signal)
    expect(binding.hasLiveClient).toBe(true)

    // Interacting with options halfway through resets the idle timer.
    await new Promise(resolve => setTimeout(resolve, 70))
    await binding.selectOption('mode', 'review', signal)
    expect(binding.hasLiveClient).toBe(true)

    // After full idle timeout elapses, process is recycled cleanly with diagnostics but NO dock notice!
    await vi.waitFor(() => expect(binding.hasLiveClient).toBe(false), { timeout: 1_500 })
    expect(binding.notice).toBeUndefined()
    expect(diagnostics.recent('sess_idle_agy').some(entry => entry.kind === 'recycle' && entry.message.includes('Recycled idle Antigravity'))).toBe(true)

    // Next turn transparently reconnects and restores persisted options.
    await binding.ensurePrompt('Hello after idle recycle', signal, 1)
    for await (const _chunk of binding.consume(signal)) { /* drain */ }
    expect(binding.hasLiveClient).toBe(true)
    expect(binding.notice).toBeUndefined()
    expect(binding.confirmedOptions?.find(o => o.category === 'model')?.currentValue).toBe('large')
    expect(binding.confirmedOptions?.find(o => o.category === 'mode')?.currentValue).toBe('review')
  })

  it('auto-clears cancel_recycle upon reconnect and preserves a fresh resume_fallback raised during ensurePrompt', async () => {
    const spawner = createRecordingSpawner()
    const storage = new AcpSessionStore(undefined, silentLogger)
    const fake = createFakeAgent({ sessionId: 'sess_notice_clear', provider: 'acp', model: 'codex', cwd: '/tmp' })
    const binding = new AcpSessionBinding({
      sessionId: fake.sessionId as never,
      agent: fake.agent,
      backend: makeBackend({
        id: 'codex',
        label: 'Codex',
        command: process.execPath,
        args: [FAKE_ACP_PATH],
        env: { FAKE_ACP_MODE: 'interrupt-wait' },
      }),
      cwd: '/tmp',
      spawner,
      storage,
      approval: undefined,
      logger: silentLogger,
      liveClientCount: () => 0,
      maxConcurrentSessions: 4,
      onClientStateChange: () => {},
    })
    disposers.push(() => binding.dispose())

    const ac = new AbortController()
    await binding.ensurePrompt('/scenario interrupt-wait', ac.signal, 1)
    ac.abort()
    for await (const _chunk of binding.consume(ac.signal)) { /* drain */ }
    await vi.waitFor(() => expect(binding.notice?.reason).toBe('cancel_recycle'), { timeout: 1_500 })

    // Reconnecting clears the transient cancel_recycle notice automatically once session_ready lands.
    await binding.ensureClient(new AbortController().signal)
    expect(binding.notice).toBeUndefined()

    // Manual fresh restart sets manual_restart, which auto-clears when the next prompt begins.
    await binding.restart(true)
    expect(binding.notice?.reason).toBe('manual_restart')
    const turn2 = new AbortController()
    await binding.ensurePrompt('/scenario text-and-thought', turn2.signal, 2)
    for await (const _chunk of binding.consume(turn2.signal)) { /* drain */ }
    expect(binding.notice).toBeUndefined()
  })

  it('retains a fresh resume_fallback notice raised during ensurePrompt until the following turn', async () => {
    const spawner = createRecordingSpawner()
    const storage = new AcpSessionStore(undefined, silentLogger)
    await storage.put('sess_fallback_keep', {
      backend: 'antigravity',
      acpSessionId: 'stale-session-id',
      cwd: '/tmp',
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    })
    const fake = createFakeAgent({ sessionId: 'sess_fallback_keep', provider: 'acp', model: 'antigravity', cwd: '/tmp' })
    const binding = new AcpSessionBinding({
      sessionId: fake.sessionId as never,
      agent: fake.agent,
      backend: makeBackend({
        id: 'antigravity',
        label: 'Antigravity',
        command: process.execPath,
        args: [FAKE_ACP_PATH],
        env: { FAKE_ACP_MODE: 'resume-404' },
      }),
      cwd: '/tmp',
      spawner,
      storage,
      approval: undefined,
      logger: silentLogger,
      liveClientCount: () => 0,
      maxConcurrentSessions: 4,
      onClientStateChange: () => {},
    })
    disposers.push(() => binding.dispose())

    const signal = new AbortController().signal
    await binding.ensurePrompt('/scenario text-and-thought', signal, 1)
    for await (const _chunk of binding.consume(signal)) { /* drain */ }
    // Fresh resume_fallback raised during Turn 1's ensureClient must survive Turn 1!
    expect(binding.notice?.reason).toBe('resume_fallback')

    // Starting Turn 2 clears the prior-turn resume_fallback notice.
    await binding.ensurePrompt('/scenario text-and-thought', signal, 2)
    for await (const _chunk of binding.consume(signal)) { /* drain */ }
    expect(binding.notice).toBeUndefined()
  })
})
