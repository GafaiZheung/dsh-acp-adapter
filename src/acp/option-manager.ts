/**
 * Session configuration & option manager extracted from `StdioAcpClient`.
 *
 * Normalizes ACP `configOptions`, legacy `modes`/`models`, executes
 * `session/options` catalog discovery when supported by the backend dialect,
 * and handles `session/set_config_option` / legacy `session/set_mode`.
 */
import type { AcpSetupTrace, RpcErrorPhase } from './errors'
import { measureSetup } from './errors'
import type { AcpSessionOption } from './interaction'
import { sessionOptions } from './interaction'
import { InvalidParamsError, JsonRpcRemoteError } from './jsonrpc'
import type { JsonRpcPeer } from './jsonrpc'
import type { AcpInitializeResult, AcpLogger, AcpProtocolVersion } from './types'
import { parseWith, resumeSessionResultSchema } from './wire-schema'
import type { BackendDialect } from '../backends/types'

export interface OptionManagerContext {
  readonly label: string
  readonly cwd: string
  readonly sessionSetupTimeoutMs: number
  readonly traceSetup?: AcpSetupTrace
  readonly logger?: AcpLogger
  readonly mapRpcError: (error: unknown, phase: RpcErrorPhase) => Error
  readonly onModelChanged?: () => void
  readonly getDialect?: () => BackendDialect
  readonly getProtocolVersion?: () => AcpProtocolVersion
}

export class AcpOptionManager {
  private sessionConfig: { options: readonly unknown[]; modes?: unknown; models?: unknown } = { options: [] }

  constructor(private readonly ctx: OptionManagerContext) {}

  private normalize(options: readonly AcpSessionOption[], dialect = this.ctx.getDialect?.()): readonly AcpSessionOption[] {
    return dialect?.normalizeSessionOptions !== undefined
      ? dialect.normalizeSessionOptions(options)
      : options
  }

  get options(): readonly AcpSessionOption[] {
    return this.normalize(sessionOptions(this.sessionConfig.options, this.sessionConfig.modes, this.sessionConfig.models))
  }

  updateSessionConfig(session: { configOptions?: readonly unknown[]; modes?: unknown; models?: unknown }): void {
    const previousModel = session.configOptions === undefined
      ? undefined
      : this.options.find(option => option.category === 'model')?.currentValue
    this.sessionConfig = {
      options: session.configOptions ?? this.sessionConfig.options,
      modes: session.modes ?? this.sessionConfig.modes,
      models: session.models ?? this.sessionConfig.models,
    }
    if (previousModel !== undefined && previousModel !== this.options.find(option => option.category === 'model')?.currentValue) {
      this.ctx.onModelChanged?.()
    }
  }

  setModeFromUpdate(mode: string): void {
    if (typeof this.sessionConfig.modes === 'object' && this.sessionConfig.modes !== null) {
      this.sessionConfig.modes = { ...this.sessionConfig.modes, currentModeId: mode }
    }
  }

  /** Read sessionless catalog options when advertised by the agent or backend dialect. */
  async discoverOptions(
    peer: JsonRpcPeer,
    handshake: AcpInitializeResult,
    dialect: BackendDialect,
    signal: AbortSignal,
  ): Promise<readonly AcpSessionOption[] | undefined> {
    const supported = handshake.capabilities.options === true
      || dialect.quirks?.supportsSessionOptions?.(handshake.agentInfo) === true
    if (!supported) {
      return undefined
    }
    const isV2 = this.ctx.getProtocolVersion?.() === 2 || handshake.protocolVersion === '2'
    try {
      const result = await measureSetup('session/options', () => peer.request('session/options', isV2
        ? { cwd: this.ctx.cwd }
        : { cwd: this.ctx.cwd, mcpServers: [] }, { signal, timeoutMs: this.ctx.sessionSetupTimeoutMs, label: 'session/options' }), this.ctx.traceSetup)
      const parsed = parseWith(resumeSessionResultSchema, result, `${this.ctx.label} session/options`)
      return this.normalize(sessionOptions(parsed.configOptions ?? [], parsed.modes, parsed.models), dialect)
    } catch (error) {
      if (error instanceof JsonRpcRemoteError && (error.code === -32601 || error.code === -32602)) return undefined
      const failure = this.ctx.mapRpcError(error, 'options') as Error & { phase?: string }
      failure.phase ??= 'session/options'
      throw failure
    }
  }

  async selectOptionById(
    peer: JsonRpcPeer,
    sessionId: string | undefined,
    configId: string,
    value: string,
    signal: AbortSignal,
  ): Promise<AcpSessionOption> {
    const option = this.options.find(candidate => candidate.id === configId)
    if (option === undefined || option.mutable === false) {
      throw new InvalidParamsError(`The ACP option "${configId}" is unavailable`)
    }
    return this.selectOption(peer, sessionId, option, value, signal)
  }

  async selectOption(
    peer: JsonRpcPeer,
    sessionId: string | undefined,
    option: AcpSessionOption,
    value: string,
    signal: AbortSignal,
  ): Promise<AcpSessionOption> {
    await this.setOption(peer, sessionId, option.id, value, signal)
    const updated = this.options.find(candidate => candidate.id === option.id)
    if (updated?.currentValue !== value) {
      throw new InvalidParamsError(`The backend kept ${option.name} at ${updated?.currentValue ?? 'its default'}`)
    }
    return updated
  }

  async setOption(
    peer: JsonRpcPeer,
    sessionId: string | undefined,
    id: string,
    value: string,
    signal: AbortSignal,
  ): Promise<void> {
    const option = this.options.find(candidate => candidate.id === id)
    if (sessionId === undefined || option === undefined || option.mutable === false || !option.options.some(choice => choice.value === value)) {
      throw new InvalidParamsError('The ACP option or value is unavailable')
    }
    const legacy = option.legacy === 'mode'
    const isV2 = this.ctx.getProtocolVersion?.() === 2
    const params = legacy
      ? { sessionId, modeId: value }
      : isV2
        ? { sessionId, configId: id, type: 'id', value }
        : { sessionId, configId: id, value }
    const result = await peer.request(
      legacy ? 'session/set_mode' : 'session/set_config_option',
      params,
      { timeoutMs: this.ctx.sessionSetupTimeoutMs, signal },
    )
    if (legacy && typeof this.sessionConfig.modes === 'object' && this.sessionConfig.modes !== null) {
      this.sessionConfig.modes = { ...this.sessionConfig.modes, currentModeId: value }
    } else {
      const parsed = parseWith(resumeSessionResultSchema, result, `${this.ctx.label} session/set_config_option`)
      if (parsed.configOptions === undefined) throw new InvalidParamsError('The ACP agent did not confirm its settings')
      this.updateSessionConfig(parsed)
    }
  }
}
