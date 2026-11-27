import type { InvocationDescriptor, TypertCodec, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'

export const composerNamespace = 'acpComposer'
const composerPackage = '@local/dsh-acp-bridge'

export interface ComposerOption {
  currentValue: string
  mutable?: false
  options: { value: string; name: string; description?: string | null }[]
}
export interface ComposerSettings {
  model?: ComposerOption
  mode?: ComposerOption
  thought_level?: ComposerOption
  source?: 'cache' | 'discovery' | 'session'
  paused?: true
  problem?: { id: string; code: string; phase?: string; rpcCode?: number; message?: string }
}
export interface ComposerChange {
  category: 'model' | 'mode' | 'thought_level'
  value: string
}

export function composerRemoteWith(
  codec: (kind: 'agent' | 'backend' | 'fresh' | 'change' | 'settings' | 'context', typeSymbol: string) => TypertCodec,
): TypertRemoteContribution {
  function descriptor(
    method: string, extra: InvocationDescriptor['parameters'] = [], output: 'settings' | 'context' = 'settings',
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
    ],
  }
}
