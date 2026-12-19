/**
 * Durable ACP session metadata & persistent catalog/preference caches in
 * plugin-owned storage domains — never in the DSH session log.
 *
 * - `acp_bridge` (v1, unchanged table schema for 100% backward compatibility):
 *   stores per-session recovery metadata (`backend`, `acpSessionId`, `cwd`,
 *   `paused`, `selectedOptions`, `lastResetReason`, `lastAgentInfo`).
 * - `acp_bridge_cache` (v1, separate domain so existing `acp_bridge.json`
 *   tables are never disrupted): stores persistent `catalogs` (keyed by
 *   `[backendId, executableFingerprint, cwd]`, LRU capped at 128) and
 *   per-backend `preferences` (most recently selected `model`, `mode`,
 *   `thought_level` to seed brand-new sessions).
 */
import { z } from 'zod'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import type { AcpAvailableCommand, AcpLogger } from './acp/types'
import type { ComposerOption } from './composer-contract'

/** User-selected ACP options persisted per session (and per backend as default). */
export interface AcpSelectedOptions {
  model?: string
  mode?: string
  thought_level?: string
  /** Extra ACP `configOptions` selections keyed by `configId` (e.g. planner/executor selectors). */
  configOptions?: Readonly<Record<string, string>>
}

/** One session's recovery record (key = DSH session id). */
export interface AcpSessionRecord {
  /** Backend id this session belongs to. */
  backend: string
  /** The CLI-side ACP session id, after `session/new` or a successful resume. */
  acpSessionId?: string
  /** Absolute working directory the ACP session was created in. */
  cwd: string
  /** Creation time (epoch ms). */
  createdAt: number
  /** Last time this session prompted (epoch ms). */
  lastUsedAt: number
  paused?: boolean
  /** Explicitly selected ACP session options (`model`, `mode`, `thought_level`). */
  selectedOptions?: AcpSelectedOptions
  /** Optional reason recorded when a fresh CLI context had to be started. */
  lastResetReason?: string
  /** Last observed `agentInfo` from `initialize`. */
  lastAgentInfo?: { name: string; version: string }
}

const selectedOptionsSchema = z.object({
  model: z.string().optional(),
  mode: z.string().optional(),
  thought_level: z.string().optional(),
  configOptions: z.record(z.string(), z.string()).optional(),
})

const recordSchema = z.object({
  backend: z.string().min(1),
  acpSessionId: z.string().min(1).optional(),
  cwd: z.string().min(1),
  createdAt: z.number(),
  lastUsedAt: z.number(),
  paused: z.boolean().optional(),
  selectedOptions: selectedOptionsSchema.optional(),
  lastResetReason: z.string().optional(),
  lastAgentInfo: z.object({ name: z.string(), version: z.string() }).optional(),
})

/** The plugin's primary storage domain declaration (v1 kept intact). */
export const acpDomainSpec = defineDomain({
  name: 'acp_bridge',
  version: 1,
  tables: {
    sessions: domainTable<string, AcpSessionRecord>(recordSchema),
  },
})

export type AcpDomain = Domain<typeof acpDomainSpec>

const composerOptionSchema: z.ZodType<ComposerOption> = z.object({
  currentValue: z.string(),
  mutable: z.literal(false).optional(),
  options: z.array(z.object({
    value: z.string(),
    name: z.string(),
    description: z.string().nullish(),
  })),
})

const availableCommandSchema: z.ZodType<AcpAvailableCommand> = z.object({
  name: z.string(),
  description: z.string().optional(),
  inputHint: z.string().optional(),
})

export interface AcpCatalogCacheEntry {
  key: string
  backend: string
  executableFingerprint: string
  cwd: string
  model?: ComposerOption
  mode?: ComposerOption
  commands?: readonly AcpAvailableCommand[]
  promptCapabilities?: { image: boolean; embeddedContext: boolean }
  updatedAt: number
  agentVersion?: string
}

export interface AcpBackendPreferenceRecord {
  backend: string
  model?: string
  mode?: string
  thought_level?: string
  configOptions?: Readonly<Record<string, string>>
  updatedAt: number
}

