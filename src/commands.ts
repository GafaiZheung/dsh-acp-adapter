import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, FileBlock, ImageBlock } from '@deepseek-ai/dsh-llm'
import type { AcpBridgeService } from './bridge'
import { acpPromptBlocks } from './attachments'
import { ANTIGRAVITY_ORCHESTRATOR_EFFORT_UNAVAILABLE, isAntigravityOrchestratorModel } from './backends/builtins/antigravity'
import type { QuestionsFace } from './questions'
import { formatQuotaMeterLine, formatSessionCost } from './shared/quota-model'
import { inspectLinkedWorktree } from './worktree'

interface Invocation {
  agent: Agent
  rawInput: string
  attachments: readonly (FileBlock | ImageBlock)[]
  signal: AbortSignal
}

interface CommandsFace {
  register(definition: {
    name: string
    description: string
    input?: { hint: string; attachments?: true }
    recordInput?: boolean
    handler: (invocation: Invocation) => Promise<{ kind: 'success' | 'error'; text: string }>
  }): () => void
}

export function registerAcpCommands(ctx: Context, bridge: AcpBridgeService): void {
  const commands = ctx.get('commands', false) as CommandsFace | undefined
  if (commands === undefined) return
  const activeSettings = new Set<string>()
  const activeControls = new Set<string>()
  const register = (name: string, description: string, run: (input: Invocation) => Promise<string>, input?: { hint: string; attachments?: true }) => {
    ctx.effect(() => commands.register({
      name, description, input, recordInput: false,
      async handler(invocation) {
        try { return { kind: 'success', text: await run(invocation) } }
        catch (error) { return { kind: 'error', text: error instanceof Error ? error.message : String(error) } }
      },
    }), `ACP command ${name}`)
  }
  const setting = (category: 'model' | 'mode' | 'thought_level') => async ({ agent, rawInput, signal }: Invocation): Promise<string> => {
    const key = String(agent.session.id)
    if (activeSettings.has(key)) throw new Error('ACP settings are already open')
    activeSettings.add(key)
    try {
      const binding = await bridge.bindingForCommand(agent)
      if (agent.status === 'running' || binding.promptOpen) throw new Error('Stop or wait for the current ACP turn before changing settings')
      return await agent.runMaintenance(async maintenanceSignal => {
        const lifetime = AbortSignal.any([signal, maintenanceSignal])
        const client = await binding.ensureClient(lifetime)
        const option = client.options.find(option => option.category === category)
        if (option === undefined || option.mutable === false) {
          throw new Error(
            binding.dialect?.describeUnavailableOption?.(category, client.options)
              ?? `This backend does not advertise an ACP ${category} selector`,
          )
        }
        const requested = rawInput.trim()
        let value = requested
        if (requested === '') {
          const service = ctx.get('userQuestions', false) as QuestionsFace | undefined
          const choices = option.options.map(choice => ({
            label: `${choice.name} [${choice.value}]${choice.value === option.currentValue ? ' ✓' : ''}`,
            value: choice.value,
            ...(choice.description == null ? {} : { description: choice.description }),
          }))
          if (service === undefined || choices.length === 0) {
            return `${option.name} · ${option.currentValue}\n${choices.map(choice => choice.label).join('\n')}`
          }
          const answer = await service.ask({
            agent, signal: lifetime,
            questions: [{ id: option.id, header: binding.backend.label, question: option.name, options: choices }],
          })
          const selected = answer.answers.find(item => item.id === option.id)?.selected[0]
          if (selected === undefined) return `${option.name} · ${option.currentValue}`
          value = choices.find(choice => choice.label === selected)?.value ?? ''
        }
        lifetime.throwIfAborted()
        const updated = typeof (binding as { selectOption?: unknown }).selectOption === 'function'
          ? await binding.selectOption(category, value, lifetime)
          : await client.selectOption(option, value, lifetime)
        const label = updated.options.find(choice => choice.value === updated.currentValue)?.name
        return `${updated.name} · ${label ?? updated.currentValue}`
      })
    } finally {
      activeSettings.delete(key)
    }
  }
  register('acp-status', 'Show ACP backend installation and sign-in status', async ({ rawInput, signal }) => {
    const argument = rawInput.trim()
    if (argument === '' || argument === 'list') return bridge.formatStatus()
    if (argument === 'refresh') {
      await bridge.refreshReadiness()
      return bridge.formatStatus()
    }
    if (argument === 'check' || argument === 'check all') {
      await bridge.checkBackends(undefined, signal)
      return bridge.formatStatus()
    }
    if (argument.startsWith('check ')) {
      await bridge.checkBackends(argument.slice('check '.length).trim(), signal)
      return bridge.formatStatus()
    }
    if (argument === 'help') {
      return [
        '`/acp-status` — cached executable status for every backend',
        '`/acp-status refresh` — re-resolve executables',
        '`/acp-status check` — initialize every backend (may spawn CLIs) and read auth status when advertised',
        '`/acp-status check <backend>` — check one backend',
      ].join('\n')
    }
    // A bare backend id is a convenient one-backend detail check.
    await bridge.checkBackends(argument, signal)
    return bridge.formatStatus()
  }, { hint: 'Optional: refresh, check, check <backend>, or help' })
  register('acp-usage', 'Show ACP plan quota, rolling rate-limit windows, and session cost', async ({ agent, rawInput, signal }) => {
    return bridge.formatUsage({ agent, rawInput, signal })
  }, { hint: 'Optional: refresh, all, <backend>, or help' })
  register('acp-model', 'Choose the model for this ACP session', setting('model'), { hint: 'Optional model ID' })
  register('acp-permissions', 'Choose the ACP backend permission mode', setting('mode'), { hint: 'Optional mode ID' })
  register('acp-effort', 'Choose the reasoning effort level for this ACP session', setting('thought_level'), { hint: 'Optional effort level ID' })
  register('acp-option', 'Inspect or change any ACP session config option by id', async ({ agent, rawInput, signal }) => {
    const key = String(agent.session.id)
    if (activeSettings.has(key)) throw new Error('ACP settings are already open')
    activeSettings.add(key)
    try {
      const binding = await bridge.bindingForCommand(agent)
      if (agent.status === 'running' || binding.promptOpen) throw new Error('Stop or wait for the current ACP turn before changing settings')
      return await agent.runMaintenance(async maintenanceSignal => {
        const lifetime = AbortSignal.any([signal, maintenanceSignal])
        const client = await binding.ensureClient(lifetime)
        const allOptions = client.options
        if (allOptions.length === 0) {
          return `${binding.backend.label} did not advertise any ACP configOptions for this session.`
        }
        const trimmed = rawInput.trim()
        if (trimmed === '' || trimmed === 'list') {
          return allOptions.map(opt => {
            const active = opt.options.find(c => c.value === opt.currentValue)
            const state = opt.mutable === false ? ' (read-only)' : ''
            return `• ${opt.id} (${opt.name}${state}): ${active?.name ?? opt.currentValue} [${opt.currentValue}]`
          }).join('\n')
        }
        const spaceIdx = trimmed.search(/\s/u)
        const configId = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)
        const requestedValue = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim()
        const option = allOptions.find(opt => opt.id === configId)
        if (option === undefined || option.mutable === false) {
          throw new Error(`ACP option "${configId}" is unavailable or read-only. Run /acp-option list to inspect available ids.`)
        }
        let value = requestedValue
        if (value === '') {
          const service = ctx.get('userQuestions', false) as QuestionsFace | undefined
          const choices = option.options.map(choice => ({
            label: `${choice.name} [${choice.value}]${choice.value === option.currentValue ? ' ✓' : ''}`,
            value: choice.value,
            ...(choice.description == null ? {} : { description: choice.description }),
          }))
          if (service === undefined || choices.length === 0) {
            return `${option.name} (${option.id}) · ${option.currentValue}\n${choices.map(choice => choice.label).join('\n')}`
          }
          const answer = await service.ask({
            agent, signal: lifetime,
            questions: [{ id: option.id, header: binding.backend.label, question: `${option.name} (${option.id})`, options: choices }],
          })
          const selected = answer.answers.find(item => item.id === option.id)?.selected[0]
          if (selected === undefined) return `${option.name} · ${option.currentValue}`
          value = choices.find(choice => choice.label === selected)?.value ?? ''
        }
        lifetime.throwIfAborted()
        const updated = await binding.selectConfigOption(configId, value, lifetime)
        const label = updated.options.find(choice => choice.value === updated.currentValue)?.name
        return `${updated.name} · ${label ?? updated.currentValue}`
      })
    } finally {
      activeSettings.delete(key)
    }
  }, { hint: 'Optional: list, <configId>, or <configId> <value>' })
  register('acp-orchestrator', 'Configure ACP Orchestrator planner/executor controls or select an Orchestrator preset', async ({ agent, rawInput, signal }) => {
    const key = String(agent.session.id)
    if (activeSettings.has(key)) throw new Error('ACP settings are already open')
    activeSettings.add(key)
    try {
      const binding = await bridge.bindingForCommand(agent)
      if (agent.status === 'running' || binding.promptOpen) throw new Error('Stop or wait for the current ACP turn before changing settings')
      return await agent.runMaintenance(async maintenanceSignal => {
        const lifetime = AbortSignal.any([signal, maintenanceSignal])
        const client = await binding.ensureClient(lifetime)
        const ORCHESTRATOR_OPTION_RE = /(?:orchestrator|planner|executor|execution)/i
        const dedicated = client.options.filter(opt =>
          opt.category !== 'model'
          && opt.category !== 'mode'
          && opt.category !== 'thought_level'
          && opt.mutable !== false
          && opt.options.length > 0
          && (ORCHESTRATOR_OPTION_RE.test(opt.id) || ORCHESTRATOR_OPTION_RE.test(opt.category ?? '') || ORCHESTRATOR_OPTION_RE.test(opt.name)),
        )
        const requested = rawInput.trim()
        if (dedicated.length > 0) {
          const service = ctx.get('userQuestions', false) as QuestionsFace | undefined
          if (service === undefined || requested === 'list') {
            return dedicated.map(opt => {
              const active = opt.options.find(c => c.value === opt.currentValue)
              return `• ${opt.name} (${opt.id}): ${active?.name ?? opt.currentValue} [${opt.currentValue}]`
            }).join('\n')
          }
          const choiceMap = new Map<string, readonly { label: string; value: string; description?: string }[]>()
          const questions = dedicated.map(opt => {
            const choices = opt.options.map(choice => ({
              label: `${choice.name} [${choice.value}]${choice.value === opt.currentValue ? ' ✓' : ''}`,
              value: choice.value,
              ...(choice.description == null ? {} : { description: choice.description }),
            }))
            choiceMap.set(opt.id, choices)
            return {
              id: opt.id,
              header: binding.backend.label,
              question: opt.name,
              options: choices,
            }
          })
          const answer = await service.ask({ agent, signal: lifetime, questions })
          const results: string[] = []
          for (const opt of dedicated) {
            const selected = answer.answers.find(item => item.id === opt.id)?.selected[0]
            if (selected === undefined) continue
            const targetValue = choiceMap.get(opt.id)?.find(c => c.label === selected)?.value
            if (targetValue === undefined) continue
            const liveOpt = client.options.find(c => c.id === opt.id)
            if (liveOpt === undefined || !liveOpt.options.some(c => c.value === targetValue)) continue
            const updated = liveOpt.currentValue === targetValue
              ? liveOpt
              : await binding.selectConfigOption(opt.id, targetValue, lifetime)
            const label = updated.options.find(c => c.value === updated.currentValue)?.name
            results.push(`${updated.name} · ${label ?? updated.currentValue}`)
          }
          return results.length > 0 ? results.join('\n') : 'Orchestrator settings unchanged.'
        }

        const modelOption = client.options.find(opt => opt.category === 'model')
        const orchestratorChoices = modelOption?.options.filter(choice => isAntigravityOrchestratorModel(choice.value, choice.name)) ?? []
        if (modelOption === undefined || orchestratorChoices.length === 0) {
          return `${binding.backend.label} does not advertise Orchestrator models or planner/executor configOptions for this session.`
        }
        if (requested === 'list') {
          const choices = orchestratorChoices.map(choice =>
            `${choice.name} [${choice.value}]${choice.value === modelOption.currentValue ? ' ✓' : ''}`,
          )
          return `${choices.join('\n')}\n\n${ANTIGRAVITY_ORCHESTRATOR_EFFORT_UNAVAILABLE}`
        }
        let target = requested
        if (target === '') {
          const service = ctx.get('userQuestions', false) as QuestionsFace | undefined
          const choices = orchestratorChoices.map(choice => ({
            label: `${choice.name} [${choice.value}]${choice.value === modelOption.currentValue ? ' ✓' : ''}`,
            value: choice.value,
            ...(choice.description == null ? {} : { description: choice.description }),
          }))
          if (service === undefined) {
            return `${choices.map(c => c.label).join('\n')}\n\n${ANTIGRAVITY_ORCHESTRATOR_EFFORT_UNAVAILABLE}`
          }
          const answer = await service.ask({
            agent, signal: lifetime,
            questions: [{
              id: modelOption.id,
              header: `${binding.backend.label} Orchestrator`,
              question: 'Choose an Orchestrator preset model (planner/executor sub-models are server-managed in current agy acp)',
              options: choices,
            }],
          })
          const selected = answer.answers.find(item => item.id === modelOption.id)?.selected[0]
          if (selected === undefined) return `${modelOption.name} · ${modelOption.currentValue}`
          target = choices.find(choice => choice.label === selected)?.value ?? ''
        }
        if (target === '') return `${modelOption.name} · ${modelOption.currentValue}`
        lifetime.throwIfAborted()
        const updated = await binding.selectOption('model', target, lifetime)
        const label = updated.options.find(choice => choice.value === updated.currentValue)?.name
        return `${updated.name} · ${label ?? updated.currentValue}\n${ANTIGRAVITY_ORCHESTRATOR_EFFORT_UNAVAILABLE}`
      })
    } finally {
      activeSettings.delete(key)
    }
  }, { hint: 'Optional: list or Orchestrator model ID' })
  const control = (run: (input: Invocation) => Promise<string>) => async (input: Invocation): Promise<string> => {
    const id = String(input.agent.session.id)
    if (activeControls.has(id)) throw new Error('An ACP session action is still in progress')
    activeControls.add(id)
    try { return await run(input) }
    finally { activeControls.delete(id) }
  }
  register('acp-restart', 'Restart the ACP CLI process (--fresh resets the ACP context)', control(async ({ agent, rawInput }) => {
    const fresh = rawInput.trim().split(/\s+/u).includes('--fresh')
    const binding = await bridge.bindingForCommand(agent)
    if (binding.promptOpen) {
      agent.cancel({ kind: 'user' }, { keepInbox: true })
    }
    await binding.restart(fresh)
    return fresh
      ? `${binding.backend.label} restarted with a fresh ACP context (selected model and mode preserved)`
      : `${binding.backend.label} CLI process restarted`
  }), { hint: 'Optional: --fresh' })
  register('acp-doctor', 'Inspect ACP installation, active session state, and recent diagnostics', async ({ agent, rawInput, signal }) => {
    const arg = rawInput.trim()
    if (arg === 'refresh') await bridge.refreshReadiness()
    else if (arg === 'check') await bridge.checkBackends(undefined, signal)
    const lines = [bridge.formatStatus()]
    const current = agent.model.current()
    const binding = current?.provider === 'acp' ? bridge.bindingFor(agent.session.id) : undefined
    if (binding !== undefined) {
      const snap = binding.sessionSnapshot()
      lines.push('')
      lines.push(`Active session: backend=${snap.backend} connection=${snap.fsm.connectionPhase} turn=${snap.fsm.turnPhase} activeTools=${String(snap.fsm.activeTools)} paused=${String(snap.paused)}`)
      lines.push(`  cwd: ${snap.cwd}`)
      const worktree = inspectLinkedWorktree(snap.cwd)
      if (worktree !== undefined) {
        lines.push(`  worktree: ${worktree.worktreeRoot}${worktree.repositoryRoot === undefined ? '' : ` (repo: ${worktree.repositoryRoot})`}`)
        lines.push(`  gitCommonDir: ${worktree.commonDir}`)
      } else {
        const missingWt = bridge.missingWorktreeFor?.(agent, snap.cwd)
        if (missingWt !== undefined) {
          lines.push(`  worktree: ${missingWt.path} (missing on disk; restore or continue in project via DSH Forge)`)
        }
      }
      const hostCwd = bridge.currentWorkingDirectory?.(agent)
      if (hostCwd !== undefined && hostCwd !== snap.cwd) {
        lines.push(`  dshWorkingDirectory: ${hostCwd} (will sync before next turn)`)
      }
      if (snap.acpSessionId !== undefined) lines.push(`  acpSessionId: ${snap.acpSessionId}`)
      if (snap.protocolVersion !== undefined) lines.push(`  protocol: ACP v${String(snap.protocolVersion)}`)
      if (snap.activeBackgroundJobs !== undefined && snap.activeBackgroundJobs > 0) {
        lines.push(`  activeBackgroundJobs: ${String(snap.activeBackgroundJobs)}`)
      }
      if (snap.processId !== undefined) lines.push(`  pid: ${String(snap.processId)}`)
      if (Object.keys(snap.selectedOptions).length > 0) {
        lines.push(`  selectedOptions: ${JSON.stringify(snap.selectedOptions)}`)
      }
      const costText = formatSessionCost(snap.sessionCost)
      if (costText !== undefined) {
        lines.push(`  sessionCost: ${costText}`)
      }
      if (snap.quota !== undefined && snap.quota.pools.length > 0) {
        const multiPool = snap.quota.pools.length > 1
        const summary = snap.quota.pools
          .flatMap(pool => pool.meters.map(meter => formatQuotaMeterLine(pool, meter, { multiPool })))
          .join(' · ')
        lines.push(`  quota: ${summary}`)
      }
      if (snap.fsm.notice !== undefined) {
        lines.push(`  notice: [${snap.fsm.notice.reason}] ${snap.fsm.notice.message}`)
      }
    }
    const recent = bridge.diagnosticsLog.recent(String(agent.session.id), 5)
    if (recent.length > 0) {
      lines.push('')
      lines.push('Recent diagnostics:')
      for (const entry of recent) {
        lines.push(`  • ${entry.kind}${entry.code ? ` (${entry.code})` : ''}: ${entry.message}`)
      }
    }
    return lines.join('\n')
  }, { hint: 'Optional: refresh or check' })
  register('acp-cmd', 'List or invoke an ACP backend-advertised slash command', control(async ({ agent, rawInput, attachments, signal }) => {
    const binding = await bridge.bindingForCommand(agent)
    const trimmed = rawInput.trim()
    if (trimmed === '' || trimmed === 'list') {
      const resolved = bridge.resolvedBackendCommands?.(agent.session.id) ?? []
      if (resolved.length > 0) {
        return resolved.map(cmd => {
          const aliasNote = cmd.aliased ? ` (→ /${cmd.wireName})` : ''
          return `/${cmd.dshName}${aliasNote} — ${cmd.description}`
        }).join('\n')
      }
      const commands = binding.availableCommands
      if (commands.length === 0) {
        return `${binding.backend.label} has not advertised any ACP slash commands yet.`
      }
      return commands
        .map(cmd => `/${cmd.name}${cmd.description ? ` — ${cmd.description}` : ''}${cmd.inputHint ? ` (${cmd.inputHint})` : ''}`)
        .join('\n')
    }
    if (binding.paused) throw new Error('ACP session is paused. Run /acp-resume before sending commands.')
    if (attachments.some(block => block.type === 'image') && bridge.supportsImages?.(binding.backend.id) === false) {
      throw new Error(`${binding.backend.label} does not support image attachments.`)
    }
    signal.throwIfAborted()
    const outgoing = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
    const content: ContentBlock[] = [{ type: 'text', text: outgoing }, ...attachments]
    const queued = agent.status === 'running' || binding.promptOpen
    agent.followup(createUserMessage({ content, source: { kind: 'user' } }))
    return queued
      ? `Queued ACP command ${outgoing} for the next turn`
      : `Sent ACP command ${outgoing}`
  }), { hint: 'Command name and arguments, or "list"', attachments: true })
  register('acp-pause', 'Pause the ACP session and preserve queued messages', control(async ({ agent }) => {
    const binding = await bridge.bindingForCommand(agent)
    await binding.setPaused(true)
    if (binding.promptOpen) {
      agent.cancel({ kind: 'user' }, { keepInbox: true })
      await binding.cancel()
    } else {
      await binding.shutdownClient()
    }
    return 'ACP session paused'
  }))
  register('acp-resume', 'Resume a paused ACP session', control(async ({ agent, signal }) => {
    const binding = await bridge.bindingForCommand(agent)
    if (!binding.paused) return 'ACP session is ready'
    await agent.whenIdle()
    signal.throwIfAborted()
    await agent.runMaintenance(async () => {
      await binding.setPaused(false)
      if (agent.inbox.nextTurn.length + agent.inbox.nextStep.length === 0) return
      // A temporary wake item holds the maintenance wake without changing the pending queue.
      const wake = createUserMessage({ content: [], source: { kind: 'user' as const } })
      agent.followup(wake)
      agent.inbox.remove(wake.id)
    })
    return 'ACP session resumed'
  }))
  register('acp-interrupt', 'Stop this turn and send a new ACP message next', control(async ({ agent, rawInput, attachments, signal }) => {
    const text = rawInput.trim()
    if (text === '' && attachments.length === 0) throw new Error('Enter a message or attach a file')
    const binding = await bridge.bindingForCommand(agent)
    const content: ContentBlock[] = [...(text === '' ? [] : [{ type: 'text' as const, text }]), ...attachments]
    if (attachments.length > 0) {
      const store = bridge.attachmentStore()
      if (store === undefined) throw new Error('The DSH attachment service is unavailable')
      const client = await binding.ensureClient(signal)
      await acpPromptBlocks(content, store, client.handshake?.promptCapabilities, signal)
    }
    await bridge.interrupt(agent, binding, createUserMessage({ content, source: { kind: 'user' } }), signal)
    return 'ACP message accepted for the next turn'
  }), { hint: 'Message to send after stopping', attachments: true })
}
