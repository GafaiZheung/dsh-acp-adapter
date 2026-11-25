/**
 * Durable ACP session metadata (backend ↔ ACP session id) in the plugin's own
 * storage domain — never in the DSH session log.
 *
 * The mapping only holds recovery metadata: backend id, the CLI's session id,
 * the working directory, and timestamps. Prompts, tool output, and stderr never
 * go here. When the host has no storage facility (`ctx.storageDomain` absent,
 * e.g. a minimal test composition), the store degrades to an in-memory map:
 * resume loses the ACP session id, the next turn creates a fresh CLI context, and
 * a warning says so.
 */
import { z } from 'zod'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import type { AcpLogger } from './acp/types'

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
}

const recordSchema = z.object({
  backend: z.string().min(1),
  acpSessionId: z.string().min(1).optional(),
  cwd: z.string().min(1),
  createdAt: z.number(),
  lastUsedAt: z.number(),
  paused: z.boolean().optional(),
})

/** The plugin's storage domain declaration. */
export const acpDomainSpec = defineDomain({
  name: 'acp_bridge',
  version: 1,
  tables: {
    sessions: domainTable<string, AcpSessionRecord>(recordSchema),
  },
})

export type AcpDomain = Domain<typeof acpDomainSpec>

/** Host storage facility subset this store needs. */
export interface StorageDomainFacility {
  open(spec: typeof acpDomainSpec): Promise<AcpDomain>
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