const catalogCacheSchema: z.ZodType<AcpCatalogCacheEntry> = z.object({
  key: z.string().min(1),
  backend: z.string().min(1),
  executableFingerprint: z.string().min(1),
  cwd: z.string().min(1),
  model: composerOptionSchema.optional(),
  mode: composerOptionSchema.optional(),
  commands: z.array(availableCommandSchema).optional(),
  promptCapabilities: z.object({
    image: z.boolean(),
    embeddedContext: z.boolean(),
  }).optional(),
  updatedAt: z.number(),
  agentVersion: z.string().optional(),
})

const preferenceSchema: z.ZodType<AcpBackendPreferenceRecord> = z.object({
  backend: z.string().min(1),
  model: z.string().optional(),
  mode: z.string().optional(),
  thought_level: z.string().optional(),
  configOptions: z.record(z.string(), z.string()).optional(),
  updatedAt: z.number(),
})

/** Auxiliary persistent cache domain (`acp_bridge_cache`). */
export const acpCacheDomainSpec = defineDomain({
  name: 'acp_bridge_cache',
  version: 1,
  tables: {
    catalogs: domainTable<string, AcpCatalogCacheEntry>(catalogCacheSchema),
    preferences: domainTable<string, AcpBackendPreferenceRecord>(preferenceSchema),
  },
})

export type AcpCacheDomain = Domain<typeof acpCacheDomainSpec>

/** Host storage facility subset this store needs. */
export interface StorageDomainFacility {
  open(spec: typeof acpDomainSpec): Promise<AcpDomain>
  open(spec: typeof acpCacheDomainSpec): Promise<AcpCacheDomain>
}

/** Recovery-metadata store with an in-memory fallback. */
export class AcpSessionStore {
  private domain: AcpDomain | undefined
  private opened = false
  private closed = false
  private readonly memory = new Map<string, AcpSessionRecord>()
  private readonly facility: StorageDomainFacility | undefined
  private readonly logger: AcpLogger | undefined

  constructor(facility: StorageDomainFacility | undefined, logger?: AcpLogger) {
    this.facility = facility
    this.logger = logger
  }

  /** Whether records survive a host restart. */
  get persistent(): boolean {
    return this.domain !== undefined
  }

  /** Open the domain once; missing/unavailable storage degrades to memory. */
  async open(): Promise<void> {
    if (this.opened) return
    this.opened = true
    if (this.facility === undefined) {
      this.logger?.warn('acp-bridge: storageDomain is unavailable; ACP session ids will not survive a restart')
      return
    }
    try {
      this.domain = await this.facility.open(acpDomainSpec)
    } catch (error) {
      this.logger?.warn(`acp-bridge: could not open storage domain; falling back to memory: ${errorMessage(error)}`)
      this.domain = undefined
    }
  }

  /** Read one session record (memory first, then the durable table). */
  get(sessionId: string): AcpSessionRecord | undefined {
    const local = this.memory.get(sessionId)
    if (local !== undefined) return local
    const stored = this.domain?.table('sessions').get(sessionId)
    if (stored !== undefined) this.memory.set(sessionId, stored)
    return stored
  }

  /** Insert or replace one record; the in-memory copy is authoritative for the process. */
  async put(sessionId: string, record: AcpSessionRecord): Promise<void> {
    if (this.closed) return
    this.memory.set(sessionId, record)
    if (this.domain === undefined) return
    try {
      await this.domain.table('sessions').put(sessionId, record)
    } catch (error) {
      this.logger?.warn(`acp-bridge: failed to persist ACP session record: ${errorMessage(error)}`)
    }
  }

  /** Delete one record (session deletion, if the host ever exposes it). */
  async delete(sessionId: string): Promise<void> {
    this.memory.delete(sessionId)
    if (this.domain === undefined) return
    try {
      await this.domain.table('sessions').delete(sessionId)
    } catch (error) {
      this.logger?.warn(`acp-bridge: failed to delete ACP session record: ${errorMessage(error)}`)
    }
  }

