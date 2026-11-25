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

/** Subprocess face used only for executable probing. */
export interface ExecutableProbe {
  resolveExecutable(
    command: string,
    env?: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ): Promise<string>
}

export interface PresetRegistrarOptions {
  readonly registry: AgentPresetRegistryLike | undefined
  readonly probe: ExecutableProbe | undefined
  readonly backends: readonly ResolvedBackend[]
  readonly logger: AcpLogger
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
    const { registry, probe, backends, logger } = this.options
    if (registry === undefined) {
      logger.warn('acp-bridge: agentPresets service is unavailable; ACP presets are not registered (set model provider=acp manually)')
      return
    }
    await this.dispose()
    for (const [index, backend] of backends.entries()) {
      const resolved = probe === undefined ? true : await this.probeCommand(probe, backend, logger)
      try {
        const dispose = await registry.register({
          id: backend.presetId,
          name: backend.label,
          description: resolved
            ? `ACP agent CLI: ${backend.command}`
            : `ACP agent CLI: ${backend.command} — not found on PATH; install it or set an absolute command path`,
          order: 500 + index,
          plugins: [],
        })
        this.disposers.push(dispose)
        this.registered.push(backend)
        logger.debug?.(`acp-bridge: registered preset ${backend.presetId} (${backend.command}${resolved ? '' : ', unresolved'})`)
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

  private async probeCommand(probe: ExecutableProbe, backend: ResolvedBackend, logger: AcpLogger): Promise<boolean> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('probe timed out')), 5_000)
    timer.unref?.()
    try {
      const resolved = await probe.resolveExecutable(backend.command, backend.env, controller.signal)
      logger.debug?.(`acp-bridge: backend ${backend.id} resolved to ${resolved}`)
      return true
    } catch (error) {
      logger.warn(
        `acp-bridge: backend ${backend.id} is enabled but "${backend.command}" cannot be resolved (${errorMessage(error)}); `
        + 'its preset is still listed so the New Session picker can show it. Install the CLI or set an absolute `command` path '
        + '(for example the output of `which ' + backend.command + '`).',
      )
      return false
    } finally {
      clearTimeout(timer)
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
