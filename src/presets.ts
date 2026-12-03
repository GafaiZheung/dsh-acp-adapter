/**
 * Agent-preset registration: one "identity preset" per runnable backend.
 *
 * Presets are DSH's reused product surface for "which agent is this" — here they
 * mark the session's ACP backend (`acp-codex`, `acp-claude-code`, …). Each preset
 * is intentionally empty (`plugins: []`): the bridge plugin already provides the
 * provider, tool, and projection globally, so a preset only carries identity.
 *
 * Registration is best-effort and idempotent:
 * - every enabled backend gets a preset even when its executable cannot be
 *   resolved yet; the warning plus the preset description tells the user what
 *   to install, and the first prompt fails with an actionable error instead of
 *   the backend silently missing from the New Session picker;
 * - re-activation disposes the previous generation first (HMR/reload safe);
 * - a failing preset never crashes the plugin.
 */
import { presetDescription } from './backend-guidance'
import type { BackendReadiness, GuidanceBackend } from './backend-guidance'
import type { AcpLogger } from './acp/types'
import type { ResolvedBackend } from './config'

/** Minimal preset-registry face this registrar needs. */
export interface AgentPresetRegistryLike {
  presetForSession(session: unknown): string | null
  register(definition: {
    id: string
    name?: string
    description?: string
    order?: number
    plugins: readonly unknown[]
  }): Promise<() => Promise<void>>
}

export interface PresetRegistrarOptions {
  readonly registry: AgentPresetRegistryLike | undefined
  /** Executable resolution results gathered before registration. */
  readonly readiness: ReadonlyMap<string, BackendReadiness>
  readonly backends: readonly ResolvedBackend[]
  readonly logger: AcpLogger
  /** Active DSH locale tag (`zh`, `en`, …) used to localize preset descriptions. */
  readonly locale?: string
}

/** Registers/deregisters the identity presets for the enabled backends. */
export class AcpPresetRegistrar {
  private readonly options: PresetRegistrarOptions
  private disposers: Array<() => Promise<void>> = []
  private registered: ResolvedBackend[] = []

  constructor(options: PresetRegistrarOptions) {
    this.options = options
  }

  /** Backends whose preset was registered (whether or not the CLI resolved). */
  get runnableBackends(): readonly ResolvedBackend[] {
    return this.registered
  }

  /** Register one identity preset per enabled backend. */
  async register(): Promise<void> {
    const { registry, backends, logger } = this.options
    if (registry === undefined) {
      logger.warn('acp-bridge: agentPresets service is unavailable; ACP presets are not registered (set model provider=acp manually)')
      return
    }
    await this.dispose()
    for (const [index, backend] of backends.entries()) {
      const readiness = this.options.readiness.get(backend.id)
      const guidance: GuidanceBackend = backend
      try {
        const dispose = await registry.register({
          id: backend.presetId,
          name: backend.label,
          description: presetDescription(guidance, readiness, this.options.locale),
          order: 500 + index,
          plugins: [],
        })
        this.disposers.push(dispose)
        this.registered.push(backend)
        logger.debug?.(`acp-bridge: registered preset ${backend.presetId} (${backend.command}${readiness?.status === 'ready' ? '' : ', unresolved'})`)
      } catch (error) {
        logger.warn(`acp-bridge: could not register preset ${backend.presetId}: ${errorMessage(error)}`)
      }
    }
  }

  /** Dispose every preset generation this registrar created (idempotent). */
  async dispose(): Promise<void> {
    const disposers = this.disposers
    this.disposers = []
    this.registered = []
    for (const dispose of disposers) {
      try {
        await dispose()
      } catch (error) {
        this.options.logger.warn(`acp-bridge: failed to dispose a preset: ${errorMessage(error)}`)
      }
    }
  }

}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