  /** Close the domain; the caller owns this handle (facility does not dispose it). */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const domain = this.domain
    this.domain = undefined
    if (domain !== undefined) {
      try {
        await domain.close()
      } catch (error) {
        this.logger?.warn(`acp-bridge: failed to close storage domain: ${errorMessage(error)}`)
      }
    }
  }
}

const MAX_PERSISTENT_CATALOGS = 128

/** Persistent L2 catalog and per-backend preference cache (`acp_bridge_cache`). */
export class AcpCacheStore {
  private domain: AcpCacheDomain | undefined
  private opened = false
  private closed = false
  private readonly catalogs = new Map<string, AcpCatalogCacheEntry>()
  private readonly preferences = new Map<string, AcpBackendPreferenceRecord>()
  private readonly facility: StorageDomainFacility | undefined
  private readonly logger: AcpLogger | undefined

  constructor(facility: StorageDomainFacility | undefined, logger?: AcpLogger) {
    this.facility = facility
    this.logger = logger
  }

  get persistent(): boolean {
    return this.domain !== undefined
  }

  async open(): Promise<void> {
    if (this.opened) return
    this.opened = true
    if (this.facility === undefined) return
    try {
      this.domain = await this.facility.open(acpCacheDomainSpec)
      const catalogTable = this.domain.table('catalogs')
      const prefTable = this.domain.table('preferences')
      if (typeof (catalogTable as unknown as { entries?: () => Iterable<[string, AcpCatalogCacheEntry]> }).entries === 'function') {
        for (const [k, v] of (catalogTable as unknown as { entries: () => Iterable<[string, AcpCatalogCacheEntry]> }).entries()) {
          this.catalogs.set(k, v)
        }
      }
      if (typeof (prefTable as unknown as { entries?: () => Iterable<[string, AcpBackendPreferenceRecord]> }).entries === 'function') {
        for (const [k, v] of (prefTable as unknown as { entries: () => Iterable<[string, AcpBackendPreferenceRecord]> }).entries()) {
          this.preferences.set(k, v)
        }
      }
    } catch (error) {
      this.logger?.debug?.(`acp-bridge: persistent cache domain unavailable (${errorMessage(error)}); using memory cache`)
      this.domain = undefined
    }
  }

  getCatalog(key: string, ttlMs: number): AcpCatalogCacheEntry | undefined {
    if (ttlMs <= 0) return undefined
    let entry = this.catalogs.get(key)
    if (entry === undefined && this.domain !== undefined) {
      try {
        entry = this.domain.table('catalogs').get(key)
        if (entry !== undefined) this.catalogs.set(key, entry)
      } catch {
        return undefined
      }
    }
    if (entry === undefined) return undefined
    if (Date.now() - entry.updatedAt > ttlMs) {
      void this.deleteCatalog(key)
      return undefined
    }
    // Refresh LRU order.
    this.catalogs.delete(key)
    this.catalogs.set(key, entry)
    return entry
  }

  async putCatalog(entry: AcpCatalogCacheEntry): Promise<void> {
    if (this.closed) return
    const existing = this.catalogs.get(entry.key) ?? this.readDomainCatalog(entry.key)
    const merged: AcpCatalogCacheEntry = entry.commands === undefined && existing?.commands !== undefined
      ? { ...entry, commands: existing.commands }
      : entry
    this.catalogs.delete(merged.key)
    this.catalogs.set(merged.key, merged)
    const evicted: string[] = []
    while (this.catalogs.size > MAX_PERSISTENT_CATALOGS) {
      const oldest = this.catalogs.keys().next().value
      if (oldest === undefined) break
      this.catalogs.delete(oldest)
      evicted.push(oldest)
    }
    if (this.domain === undefined) return
    try {
      const table = this.domain.table('catalogs')
      await table.put(merged.key, merged)
      for (const oldKey of evicted) await table.delete(oldKey)
    } catch (error) {
      this.logger?.debug?.(`acp-bridge: failed to persist catalog cache: ${errorMessage(error)}`)
    }
  }

