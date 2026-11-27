/**
 * `AcpBridgeService` — the Host-side composition root.
 *
 * Owns the provider adapter, the `acp_tool` reflection tool, the `acp` session
 * projection, backend presets, per-session bindings, and the storage mapping.
 * Every lifecycle hook here is deliberately thin; the state machines live in
 * `bindings.ts` / `src/acp/`.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision, SessionStartSource } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type { SessionTitleService, SessionTitleSnapshot } from '@deepseek-ai/dsh-session-title'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval/types'
import type {} from '@deepseek-ai/dsh-workspace'
import { createDshProcessSpawner } from './acp/dsh-spawner'
import { createAcpClient } from './acp/client'
import type { AcpLogger, AcpProcessSpawner } from './acp/types'
import { normalizeIconKey } from './acp/presets'
import type { AcpStepInput, AdapterBridge } from './adapter'
import { AcpLlmAdapter } from './adapter'
import {
  backendMissingWarning,
  formatStatusSnapshot,
  probeBackend,
  statusView,
} from './backend-guidance'
import type {
  BackendAuthStatus,
  BackendReadiness,
  BackendStatusSnapshot,
  ExecutableProbeLike,
  GuidanceBackend,
} from './backend-guidance'
import type { ApprovalFace, AcpSessionBinding } from './bindings'
import { AcpSessionBinding as Binding } from './bindings'
import { describeEmptyBackends, toBackendSpec } from './config'
import type { ResolvedBackend, ResolvedConfig } from './config'
import { BridgeError } from './errors'
import { AcpPresetRegistrar } from './presets'
import type { AgentPresetRegistryLike } from './presets'
import { createAcpProjectionDefinition } from './projections'
import type { AcpProjectionState } from './projections'
import { createAcpTool } from './tools'
import { AcpSessionStore } from './storage'
import type { StorageDomainFacility } from './storage'
import type { QuestionsFace } from './questions'
import type { AttachmentFace } from './attachments'
import { registerAcpCommands } from './commands'

/** Working-directory service face. */
interface WorkingDirectoryFace {
  ensure(agent: Agent, signal?: AbortSignal): Promise<string>
}

/** Agent registry face. */
interface AgentRegistryFace {
  list(): Agent[]
  get(id: SessionId): Agent | undefined
}

/** Default-model service face (`dsh-agent-default-model`). */
interface AgentDefaultModelFace {
  currentSelection?(): { provider: string; model: string; reasoningEffort?: string } | undefined
}

/** Session-projection registry face. */
interface SessionProjectionFace {
  register(definition: ReturnType<typeof createAcpProjectionDefinition>): Promise<ProjectionHandle<AcpProjectionState>>
}

/** Subprocess face. */
interface SubprocessFace extends ExecutableProbeLike {
  spawn: Parameters<typeof createDshProcessSpawner>[0]['spawn']
}

/** The bridge service, one per plugin instance. */
export class AcpBridgeService implements AdapterBridge {
  readonly providerName = 'ACP bridge'
  readonly adapter: AcpLlmAdapter
  readonly acpTool: ToolDefinition

  private readonly ctx: Context
  private readonly config: ResolvedConfig
  private readonly logger: AcpLogger
  private readonly backends: readonly ResolvedBackend[]
  private readonly backendById = new Map<string, ResolvedBackend>()
  private readonly backendByPreset = new Map<string, ResolvedBackend>()
  private readonly imageCapabilities = new Map<string, boolean>()
  private readonly bindings = new Map<string, AcpSessionBinding>()
  private readonly restrictions = new Map<string, () => void>()
  private readonly attaching = new Map<string, Promise<void>>()
  private readonly interrupting = new Set<string>()
  private readonly scheduledSteering = new Set<string>()
  private readonly steps = new WeakMap<AbortSignal, AcpStepInput & { sessionId: SessionId }>()
  private readonly storage: AcpSessionStore
  private readonly spawner: AcpProcessSpawner
  private agentPresets: AgentPresetRegistryLike | undefined
  private readonly agents: AgentRegistryFace | undefined
  private readonly approval: ApprovalFace | undefined
  private readonly workingDirectory: WorkingDirectoryFace | undefined
  private readonly landingClient = new AbortController()
  private readonly readiness = new Map<string, BackendReadiness>()
  private readonly authStatuses = new Map<string, BackendAuthStatus>()
  private readonly agentVersions = new Map<string, string>()
  private readonly appliedTitles = new Map<string, { title: string; eventSeq: number }>()
  private readonly applyingBackendTitle = new Set<string>()
  private presetRegistrar: AcpPresetRegistrar | undefined
  private projectionHandle: ProjectionHandle<AcpProjectionState> | undefined
  private started = false
  private disposed = false

