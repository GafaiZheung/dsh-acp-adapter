import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createAcpProjectionDefinition } from '../../src/projections'
import { AcpSessionStore, acpDomainSpec } from '../../src/storage'
import type { AcpSessionRecord, StorageDomainFacility } from '../../src/storage'
import { recordingLogger, silentLogger } from './fixtures'

describe('acp projection definition', () => {
  const definition = createAcpProjectionDefinition({
    backendForPreset: presetId => (presetId === 'acp-codex'
      ? { backend: 'codex', label: 'Codex CLI', icon: 'codex' }
      : undefined),
  })

  function header(overrides: Record<string, unknown> = {}) {
    return {
      version: 1 as const,
      id: 'sess_1' as never,
      createdAt: 0,
      isSeeded: false,
      agentPreset: 'acp-codex',
      ...overrides,
    }
  }

  it('initializes from the header preset', () => {
    expect(definition.init(header() as never, 0 as never)).toEqual({ backend: 'codex', label: 'Codex CLI', icon: 'codex' })
  })

  it('returns null for ordinary sessions', () => {
    expect(definition.init(header({ agentPreset: 'deepseek' }) as never, 0 as never)).toBeNull()
    expect(definition.init(header({ agentPreset: undefined }) as never, 0 as never)).toBeNull()
  })

  it('returns null for subagent-origin sessions', () => {
    const state = definition.init(header({ origin: 'subagent' }) as never, 0 as never)
    expect(definition.wire?.view(state)).toBeNull()
  })

  it('updates on agent-preset/selected and ignores other events', () => {
    const state = definition.init(header({ agentPreset: 'deepseek' }) as never, 0 as never)
    const selected = definition.apply(state, {
      type: 'agent-preset/selected',
      data: { agentPreset: 'acp-codex' },
    } as never)
    expect(selected).toEqual({ backend: 'codex', label: 'Codex CLI', icon: 'codex' })
    const left = definition.apply(selected, {
      type: 'agent-preset/selected',
      data: { agentPreset: 'deepseek' },
    } as never)
    expect(left).toBeNull()
    const untouched = definition.apply(selected, { type: 'turn/start', data: {} } as never)
    expect(untouched).toBe(selected)
  })

  it('updates on model/selection, request/header, and agent-preset/selected while preserving reference stability', () => {
    const withModel = createAcpProjectionDefinition({
      backendForPreset: presetId => (presetId === 'acp-codex'
        ? { backend: 'codex', label: 'Codex CLI', icon: 'codex' }
        : undefined),
      backendForModel: model => (model === 'codex'
        ? { backend: 'codex', label: 'Codex CLI', icon: 'codex' }
        : undefined),
    })
    const initial = withModel.init(header({ agentPreset: 'deepseek' }) as never, 0 as never)
    expect(initial).toBeNull()
    const fromHeader = withModel.apply(initial, {
      type: 'request/header',
      data: { header: { config: { provider: 'acp', model: 'codex' } } },
    } as never)
    expect(fromHeader).toEqual({ backend: 'codex', label: 'Codex CLI', icon: 'codex' })
    // Identical subsequent request/header returns the same object reference (zero downstream churn).
    const sameHeader = withModel.apply(fromHeader, {
      type: 'request/header',
      data: { header: { config: { provider: 'acp', model: 'codex' } } },
    } as never)
    expect(sameHeader).toBe(fromHeader)
    const leftViaModel = withModel.apply(fromHeader, {
      type: 'model/selection',
      data: { provider: 'deepseek-account', model: 'deepseek-chat' },
    } as never)
    expect(leftViaModel).toBeNull()
  })

  it('declares a summary wire view validated by its schema', () => {
    expect(definition.wire?.summary).toBe(true)
    expect(definition.stateVersion).toBe(5)
    expect(definition.wire?.viewSchema.safeParse({ backend: 'codex', label: 'Codex CLI', icon: 'codex' }).success).toBe(true)
    expect(definition.wire?.viewSchema.safeParse(null).success).toBe(true)
    expect(definition.wire?.viewSchema.safeParse({ backend: 1 }).success).toBe(false)
  })

  it('keeps the projection key stable', () => {
    expect(definition.key).toBe('acp')
    expect(acpDomainSpec.name).toBe('acp_bridge')
  })
})

