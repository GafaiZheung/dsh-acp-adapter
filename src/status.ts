/**
 * Host status remote consumed by the Settings row.
 *
 * `list` is cache-only and safe to call on mount. `refresh` re-resolves
 * executables. `check` starts the selected backend(s) through initialize and
 * reads the optional ACP auth status; it is deliberately explicit because it
 * spawns external CLIs.
 */
import type { Context } from '@deepseek-ai/cordis'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { z } from 'zod'
import type { BackendStatusSnapshot } from './backend-guidance'
import type { AcpBridgeService } from './bridge'
import { statusNamespace, statusRemoteWith } from './status-contract'

const authAccount = z.object({
  label: z.string(),
  description: z.string().optional(),
  active: z.boolean().optional(),
})

const readiness = z.object({
  status: z.enum(['unknown', 'ready', 'missing', 'error']),
  resolvedPath: z.string().optional(),
  error: z.string().optional(),
  checkedAt: z.number().int().nonnegative(),
  source: z.enum(['explicit', 'host-path', 'well-known', 'shell-path']).optional(),
  fingerprint: z.string().optional(),
})

const auth = z.object({
  state: z.enum(['authenticated', 'unauthenticated', 'not_required', 'unknown']),
  accounts: z.array(authAccount).optional(),
  checkedAt: z.number().int().nonnegative(),
  source: z.enum(['initialize', 'probe', 'update']),
})

const quotaMeter = z.object({
  meterId: z.string(),
  label: z.string().optional(),
  usedPercent: z.number().optional(),
  used: z.number().optional(),
  limit: z.number().optional(),
  remaining: z.number().optional(),
  unit: z.string().optional(),
  window: z.string().optional(),
  resetsAt: z.string().optional(),
  status: z.string().optional(),
})

const quotaPool = z.object({
  poolId: z.string(),
  label: z.string().optional(),
  description: z.string().optional(),
  state: z.string().optional(),
  meters: z.array(quotaMeter),
})

const quota = z.object({
  pools: z.array(quotaPool),
  updatedAt: z.number(),
  source: z.enum(['protocol', 'meta', 'probe']).optional(),
  note: z.string().optional(),
})

const status = z.object({
  checkedAt: z.number().int().nonnegative(),
  sidebarIconPlacement: z.enum(['leading', 'trailing']).optional(),
  backends: z.array(z.object({
    id: z.string(),
    label: z.string(),
    command: z.string(),
    readiness,
    install: z.array(z.string()),
    login: z.array(z.string()),
    env: z.array(z.string()),
    verify: z.array(z.string()),
    docs: z.string().optional(),
    note: z.string().optional(),
    authHint: z.string().optional(),
    auth: auth.optional(),
    version: z.string().optional(),
    quota: quota.optional(),
  })),
})

const schemas = {
  status,
  backend: z.string(),
}

export const statusRemote = statusRemoteWith((kind, typeSymbol) => ({
  mode: 'strict',
  typeSymbol,
  create: () => schemas[kind],
}))

export class AcpStatusService extends TypertRemoteService {
  constructor(context: Context, private readonly bridge: AcpBridgeService) {
    super(context, statusNamespace)
  }

  list(_signal: AbortSignal): BackendStatusSnapshot {
    return this.bridge.statusSnapshot()
  }

  async refresh(signal: AbortSignal): Promise<BackendStatusSnapshot> {
    signal.throwIfAborted()
    await this.bridge.refreshReadiness()
    signal.throwIfAborted()
    return this.bridge.statusSnapshot()
  }

  async check(backend: string, signal: AbortSignal): Promise<BackendStatusSnapshot> {
    signal.throwIfAborted()
    await this.bridge.checkBackends(backend, signal)
    signal.throwIfAborted()
    return this.bridge.statusSnapshot()
  }
}