  constructor(ctx: Context, config: ResolvedConfig) {
    this.ctx = ctx
    this.config = config
    this.backends = config.backends
    this.logger = {
      debug: (message, ...args) => {
        if (this.config.debug) ctx.logger.debug(message, ...args)
      },
      warn: (message, ...args) => ctx.logger.warn(message, ...args),
      error: (message, ...args) => ctx.logger.error(message, ...args),
    }
    for (const backend of config.backends) {
      this.backendById.set(backend.id, backend)
      this.backendByPreset.set(backend.presetId, backend)
    }
    const subprocess = ctx.get('subprocess', false) as SubprocessFace | undefined
    const storageDomain = ctx.get('storageDomain', false) as StorageDomainFacility | undefined
    this.spawner = subprocess === undefined
      ? unavailableSpawner()
      : createDshProcessSpawner(subprocess)
    this.storage = new AcpSessionStore(storageDomain, this.logger)
    this.agentPresets = ctx.get('agentPresets', false) as AgentPresetRegistryLike | undefined
    this.agents = ctx.get('agents', false) as AgentRegistryFace | undefined
    this.approval = ctx.get('approval', false) as ApprovalFace | undefined
    this.workingDirectory = ctx.get('workingDirectory', false) as WorkingDirectoryFace | undefined
    this.adapter = new AcpLlmAdapter(this)
    this.acpTool = createAcpTool({
      completeTool: input => this.completeTool(input),
    })
  }

  /** Diagnostics: how many bindings currently hold a live CLI process. */
  get liveClientCount(): number {
    let count = 0
    for (const binding of this.bindings.values()) if (binding.hasLiveClient) count += 1
    return count
  }

  /** Diagnostics: known backends. */
  get knownBackends(): readonly ResolvedBackend[] {
    return this.backends
  }

  /** Executable readiness for one backend, when it has been probed. */
  readinessFor(backendId: string): BackendReadiness | undefined {
    return this.readiness.get(backendId)
  }

  /** Re-resolve every enabled backend executable (no CLI handshake). */
  async refreshReadiness(): Promise<void> {
    const probe = this.ctx.get('subprocess', false) as ExecutableProbeLike | undefined
    const results = await Promise.all(this.backends.map(async (backend) => {
      const readiness = await probeBackend(probe, backend, { env: backend.env })
      return [backend.id, readiness] as const
    }))
    for (const [id, readiness] of results) {
      this.readiness.set(id, readiness)
      const backend = this.backendById.get(id)
      if (backend === undefined) continue
      if (readiness.status === 'ready') {
        this.logger.debug?.(`acp-bridge: backend ${id} resolved to ${readiness.resolvedPath ?? backend.command}`)
      } else {
        this.logger.warn(backendMissingWarning(backend, readiness))
      }
    }
  }

  /** Current status snapshot consumed by `/acp-status` and the Settings row. */
  statusSnapshot(): BackendStatusSnapshot {
    const checkedAt = Math.max(0, ...[...this.readiness.values()].map(item => item.checkedAt))
    return {
      checkedAt,
      backends: this.backends.map(backend => statusView(
        backend as GuidanceBackend,
        this.readiness.get(backend.id),
        this.authStatuses.get(backend.id),
        this.agentVersions.get(backend.id),
      )),
    }
  }

  /** Human-readable `/acp-status` output. */
  formatStatus(): string {
    return formatStatusSnapshot(this.statusSnapshot())
  }