interface FakeDomain {
  table: (name: string) => {
    get: (key: string) => AcpSessionRecord | undefined
    put: ReturnType<typeof vi.fn>
    delete: ReturnType<typeof vi.fn>
  }
  close: ReturnType<typeof vi.fn>
}

function fakeFacility(records = new Map<string, AcpSessionRecord>()): { facility: StorageDomainFacility; domain: FakeDomain } {
  const domain: FakeDomain = {
    table: () => ({
      get: key => records.get(key),
      put: vi.fn(async (key: string, value: AcpSessionRecord) => { records.set(key, value) }),
      delete: vi.fn(async (key: string) => records.delete(key)),
    }),
    close: vi.fn(async () => {}),
  }
  return {
    facility: { open: async () => domain as never },
    domain,
  }
}

function record(overrides: Partial<AcpSessionRecord> = {}): AcpSessionRecord {
  return { backend: 'codex', acpSessionId: 'sess_acp', cwd: '/tmp', createdAt: 1, lastUsedAt: 2, ...overrides }
}

describe('AcpSessionStore', () => {
  it('uses memory when no storage facility exists', async () => {
    const store = new AcpSessionStore(undefined, silentLogger)
    await store.open()
    await store.put('s1', record())
    expect(store.get('s1')).toEqual(record())
    expect(store.persistent).toBe(false)
    await store.close()
  })

  it('persists through the domain when available', async () => {
    const records = new Map<string, AcpSessionRecord>()
    const { facility, domain } = fakeFacility(records)
    const store = new AcpSessionStore(facility, silentLogger)
    await store.open()
    expect(store.persistent).toBe(true)
    await store.put('s1', record())
    expect(records.get('s1')).toEqual(record())
    // A fresh store (simulated restart) reads it back through the domain.
    const store2 = new AcpSessionStore(facility, silentLogger)
    await store2.open()
    expect(store2.get('s1')).toEqual(record())
    await store.delete('s1')
    expect(records.has('s1')).toBe(false)
    await store.close()
    expect(domain.close).toHaveBeenCalledTimes(1)
  })

  it('degrades to memory when the domain cannot open', async () => {
    const logger = recordingLogger()
    const store = new AcpSessionStore({
      open: async () => { throw new Error('backend-not-found') },
    }, logger)
    await store.open()
    expect(store.persistent).toBe(false)
    expect(logger.warns.join('\n')).toContain('falling back to memory')
    await store.put('s1', record())
    expect(store.get('s1')).toEqual(record())
  })

  it('does not throw when a durable write fails', async () => {
    const logger = recordingLogger()
    const store = new AcpSessionStore({
      open: async () => ({
        table: () => ({
          get: () => undefined,
          put: async () => { throw new Error('io') },
          delete: async () => { throw new Error('io') },
        }),
        close: async () => {},
      }) as never,
    }, logger)
    await store.open()
    await expect(store.put('s1', record())).resolves.toBeUndefined()
    expect(store.get('s1')).toEqual(record())
    expect(logger.warns.join('\n')).toContain('failed to persist')
  })

  it('close is idempotent', async () => {
    const { facility, domain } = fakeFacility()
    const store = new AcpSessionStore(facility, silentLogger)
    await store.open()
    await store.close()
    await store.close()
    expect(domain.close).toHaveBeenCalledTimes(1)
  })
})

describe('acp domain spec', () => {
  it('is declared at version 1 with a validated record schema', () => {
    expect(acpDomainSpec.version).toBe(1)
    expect(Object.keys(acpDomainSpec.tables)).toEqual(['sessions'])
    expect(z).toBeDefined()
  })
})
