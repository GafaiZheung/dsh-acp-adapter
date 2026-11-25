import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { z } from 'zod'
import { formatStderrTail, isAcpError, isAbortError } from './acp/errors'
import type { AcpSessionOption } from './acp/interaction'
import type { AcpBridgeService } from './bridge'
import { composerNamespace, composerRemoteWith } from './composer-contract'
import type { ComposerChange, ComposerOption, ComposerSettings } from './composer-contract'

const option: z.ZodType<ComposerOption> = z.object({
  currentValue: z.string(),
  mutable: z.literal(false).optional(),
  options: z.array(z.object({ value: z.string(), name: z.string(), description: z.string().nullish() })),
})
const schemas = {
  agent: z.string().min(1),
  backend: z.string().min(1),
  fresh: z.boolean(),
  change: z.strictObject({ category: z.enum(['model', 'mode', 'thought_level']), value: z.string().max(4096) }),
  settings: z.object({
    model: option.optional(), mode: option.optional(), thought_level: option.optional(),
    source: z.enum(['cache', 'discovery', 'session']).optional(),
    paused: z.literal(true).optional(),
    problem: z.object({ id: z.string(), code: z.string(), phase: z.string().optional(), rpcCode: z.number().int().optional() }).optional(),
  }),
  context: z.object({ used: z.number().int().nonnegative(), size: z.number().int().positive() }).nullable(),
}
const composerRemote = composerRemoteWith((kind, typeSymbol) => ({
  mode: 'strict', typeSymbol, create: () => schemas[kind],
}))

function settingsOf(options: readonly AcpSessionOption[], source: ComposerSettings['source']): ComposerSettings {
  const settings: ComposerSettings = { source }
  for (const category of ['model', 'mode', 'thought_level'] as const) {
    const option = options.find(candidate => candidate.category === category)
    if (option !== undefined) {
      settings[category] = { currentValue: option.currentValue, options: [...option.options],
        ...(option.mutable === false ? { mutable: false } : {}) }
    }
  }
  return settings
}

const CATALOG_TTL_MS = 30_000
const MAX_CATALOGS = 64

class AcpComposerService extends TypertRemoteService {
  private readonly catalogs = new Map<string, { settings: ComposerSettings; expires: number }>()
  constructor(private readonly context: Context, private readonly bridge: AcpBridgeService) {
    super(context, composerNamespace)
  }

  private assertBackend(agent: Agent, backend: string): void {
    const current = agent.model.current()
    if (current?.provider !== 'acp' || current.model !== backend) {
      throw new Error('The ACP backend for this session has changed')
    }
  }

  async list(agent: Agent, backend: string, fresh: boolean, signal: AbortSignal): Promise<ComposerSettings> {
    this.assertBackend(agent, backend)
    const start = performance.now()
    try {
      signal.throwIfAborted()
      const binding = await this.bridge.bindingForCommand(agent)
      signal.throwIfAborted()
      this.assertBackend(agent, backend)
      const key = JSON.stringify([backend, binding.cwd])
      const cached = this.catalogs.get(key)
      if (binding.paused) {
        return { ...(cached !== undefined && cached.expires > Date.now() ? cached.settings : {}), source: 'cache', paused: true }
      }
      const live = binding.confirmedOptions
      if (live !== undefined) return settingsOf(live, 'session')
      if (!fresh && cached !== undefined && cached.expires > Date.now()) {
        return { ...cached.settings, source: 'cache' }
      }
      const { options, confirmed } = await binding.loadOptions(signal)
      signal.throwIfAborted()
      this.assertBackend(agent, backend)
      const settings = settingsOf(options, confirmed ? 'session' : 'discovery')
      this.cache(key, settings)
      return settings
    } catch (error) {
      if (signal.aborted || isAbortError(error)) throw error
      const failure = isAcpError(error) ? error : undefined
      const code = failure?.code ?? (error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'ACP_SETTINGS_LOAD_FAILED')
      const id = failure?.diagnosticId ?? randomUUID().slice(0, 8)
      const phase = failure?.phase
      const detail = failure?.stderrTail?.split(/\r?\n/u).filter(line => !/UNDICI-EHPA|--trace-warnings/u.test(line)).join('\n')
      this.context.logger.warn(`ACP settings ${id} backend=${backend} phase=${phase ?? 'binding'} code=${code} rpcCode=${failure?.jsonRpcCode ?? '-'} elapsedMs=${Math.round(performance.now() - start)}`)
      if (detail) this.context.logger.debug(`ACP settings ${id} stderr: ${formatStderrTail(detail, 1024, 8)}`)
      return { problem: { id, code, phase, rpcCode: failure?.jsonRpcCode } }
    }
  }

  private cache(key: string, settings: ComposerSettings): void {
    const { model, mode } = settings
    if (model === undefined && mode === undefined) {
      this.catalogs.delete(key)
      return
    }
    // Reasoning options can depend on the model selected in one session.
    this.catalogs.delete(key)
    this.catalogs.set(key, { settings: { model, mode }, expires: Date.now() + CATALOG_TTL_MS })
    if (this.catalogs.size > MAX_CATALOGS) {
      const oldest = this.catalogs.keys().next().value
      if (oldest !== undefined) this.catalogs.delete(oldest)
    }
  }

  contextUsage(agent: Agent, backend: string, signal: AbortSignal) {
    signal.throwIfAborted()
    this.assertBackend(agent, backend)
    return this.bridge.bindingFor(agent.session.id)?.contextUsage ?? null
  }

  async select(agent: Agent, backend: string, change: ComposerChange, signal: AbortSignal): Promise<ComposerSettings> {
    this.assertBackend(agent, backend)
    if (agent.status === 'running') throw new Error('Stop or wait for the current ACP turn before changing settings')
    return agent.runMaintenance(async maintenanceSignal => {
      this.assertBackend(agent, backend)
      const binding = await this.bridge.bindingForCommand(agent)
      if (binding.promptOpen) throw new Error('Stop or wait for the current ACP turn before changing settings')
      const lifetime = AbortSignal.any([signal, maintenanceSignal])
      const client = await binding.ensureClient(lifetime)
      this.assertBackend(agent, backend)
      const option = client.options.find(candidate => candidate.category === change.category)
      if (option === undefined || option.mutable === false) throw new Error(`This backend does not advertise an ACP ${change.category} selector`)
      await client.selectOption(option, change.value, lifetime)
      return settingsOf(client.options, 'session')
    })
  }
}

interface TypertRegistry {
  register(contribution: {
    package: string
    face: 'host'
    schemas: []
    model: { services: []; events: []; objects: [] }
    invocations: TypertRemoteContribution['descriptors']
  }): () => void
}

export function registerAcpComposerRemote(ctx: Context, bridge: AcpBridgeService): void {
  ctx.inject(['typert'], child => {
    const registry = child.get('typert', false) as TypertRegistry | undefined
    if (registry === undefined) return
    new AcpComposerService(child, bridge)
    child.effect(() => registry.register({
      package: composerRemote.package, face: 'host', schemas: [],
      model: { services: [], events: [], objects: [] }, invocations: composerRemote.descriptors,
    }), 'acp-bridge: composer remote')
  })
}