  /**
   * Start each selected backend (initialize only) to verify the install and,
   * when advertised, read its authentication status. This explicitly spawns
   * CLIs, so it is only reachable from `/acp-status check` and the Settings
   * "Check" button.
   */
  async checkBackends(backendId: string | undefined, signal: AbortSignal): Promise<void> {
    const selected = backendId === undefined || backendId === '' || backendId === 'all'
      ? this.backends
      : this.backends.filter(backend => backend.id === backendId)
    for (const backend of selected) {
      signal.throwIfAborted()
      const controller = new AbortController()
      const timer = setTimeout(
        () => controller.abort(new Error('backend check timed out')),
        (backend.startupTimeoutMs ?? 20_000) + 5_000,
      )
      timer.unref?.()
      const lifetime = AbortSignal.any([signal, controller.signal])
      const previous = this.readiness.get(backend.id)
      const client = createAcpClient({
        backend: toBackendSpec(backend),
        cwd: process.cwd(),
        spawner: this.spawner,
        logger: this.logger,
      })
      try {
        const handshake = await client.initialize(lifetime)
        this.readiness.set(backend.id, {
          status: 'ready',
          ...previous?.resolvedPath === undefined ? {} : { resolvedPath: previous.resolvedPath },
          checkedAt: Date.now(),
        })
        if (handshake.agentInfo?.version !== undefined) {
          this.agentVersions.set(backend.id, handshake.agentInfo.version)
        }
        let auth = handshake.authStatus ?? client.authStatus
        // Codex reports `unknown` first and pushes `_auth/status_update` right
        // after the initialize response. Give that push a short window before
        // closing the probe connection; it is advisory and bounded.
        if (auth?.state === 'unknown' && lifetime.aborted === false) {
          const deadline = Date.now() + 750
          while (client.authStatus?.state === 'unknown' && Date.now() < deadline && !lifetime.aborted) {
            await new Promise(resolve => setTimeout(resolve, 50))
          }
          auth = client.authStatus ?? auth
        }
        if (auth !== undefined) {
          this.authStatuses.set(backend.id, { ...auth, checkedAt: Date.now(), source: 'probe' })
        }
      } catch (error) {
        this.readiness.set(backend.id, {
          status: 'error',
          ...previous?.resolvedPath === undefined ? {} : { resolvedPath: previous.resolvedPath },
          error: message(error),
          checkedAt: Date.now(),
        })
      } finally {
        clearTimeout(timer)
        await client.close().catch(() => {})
      }
    }
  }

  /** Register the projection + presets and bind already-live ACP agents (no spawn). */
  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    await this.storage.open()
    if (this.backends.length === 0) this.logger.warn(`acp-bridge: ${describeEmptyBackends()}`)
    await this.refreshReadiness()

    const projections = this.ctx.get('sessionProjections', false) as SessionProjectionFace | undefined
    if (projections === undefined) {
      this.logger.warn('acp-bridge: sessionProjections service is unavailable; the sidebar ACP icon cannot be derived')
    } else {
      try {
        this.projectionHandle = await projections.register(createAcpProjectionDefinition({
          backendForPreset: presetId => this.projectionForPreset(presetId),
          backendForModel: model => this.projectionForBackend(this.backendForModel(model)),
        }))
      } catch (error) {
        this.logger.warn(`acp-bridge: failed to register the acp session projection: ${message(error)}`)
      }
    }

