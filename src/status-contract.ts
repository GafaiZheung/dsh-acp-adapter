/**
 * Wire contract for the ACP backend status remote.
 *
 * The Host exposes one read-only snapshot plus explicit refresh/check actions.
 * The Settings row and future clients use the same methods.
 */
import type { InvocationDescriptor, TypertCodec, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import type { BackendStatusSnapshot } from './backend-guidance'

export const statusNamespace = 'acpStatus'
const statusPackage = '@local/dsh-acp-bridge'

export type StatusCodecKind = 'status' | 'backend'

export function statusRemoteWith(
  codec: (kind: StatusCodecKind, typeSymbol: string) => TypertCodec,
): TypertRemoteContribution {
  function descriptor(
    method: string,
    parameters: InvocationDescriptor['parameters'] = [],
  ): InvocationDescriptor {
    return {
      id: `${statusPackage}#${statusNamespace}/${method}`,
      service: statusNamespace,
      namespace: statusNamespace,
      method,
      invocation: { kind: 'direct' },
      parameters,
      cancellation: { parameter: 'signal' },
      result: codec('status', `${statusPackage}#BackendStatusSnapshot`),
    }
  }

  return {
    package: statusPackage,
    descriptors: [
      descriptor('list'),
      descriptor('refresh'),
      descriptor('check', [
        {
          name: 'backend',
          wire: 'backend',
          source: 'json',
          codec: codec('backend', `${statusPackage}#backendId`),
        },
      ]),
    ],
  }
}

/** Snapshot returned by every status method. */
export type StatusSnapshot = BackendStatusSnapshot
