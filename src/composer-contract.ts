import type { InvocationDescriptor, TypertCodec, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import type { StructuredProblem } from './shared/error-catalog'
import type { AcpQuotaSnapshot, AcpSessionCost } from './shared/quota-model'

export const composerNamespace = 'acpComposer'
const composerPackage = 'dsh-acp-adapter'

export type OptionCatalogStatus = 'ready' | 'loading' | 'unavailable' | 'error'
export type ComposerActionKind =
  | 'restart'
  | 'restart_fresh'
  | 'pause'
  | 'resume'
  | 'dismiss_notice'
  | 'refresh_catalog'
  | 'refresh_quota'

export interface ComposerOption {
  currentValue: string
  mutable?: false
  options: { value: string; name: string; description?: string | null }[]
}
export interface ComposerExtraOption extends ComposerOption {
  id: string
  name: string
  category?: string
}
export interface ComposerSettings {
  model?: ComposerOption
  mode?: ComposerOption
  thought_level?: ComposerOption
  extraOptions?: ComposerExtraOption[]
  modelStatus?: OptionCatalogStatus
  modeStatus?: OptionCatalogStatus
  source?: 'cache' | 'discovery' | 'session'
  paused?: true
  worktreeMissing?: true
  problem?: StructuredProblem
}
export type ComposerChange =
  | {
      category: 'model' | 'mode' | 'thought_level'
      value: string
    }
  | {
      category: 'extra'
      configId: string
      value: string
    }
export interface ComposerSessionState {
  sessionId: string
  backend: string
  cwd: string
  connectionPhase: string
  turnPhase: string
  activeTools: number
  paused: boolean
  worktreeMissing?: true
  processId?: number
  acpSessionId?: string
  agentInfo?: { name: string; version: string }
  notice?: { reason: string; message: string; at: number }
  selectedOptions?: {
    model?: string
    mode?: string
    thought_level?: string
    configOptions?: Readonly<Record<string, string>>
  }
  availableCommands?: readonly { name: string; description?: string; inputHint?: string }[]
  activeToolTitles?: readonly string[]
  plan?: readonly { content: string; status?: string; priority?: string }[]
  contextUsage?: { used: number; size: number } | null
  sessionCost?: AcpSessionCost | null
  quota?: AcpQuotaSnapshot | null
}
export interface ComposerActionResult {
  ok: boolean
  message?: string
  state: ComposerSessionState
}
export interface ComposerDiagnosticsResult {
  report: string
}

export type ComposerCodecKind =
  | 'agent'
  | 'backend'
  | 'fresh'
  | 'change'
  | 'action'
  | 'settings'
  | 'context'
  | 'sessionState'
  | 'actionResult'
  | 'diagnostics'

export function composerRemoteWith(
  codec: (kind: ComposerCodecKind, typeSymbol: string) => TypertCodec,
): TypertRemoteContribution {
  function descriptor(
    method: string,
    extra: InvocationDescriptor['parameters'] = [],
    output: 'settings' | 'context' | 'sessionState' | 'actionResult' | 'diagnostics' = 'settings',
  ): InvocationDescriptor {
    return {
      id: `${composerPackage}#${composerNamespace}/${method}`,
      service: composerNamespace, namespace: composerNamespace, method,
      invocation: { kind: 'direct' },
      // The agent lookup carries the target Session resource into DSH access checks.
      parameters: [
        { name: 'agent', wire: 'agentId', source: 'lookup', lookup: 'agent',
          codec: codec('agent', '@deepseek-ai/dsh-session/types#SessionId') },
        { name: 'backend', wire: 'backend', source: 'json', codec: codec('backend', `${composerPackage}#backend`) },
        ...extra,
      ],
      cancellation: { parameter: 'signal' },
      result: codec(output, `${composerPackage}#${output}`),
    }
  }

  return {
    package: composerPackage,
    descriptors: [
      descriptor('list', [
        { name: 'fresh', wire: 'fresh', source: 'json', codec: codec('fresh', 'boolean') },
      ]),
      descriptor('contextUsage', [], 'context'),
      descriptor('select', [
        { name: 'change', wire: 'change', source: 'json', codec: codec('change', `${composerPackage}#ComposerChange`) },
      ]),
      descriptor('sessionState', [], 'sessionState'),
      { ...descriptor('subscribeSession', [], 'sessionState'), mode: 'stream' },
      descriptor('action', [
        { name: 'action', wire: 'action', source: 'json', codec: codec('action', `${composerPackage}#ComposerActionKind`) },
      ], 'actionResult'),
      descriptor('diagnostics', [], 'diagnostics'),
    ],
  }
}