    if (this.config.registerPresets) {
      if (this.agentPresets !== undefined) {
        await this.registerPresetsNow()
      } else {
        // The preset registry may mount after this plugin (composition order is
        // not guaranteed); register as soon as the optional service appears.
        this.deferPresetRegistration()
      }
    } else {
      this.logger.debug('acp-bridge: registerPresets=false; ACP presets are not registered')
    }
    this.ctx.inject?.(['commands'], (child: Context) => registerAcpCommands(child, this))
  }

  /** Register one identity preset per enabled backend (idempotent). */
  private async registerPresetsNow(): Promise<void> {
    const registrar = new AcpPresetRegistrar({
      registry: this.agentPresets,
      readiness: this.readiness,
      backends: this.backends,
      logger: this.logger,
    })
    this.presetRegistrar = registrar
    await registrar.register()
  }

  /** Wait for the optional `agentPresets` service, then register presets. */
  private deferPresetRegistration(): void {
    try {
      this.ctx.inject(['agentPresets'], (child: Context) => {
        const registry = child.get('agentPresets', false) as AgentPresetRegistryLike | undefined
        if (registry === undefined || this.disposed) return
        this.agentPresets = registry
        void this.registerPresetsNow().catch((error) => {
          this.logger.warn(`acp-bridge: deferred preset registration failed: ${message(error)}`)
        })
      })
    } catch (error) {
      this.logger.warn(`acp-bridge: cannot wait for the agentPresets service: ${message(error)}`)
    }
  }

  // ------------------------------------------------------------- AdapterBridge

  listBackends(): readonly ResolvedBackend[] {
    return this.backends
  }

  backendForModel(model: string): ResolvedBackend | undefined {
    return this.backendById.get(model)
  }

  bindingFor(sessionId: SessionId): AcpSessionBinding | undefined {
    return this.bindings.get(String(sessionId))
  }

  agentForSession(sessionId: SessionId): Agent | undefined {
    return this.agents?.get(sessionId)
  }

  attachmentStore(): AttachmentFace | undefined {
    return this.ctx.get('attachments', false) as AttachmentFace | undefined
  }

  supportsImages(model: string): boolean | undefined {
    return this.imageCapabilities.get(model)
  }

  async bindingForCommand(agent: Agent): Promise<AcpSessionBinding> {
    const model = agent.model.current()
    const backend = model?.provider === 'acp' ? this.backendForModel(model.model) : undefined
    const binding = backend === undefined ? undefined : await this.ensureAttached(agent.session.id, backend)
    if (binding === undefined) throw new BridgeError('ACP_NO_BINDING', 'Select an ACP backend for this session first')
    return binding
  }

  stepInput(sessionId: SessionId, signal: AbortSignal): AcpStepInput | undefined {
    const input = this.steps.get(signal)
    return input?.sessionId === sessionId ? input : undefined
  }

  async beforeStep(
    agent: Agent,
    position: { turn: number; step: number; signal: AbortSignal; modelSelection: { provider: string } },
    messages: readonly UserMessage[],
    next: () => Promise<PreStepDecision>,
  ): Promise<PreStepDecision> {
    const { turn, step, signal, modelSelection } = position
    const id = String(agent.session.id)
    if (modelSelection.provider !== 'acp') return next()
    const userInput = messages.filter(message => message.source.kind === 'user')
    if (this.storage.get(id)?.paused === true || this.interrupting.has(id)) {
      if (userInput.length > 0) agent.inbox.splice(step === 1 ? 'next-turn' : 'next-step', 0, 0, userInput)
      return { kind: 'reject' }
    }
    if (step > 1 && userInput.length > 0) {
      // The driver can claim input just before the deferred inbox observer runs.
      agent.cancel({ kind: 'user' }, { keepInbox: true })
      this.prioritizeFollowups(agent, userInput)
      return { kind: 'reject' }
    }
    const decision = await next()
    if (decision.kind === 'reject') return decision
    const accepted = new Set(decision.messages.map(message => message.id))
    const inputs = userInput.filter(message => accepted.has(message.id))
    this.steps.set(signal, { sessionId: agent.session.id, turn, step, messages: inputs })
    return { ...decision, messages: inputs }
  }

  /** DSH's native steering actions insert user messages into the next-step inbox. */
  onInboxInserted(agent: Agent, inserted: UserMessage): void {
    const id = String(agent.session.id)
    if (inserted.source.kind !== 'user' || agent.status !== 'running' || agent.model.current()?.provider !== 'acp'
      || this.scheduledSteering.has(id) || !agent.inbox.nextStep.some(item => item.id === inserted.id)) return
    this.scheduledSteering.add(id)
    queueMicrotask(() => {
      this.scheduledSteering.delete(id)
      if (this.disposed || this.agentForSession(agent.session.id) !== agent || agent.status !== 'running'
        || agent.model.current()?.provider !== 'acp' || this.storage.get(id)?.paused === true || this.interrupting.has(id)) return
      const steering = agent.inbox.nextStep.filter(item => item.source.kind === 'user')
      if (steering.length === 0) return
      try {
        const admitted = steering.filter(item => agent.inbox.remove(item.id))
        if (admitted.length === 0) return
        // Waking with followup after abort reserves the next turn in the native driver.
        agent.cancel({ kind: 'user' }, { keepInbox: true })
        this.prioritizeFollowups(agent, admitted)
      } catch (error) {
        this.logger.warn(`ACP: could not interrupt via the inbox: ${message(error)}`)
      }
    })
  }

  private prioritizeFollowups(agent: Agent, messages: readonly UserMessage[]): void {
    const queued = [...agent.inbox.nextTurn]
    for (const message of messages) agent.followup(message)
    if (queued.length > 0) agent.inbox.splice('next-turn', 0, queued.length + messages.length, [...messages, ...queued])
  }

  async interrupt(agent: Agent, binding: AcpSessionBinding, message: UserMessage, signal: AbortSignal): Promise<void> {
    const id = String(agent.session.id)
    if (binding.paused) throw new BridgeError('ACP_PAUSED', 'Resume the ACP session before sending')
    if (this.interrupting.has(id)) throw new BridgeError('ACP_STEERING_UNSUPPORTED', 'An interrupt is already being sent')
    signal.throwIfAborted()
    this.interrupting.add(id)
    try {
      agent.cancel({ kind: 'user' }, { keepInbox: true })
      await binding.cancel()
      await agent.whenIdle()
      signal.throwIfAborted()
      if (binding.paused || this.bindingFor(agent.session.id) !== binding || agent.model.current()?.model !== binding.backend.id) {
        throw new BridgeError('ACP_NO_BINDING', 'The ACP session changed before the interrupt could be sent')
      }
      await agent.runMaintenance(() => {
        this.prioritizeFollowups(agent, [message])
        this.interrupting.delete(id)
        return Promise.resolve()
      })
    } finally {
      this.interrupting.delete(id)
    }
  }

  /**
   * Attach on demand (model-picker route).
   *
   * A Session created from a non-ACP preset but switched to an `acp/<backend>`
   * model has no binding yet. Attaching here keeps that route usable without
   * requiring an ACP preset; `attachAgent` is idempotent.
   */
  async ensureAttached(sessionId: SessionId, backend: ResolvedBackend): Promise<AcpSessionBinding | undefined> {
    if (this.disposed) return undefined
    const existing = this.bindings.get(String(sessionId))
    if (existing?.backend.id === backend.id) return existing
    const agent = this.agentForSession(sessionId)
    if (agent === undefined || agent.session.header.origin === 'subagent') return undefined
    try {
      await this.attachAgent(agent, backend, false)
    } catch (error) {
      this.logger.warn(`acp-bridge: lazy attach for ${String(sessionId)} failed: ${message(error)}`)
      return undefined
    }
    const binding = this.bindings.get(String(sessionId))
    return binding?.backend.id === backend.id ? binding : undefined
  }

  // ---------------------------------------------------------------- lifecycle

  /** Serial `agent/created` listener: route the model and attach without spawning. */
  onAgentCreated(payload: { agent: Agent; source?: SessionStartSource }): void {
    if (this.disposed) return
    const agent = payload.agent
    if (agent.session.header.origin === 'subagent') return
    const backend = this.backendForAgent(agent, payload.source === 'resume')
    if (backend === undefined) return
    void this.attachAgent(agent, backend).catch((error) => {
      this.logger.warn(`acp-bridge: could not attach session ${String(agent.session.id)}: ${message(error)}`)
    })
  }

  onModelSelected(sessionId: SessionId): void {
    queueMicrotask(() => {
      const agent = this.agentForSession(sessionId)
      if (this.disposed || agent === undefined) return
      const selection = agent.model.current()
      if (selection?.provider === 'acp') return
      const binding = this.bindingFor(sessionId)
      if (!binding?.promptOpen) void this.detach(sessionId)
      else void agent.whenIdle().then(() => {
        if (agent.model.current()?.provider !== 'acp' && this.bindingFor(sessionId) === binding) return this.detach(sessionId)
      }).catch(error => this.logger.warn(`ACP: ${message(error)}`))
    })
  }

  /**
   * `agent-preset/selected` listener: switch routing or detach when leaving ACP.
   *
   * The registry emits this event from inside its `session/event` observer, i.e.
   * while the session log is publishing an append. `agent.model.select()` and
   * binding detach both append/mutate, so the real work is deferred one
   * microtask past that publication to avoid "session append cannot reenter".
   */
  onPresetSelected(sessionId: SessionId, presetId: string): void {
    if (this.disposed) return
    queueMicrotask(() => {
      if (this.disposed) return
      void this.applyPresetSelection(sessionId, presetId).catch((error) => {
        this.logger.warn(`acp-bridge: preset selection for ${String(sessionId)} failed: ${message(error)}`)
      })
    })
  }

  private async applyPresetSelection(sessionId: SessionId, presetId: string): Promise<void> {
    const agent = this.agents?.get(sessionId)
    if (agent === undefined || agent.session.header.origin === 'subagent') return
    const backend = this.backendByPreset.get(presetId)
    if (backend !== undefined) {
      const existing = this.bindings.get(String(sessionId))
      if (existing !== undefined && existing.backend.id !== backend.id) await this.detach(sessionId)
      await this.attachAgent(agent, backend)
      return
    }
    // Leaving ACP: close the process, keep the log, and never leave the
    // selection on acp/<old-backend> (otherwise the next turn still routes here).
    await this.detach(sessionId)
    const fallback = (this.ctx.get('agentDefaultModel', false) as AgentDefaultModelFace | undefined)?.currentSelection?.()
    if (fallback !== undefined) {
      try {
        agent.model.select(fallback as unknown as Parameters<typeof agent.model.select>[0])
      } catch (error) {
        this.logger.warn(`acp-bridge: could not restore the default model selection: ${message(error)}`)
      }
    } else {
      this.logger.warn('acp-bridge: session left ACP but no default model is available; reselect a model before prompting')
    }
  }

  /** `agent/disposed` listener: close the process but keep the storage mapping. */
  onAgentDisposed(payload: { agent: Agent }): void {
    void this.detach(payload.agent.session.id)
  }

  /** `session/disposed` listener: detach without deleting recovery metadata. */
  onSessionDisposed(session: { id: SessionId }): void {
    this.appliedTitles.delete(String(session.id))
    void this.detach(session.id)
  }

  /**
   * Archive closes the CLI immediately (archived sessions must not hold
   * processes); the binding and storage mapping stay for unarchive.
   */
  async onSessionArchived(request: { sessionId: SessionId }): Promise<void> {
    const binding = this.bindings.get(String(request.sessionId))
    if (binding === undefined) return
    await binding.shutdownClient()
  }

  /** Re-attach already-live ACP sessions after a plugin reload (no spawning). */
  hydrateLiveAgents(): void {
    if (this.disposed) return
    const agents = this.agents?.list() ?? []
    for (const agent of agents) {
      if (agent.session.header.origin === 'subagent') continue
      const backend = this.backendForAgent(agent, true)
      if (backend === undefined) continue
      void this.attachAgent(agent, backend).catch((error) => {
        this.logger.warn(`acp-bridge: could not hydrate session ${String(agent.session.id)}: ${message(error)}`)
      })
    }
  }

  /** `acp_tool.execute()` delegation for the adapter-created mirror call. */
  async completeTool(input: {
    agent: Agent
    callId: string
    args: { title: string; kind?: string; input?: string }
    exec: Parameters<AcpSessionBinding['completeTool']>[0]['exec']
  }): Promise<{ text: string }> {
    const binding = this.bindings.get(String(input.agent.session.id))
    if (binding === undefined) {
      throw new BridgeError(
        'ACP_NO_BINDING',
        'This session has no ACP binding; the mirrored acp_tool call cannot be settled',
      )
    }
    return binding.completeTool(input)
  }

  /** Idempotent teardown for plugin unload/HMR. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.landingClient.abort(new Error('acp-bridge disposed'))
    const bindings = [...this.bindings.values()]
    this.bindings.clear()
    for (const release of this.restrictions.values()) release()
    this.restrictions.clear()
    await Promise.allSettled(bindings.map(binding => binding.dispose()))
    await this.presetRegistrar?.dispose()
    this.presetRegistrar = undefined
    if (this.projectionHandle !== undefined) {
      try {
        await this.projectionHandle.dispose()
      } catch (error) {
        this.logger.warn(`acp-bridge: failed to dispose the acp projection: ${message(error)}`)
      }
      this.projectionHandle = undefined
    }
    await this.storage.close()
  }

  // ----------------------------------------------------------------- internals

  private backendForAgent(agent: Agent, preferRoute = false): ResolvedBackend | undefined {
    const model = agent.model.current()
    if (model?.provider === 'acp') return this.backendForModel(model.model)
    if (preferRoute && model !== undefined) return undefined
    const preset = this.agentPresets?.presetForSession?.(agent.session)
      ?? agent.session.header.agentPreset
      ?? null
    if (preset === null || preset === '') return undefined
    return this.backendByPreset.get(preset)
  }

  private async attachAgent(agent: Agent, backend: ResolvedBackend, selectRoute = true): Promise<void> {
    const id = String(agent.session.id)
    for (let pending = this.attaching.get(id); pending !== undefined; pending = this.attaching.get(id)) {
      await pending.catch(() => {})
    }
    const task = this.createBinding(agent, backend, selectRoute)
    this.attaching.set(id, task)
    try {
      await task
    } finally {
      if (this.attaching.get(id) === task) this.attaching.delete(id)
    }
  }

  private async createBinding(agent: Agent, backend: ResolvedBackend, selectRoute: boolean): Promise<void> {
    if (this.disposed) return
    const sessionId = agent.session.id
    const current = agent.model.current()
    if (selectRoute && (current?.provider !== 'acp' || current.model !== backend.id)) {
      agent.model.select({ provider: 'acp', model: backend.id })
    }
    const existing = this.bindings.get(String(sessionId))
    if (existing !== undefined) {
      if (existing.backend.id === backend.id && existing.agent === agent) return
      await this.detach(sessionId)
    }
    const cwd = await this.resolveCwd(agent)
    if (this.disposed || this.agentForSession(sessionId) !== agent) return
    const releases: (() => void)[] = []
    try {
      const release = agent.ctx.tools.restrict({ allow: ['acp_tool'] })
      if (typeof release === 'function') releases.push(release)
    } catch (error) {
      this.logger.debug(`acp-bridge: tools.restrict skipped for ${String(sessionId)}: ${message(error)}`)
    }
    try {
      const systemPrompt = agent.ctx.get('systemPrompt', false)
      if (systemPrompt !== undefined) {
        // On 0.2.2-rc.5, prompt refresh re-adds required providers after
        // assembly. Scope the empty working-directory presentation to ACP.
        releases.push(systemPrompt.context({
          name: 'working-directory:current', order: systemPrompt.getContextOrder('WORKING_DIRECTORY'),
          text: '', interpolate: false,
        }))
      }
    } catch (error) {
      this.logger.debug(`acp-bridge: working directory context presentation could not be scoped: ${message(error)}`)
    }
    this.restrictions.set(String(sessionId), () => { for (const release of releases) release() })
    const binding = new Binding({
      sessionId,
      agent,
      backend,
      cwd,
      spawner: this.spawner,
      storage: this.storage,
      approval: this.approval,
      questions: this.ctx.get('userQuestions', false) as QuestionsFace | undefined,
      logger: this.logger,
      liveClientCount: () => this.liveClientCount,
      maxConcurrentSessions: this.config.maxConcurrentSessions,
      onClientStateChange: () => {},
      onImageCapability: supported => { this.imageCapabilities.set(backend.id, supported) },
      onSessionTitle: title => { this.applyBackendTitle(agent, title) },
      onAuthStatus: status => {
        this.authStatuses.set(backend.id, { ...status, checkedAt: Date.now(), source: 'update' })
        if (status.state === 'unauthenticated') {
          this.logger.warn(`acp-bridge: backend ${backend.id} reports unauthenticated; ${backend.authHint ?? 'sign in with the backend CLI'}`)
        }
      },
    })
    this.bindings.set(String(sessionId), binding)
    this.logger.debug(`acp-bridge: attached ${String(sessionId)} to backend ${backend.id} (cwd ${cwd}); CLI starts lazily`)
  }

  /**
   * A user renamed a DSH session: forward the explicit title to the live ACP
   * session when the backend advertises `session/set_title`. Titles produced by
   * this bridge are filtered by `applyingBackendTitle` and the recorded event
   * sequence.
   */
  onSessionTitleEvent(
    session: { id: SessionId },
    event: {
      seq: number
      data: { title: string; source: { kind: string }; messageSeqs: readonly unknown[] }
    },
  ): void {
    if (event.data.source.kind !== 'user' || event.data.messageSeqs.length !== 0) return
    const id = String(session.id)
    if (this.applyingBackendTitle.has(id)) return
    if (this.appliedTitles.get(id)?.eventSeq === event.seq) return
    const binding = this.bindings.get(id)
    if (binding === undefined) return
    void binding.syncTitle(event.data.title).catch((error) => {
      this.logger.debug?.(`acp-bridge: could not sync the DSH title to ${binding.backend.id}: ${message(error)}`)
    })
  }

  private async detach(sessionId: SessionId): Promise<void> {
    this.restrictions.get(String(sessionId))?.()
    this.restrictions.delete(String(sessionId))
    this.appliedTitles.delete(String(sessionId))
    const binding = this.bindings.get(String(sessionId))
    if (binding === undefined) return
    this.bindings.delete(String(sessionId))
    await binding.dispose()
  }

  private titleService(): SessionTitleService | undefined {
    return this.ctx.get('sessionTitle', false) as SessionTitleService | undefined
  }

  /**
   * Adopt a title pushed by the ACP backend. `sessionTitle.rename()` is the
   * public DSH API that normalizes, pins, and appends the durable title event.
   * A user rename is detected by its newer event sequence and must win.
   */
  /** Apply one backend-pushed title; public for title-policy tests and adapters. */
  applyBackendTitle(agent: Agent, title: string): void {
    const normalized = title.trim()
    if (normalized === '') return
    const service = this.titleService()
    if (service === undefined) {
      this.logger.debug?.('acp-bridge: sessionTitle service is unavailable; backend title ignored')
      return
    }
    const session = agent.session
    const id = String(session.id)
    const current = service.get(session)
    if (current?.title === normalized) {
      this.appliedTitles.set(id, { title: current.title, eventSeq: current.eventSeq })
      return
    }
    const previous = this.appliedTitles.get(id)
    if (current?.source.kind === 'user' && (previous === undefined || current.eventSeq !== previous.eventSeq)) {
      this.logger.debug?.(`acp-bridge: keeping the user title for ${id}; backend title "${normalized}" ignored`)
      return
    }
    this.applyingBackendTitle.add(id)
    try {
      const snapshot: SessionTitleSnapshot = service.rename(session, normalized)
      this.appliedTitles.set(id, { title: snapshot.title, eventSeq: snapshot.eventSeq })
      this.logger.debug?.(`acp-bridge: applied backend title for ${id}: ${snapshot.title}`)
    } catch (error) {
      this.logger.debug?.(`acp-bridge: could not apply backend title for ${id}: ${message(error)}`)
    } finally {
      this.applyingBackendTitle.delete(id)
    }
  }

  private async resolveCwd(agent: Agent): Promise<string> {
    const signal = this.landingClient.signal
    if (this.workingDirectory !== undefined) {
      try {
        const cwd = await this.workingDirectory.ensure(agent, signal)
        if (cwd !== undefined && cwd !== '') return cwd
      } catch (error) {
        this.logger.debug(`acp-bridge: workingDirectory.ensure failed, using session header cwd: ${message(error)}`)
      }
    }
    const headerCwd = agent.session.header.cwd
    if (headerCwd !== undefined && headerCwd !== '') return headerCwd
    return process.cwd()
  }

  private projectionForPreset(presetId: string): { backend: string; label: string; icon: string } | undefined {
    return this.projectionForBackend(this.backendByPreset.get(presetId))
  }

  private projectionForBackend(backend: ResolvedBackend | undefined): { backend: string; label: string; icon: string } | undefined {
    if (backend === undefined) return undefined
    return { backend: backend.id, label: backend.label, icon: normalizeIconKey(backend.icon, backend.id) }
  }
}

/** Spawner used when the host has no subprocess service: fails with a clear error. */
function unavailableSpawner(): AcpProcessSpawner {
  const fail = async (): Promise<never> => {
    throw new BridgeError('ACP_DISPOSED', 'The host subprocess service is unavailable; ACP CLIs cannot be started')
  }
  return {
    resolveExecutable: fail,
    spawn: () => {
      throw new BridgeError('ACP_DISPOSED', 'The host subprocess service is unavailable; ACP CLIs cannot be started')
    },
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export type { ApprovalOutcome }
