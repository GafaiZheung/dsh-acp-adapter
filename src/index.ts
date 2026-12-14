/**
 * Host entry for `dsh-acp-adapter`.
 *
 * The plugin is a normal Cordis plugin: it registers a custom `LlmAdapter`
 * (provider `acp`), the `acp_tool` reflection tool, the `acp` session
 * projection, one identity preset per runnable backend, and the lifecycle
 * listeners that route DSH sessions to external ACP agent CLIs.
 *
 * Nothing here replaces the global `AgentFactory`, adds SessionEvent types, or
 * touches subagents: ACP sessions stay ordinary DSH sessions whose provider
 * call happens to be an external agent process.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type { ScopeKey } from '@deepseek-ai/dsh-scope'
import type { ToolDefinition, ToolRegistry } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-workspace'
import { Config, resolveConfig } from './config'
import type { BridgeConfig } from './config'
import { AcpBridgeService } from './bridge'
import { registerAcpRemotes } from './remotes'
import { ACP_TOOL_NAME } from './tools'
import { FORGE_WORKTREE_RECORD_TYPE } from './worktree'

export const name = 'acp-bridge'

/**
 * Required services. `approval`, `storageDomain`, `agentPresets`, and
 * `workingDirectory` stay optional and are queried with `ctx.get`:
 * approval fails closed, storage degrades to memory, unresolved presets are marked with a
 * warning, and the working directory falls back to the session header.
 */
export const inject = ['llm', 'tools', 'agents', 'subprocess', 'sessionProjections']

export { Config }
export type { BridgeConfig }

interface SettingsPresentationService {
  configure?(presentation: { auto?: boolean }, owner?: unknown): () => void
}

/**
 * Admit `acp_tool` in the unscoped catalog (so `ctx.tools.include()` conflict
 * checks and `agent.ctx.tools.restrict({ allow: ['acp_tool'] })` recognize the
 * inherited tool name) and for scoped Agent queries whose active route is `acp`.
 */
export function admitsAcpTool(scope: ScopeKey | undefined): boolean {
  if (scope === undefined) return true
  const model = (scope as { model?: { current?: () => { provider?: string } | undefined } }).model
  return model?.current?.()?.provider === 'acp'
}

/** Build the scoped `ToolRegistry` source exposing `acp_tool` only to ACP agents. */
export function createAcpToolSource(tool: ToolDefinition): Pick<ToolRegistry, 'get' | 'getAll'> {
  return {
    get: (toolName, scope) => (toolName === tool.name && admitsAcpTool(scope) ? tool : undefined),
    getAll: scope => (admitsAcpTool(scope) ? [tool] : []),
  }
}

/** Plugin activation. */
export async function apply(ctx: Context, config: BridgeConfig): Promise<void> {
  const resolved = resolveConfig(config)
  const logger = ctx.logger
  const bridge = new AcpBridgeService(ctx, resolved)

  // Inform DSH's settings service that this bundle supplies its own
  // `plugins.bundle.config` configuration page rather than an auto-generated one.
  ctx.inject?.(['settings'], (child) => {
    child.effect(() => {
      const settings = child.get('settings', false) as SettingsPresentationService | undefined
      return settings?.configure?.({ auto: false }, ctx.fiber) ?? (() => {})
    }, 'acp-bridge: settings presentation')
  })

  // 1. Provider route first: it must exist before any session can select it.
  ctx.effect(() => ctx.llm.registerAdapter(['acp'], bridge.adapter), 'acp-bridge: llm adapter')

  // 2. The mirrored tool is included via a scoped tool source so ordinary
  //    non-ACP sessions never see or dispatch it while ACP agents always do.
  const acpToolSource = createAcpToolSource(bridge.acpTool)
  ctx.effect(() => ctx.tools.include(acpToolSource), 'acp-bridge: acp_tool')

  // 3. Projection + backend presets (probe CLIs; skip missing ones with a warning).
  await bridge.start()
  registerAcpRemotes(ctx, bridge)

  // 4. Session lifecycle.
  ctx.on('agent/created', (payload) => {
    bridge.onAgentCreated(payload)
    return undefined
  })
  ctx.on('agent-preset/selected', (sessionId, presetId) => {
    bridge.onPresetSelected(sessionId, presetId)
  })
  ctx.on('agent/disposed', (payload) => {
    bridge.onAgentDisposed(payload)
  })
  ctx.on('session/disposed', (session) => {
    bridge.onSessionDisposed(session)
  })
  ctx.on('session/event', (session, event) => {
    if (event.type === 'model/selection') bridge.onModelSelected(session.id)
    if (event.type === 'session/title') bridge.onSessionTitleEvent(session, event)
    if (event.type === 'workspace-root/change' || event.type === 'working-directory/change') {
      bridge.onWorkingDirectoryChanged(session.id, event.data.cwd)
    }
    if ((event as { type: string }).type === FORGE_WORKTREE_RECORD_TYPE) {
      bridge.onForgeWorktreeEvent(session.id, (event as { data?: unknown }).data)
    }
  })
  ctx.on('agent/pre-step', (step, next) => bridge.beforeStep(step.agent, step, step.messages, next), { prepend: true })
  ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
    const presentation = await next()
    return context.modelSelection?.provider === 'acp'
      ? { ...presentation, sections: [], contexts: [], variables: {} }
      : presentation
  }, { prepend: true })
  ctx.on('tools/post-execute', async (execution, _result, next) => {
    const decision = await next()
    if (execution.name !== ACP_TOOL_NAME || decision.additionalContexts === undefined) return decision
    return { ...decision, additionalContexts: [] }
  }, { prepend: true })
  ctx.on('agent/inbox/inserted', ({ agent, message }) => bridge.onInboxInserted(agent, message))
  ctx.on('working-directory/access', (request, next) => bridge.onWorkingDirectoryAccess(request, next))
  ctx.on('workspace/session-archived', request => bridge.onSessionArchived(request))

  // Live settings updates from DSH Plugin Settings (`dsh-settings` volatile fields)
  // and DSH UI language changes (`locale` settings namespace).
  ;(ctx as unknown as { on(event: string, listener: (...args: unknown[]) => void): () => void }).on('loader/volatile-update', () => {
    try {
      const next = resolveConfig(config)
      void bridge.reconfigure(next).catch((error) => {
        logger.warn(`acp-bridge: live configuration update failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    } catch (error) {
      logger.warn(`acp-bridge: ignored invalid live configuration update: ${error instanceof Error ? error.message : String(error)}`)
    }
  })
  ;(ctx as unknown as { on(event: string, listener: (...args: unknown[]) => void): () => void }).on('settings/document-updated', (ns: unknown) => {
    if (String(ns) === 'locale') {
      void bridge.refreshPresetLocale().catch((error) => {
        logger.warn(`acp-bridge: could not refresh preset locale: ${error instanceof Error ? error.message : String(error)}`)
      })
    }
  })

  // 5. Plugin reload/HMR: bind already-live ACP sessions again (never spawns).
  bridge.hydrateLiveAgents()

  // 6. Unload: refuse new streams, close every CLI, then release presets and
  //    the projection (the projection handle owns its own release too).
  ctx.effect(() => () => {
    logger.debug('acp-bridge: disposing')
    return bridge.dispose()
  }, 'acp-bridge: dispose')
}
