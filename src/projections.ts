/**
 * `acp` session projection: the durable icon/label data the sidebar reads.
 *
 * The projection is a pure fold over the session header plus
 * `agent-preset/selected` events. It never carries connection state, process
 * ids, or anything ephemeral: the client renders `projectionValues.acp` and
 * nothing else.
 *
 * The preset id is the durable identity (`acp-codex` → backend `codex`), so
 * changing a backend's label/icon requires bumping {@link ACP_PROJECTION_STATE_VERSION}
 * to invalidate the projection cache — the same contract every projection owns.
 */
import { z } from 'zod'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { SessionHeader } from '@deepseek-ai/dsh-session'

/** Current projection state version (bump on field/semantic changes). */
export const ACP_PROJECTION_STATE_VERSION = 5

/** One session's ACP identity for the client. */
export type AcpProjectionValue = { backend: string; label: string; icon: string } | null

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** ACP backend identity of a session, or null for ordinary sessions. */
    acp: { backend: string; label: string; icon: string } | null
  }
}

const acpValueSchema = z.object({
  backend: z.string().min(1),
  label: z.string().min(1),
  icon: z.string().min(1),
}).nullable()
const acpStateSchema = z.union([acpValueSchema, z.literal('hidden')])
export type AcpProjectionState = z.infer<typeof acpStateSchema>

export interface AcpProjectionOptions {
  /** Map a preset id to its projection value. */
  readonly backendForPreset: (presetId: string) => { backend: string; label: string; icon: string } | undefined
  readonly backendForModel?: (model: string) => Exclude<AcpProjectionValue, null> | undefined
}

/**
 * Build the `acp` projection definition for the plugin's current backend config.
 * @param options backend resolver bound to the resolved plugin config.
 */
export function createAcpProjectionDefinition(
  options: AcpProjectionOptions,
): ProjectionDefinition<'acp', AcpProjectionState> {
  const lookup = (presetId: string | undefined): AcpProjectionValue => {
    if (presetId === undefined || presetId === '') return null
    return options.backendForPreset(presetId) ?? null
  }
  return {
    key: 'acp',
    stateSchema: acpStateSchema,
    stateVersion: ACP_PROJECTION_STATE_VERSION,
    init(header: SessionHeader) {
      // Subagent-origin sessions never show a CLI icon even though they inherit
      // the parent preset through `composeFrom`.
      if (header.origin === 'subagent') return 'hidden'
      return lookup(header.agentPreset)
    },
    apply(state, event) {
      if (state === 'hidden') return state
      const same = (next: AcpProjectionValue): AcpProjectionState => {
        if (next === null) return state === null ? state : null
        if (state !== null && state.backend === next.backend && state.label === next.label && state.icon === next.icon) {
          return state
        }
        return next
      }
      if (event.type === 'model/selection' && options.backendForModel !== undefined) {
        return same(event.data.provider === 'acp' ? options.backendForModel(event.data.model) ?? null : null)
      }
      if (event.type === 'request/header' && options.backendForModel !== undefined) {
        const config = event.data.header?.config
        if (config === undefined) return state
        return same(config.provider === 'acp' ? options.backendForModel(config.model) ?? null : null)
      }
      if (event.type !== 'agent-preset/selected') return state
      return same(lookup(event.data.agentPreset))
    },
    wire: {
      viewSchema: acpValueSchema,
      view: state => state === 'hidden' ? null : state,
      summary: true,
    },
  }
}
