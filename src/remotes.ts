import type { Context } from '@deepseek-ai/cordis'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import type { AcpBridgeService } from './bridge'
import { AcpComposerService, composerRemote } from './composer'
import { AcpStatusService, statusRemote } from './status'

interface HostRegistry {
  register(contribution: {
    package: string
    face: 'host'
    schemas: []
    model: { services: []; events: []; objects: [] }
    invocations: TypertRemoteContribution['descriptors']
  }): () => void
}

export function registerAcpRemotes(ctx: Context, bridge: AcpBridgeService): void {
  ctx.inject(['typert'], child => {
    const registry = child.typert as Context['typert'] & HostRegistry
    new AcpComposerService(child, bridge)
    new AcpStatusService(child, bridge)
    // Typert accepts one contribution per package and face.
    registry.register({
      package: composerRemote.package,
      face: 'host',
      schemas: [],
      model: { services: [], events: [], objects: [] },
      invocations: [...composerRemote.descriptors, ...statusRemote.descriptors],
    })
  })
}