  /** Persist discovered ACP slash commands for one `[backend, fingerprint, cwd]` tuple without dropping model/mode cache. */
  async updateCatalogCommands(input: {
    readonly key: string
    readonly backend: string
    readonly executableFingerprint: string
    readonly cwd: string
    readonly commands: readonly AcpAvailableCommand[]
  }): Promise<void> {
    if (this.closed) return
    const existing = this.catalogs.get(input.key) ?? this.readDomainCatalog(input.key)
    const entry: AcpCatalogCacheEntry = {
      key: input.key,
      backend: input.backend,
      executableFingerprint: input.executableFingerprint,
      cwd: input.cwd,
      ...(existing?.model === undefined ? {} : { model: existing.model }),
      ...(existing?.mode === undefined ? {} : { mode: existing.mode }),
      ...(existing?.promptCapabilities === undefined ? {} : { promptCapabilities: existing.promptCapabilities }),
      ...(existing?.agentVersion === undefined ? {} : { agentVersion: existing.agentVersion }),
      commands: [...input.commands],
      updatedAt: Date.now(),
    }
    await this.putCatalog(entry)
  }

  private readDomainCatalog(key: string): AcpCatalogCacheEntry | undefined {
    if (this.domain === undefined) return undefined
    try {
      const stored = this.domain.table('catalogs').get(key)
      if (stored !== undefined) this.catalogs.set(key, stored)
      return stored
    } catch {
      return undefined
    }
  }

  async deleteCatalog(key: string): Promise<void> {
    this.catalogs.delete(key)
    if (this.domain === undefined) return
    try {
      await this.domain.table('catalogs').delete(key)
    } catch {
      /* ignore cache deletion errors */
    }
  }

  async invalidateBackend(backendId: string): Promise<void> {
    const keys = [...this.catalogs.values()].filter(e => e.backend === backendId).map(e => e.key)
    for (const key of keys) await this.deleteCatalog(key)
  }

  getPromptCapabilities(backendId: string): { image: boolean; embeddedContext: boolean } | undefined {
    let latest: AcpCatalogCacheEntry | undefined
    for (const entry of this.catalogs.values()) {
      if (entry.backend === backendId && entry.promptCapabilities !== undefined) {
        if (latest === undefined || entry.updatedAt > latest.updatedAt) latest = entry
      }
    }
    return latest?.promptCapabilities
  }

  allCatalogEntries(): readonly AcpCatalogCacheEntry[] {
    return [...this.catalogs.values()]
  }

  getPreference(backendId: string): AcpBackendPreferenceRecord | undefined {
    const local = this.preferences.get(backendId)
    if (local !== undefined) return local
    try {
      const stored = this.domain?.table('preferences').get(backendId)
      if (stored !== undefined) this.preferences.set(backendId, stored)
      return stored
    } catch {
      return undefined
    }
  }

  async putPreference(backendId: string, selected: AcpSelectedOptions): Promise<void> {
    if (this.closed) return
    const configOptions = selected.configOptions !== undefined && Object.keys(selected.configOptions).length > 0
      ? { ...selected.configOptions }
      : undefined
    const record: AcpBackendPreferenceRecord = {
      backend: backendId,
      ...(selected.model === undefined ? {} : { model: selected.model }),
      ...(selected.mode === undefined ? {} : { mode: selected.mode }),
      ...(selected.thought_level === undefined ? {} : { thought_level: selected.thought_level }),
      ...(configOptions === undefined ? {} : { configOptions }),
      updatedAt: Date.now(),
    }
    this.preferences.set(backendId, record)
    if (this.domain === undefined) return
    try {
      await this.domain.table('preferences').put(backendId, record)
    } catch (error) {
      this.logger?.debug?.(`acp-bridge: failed to persist backend preferences: ${errorMessage(error)}`)
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const domain = this.domain
    this.domain = undefined
    if (domain !== undefined) {
      try {
        await domain.close()
      } catch (error) {
        this.logger?.debug?.(`acp-bridge: failed to close cache domain: ${errorMessage(error)}`)
      }
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
