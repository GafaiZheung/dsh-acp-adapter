import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, FileBlock, ImageBlock } from '@deepseek-ai/dsh-llm'
import type { AcpBridgeService } from './bridge'
import { acpPromptBlocks } from './attachments'
import type { QuestionsFace } from './questions'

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
  const setting = (category: 'model' | 'mode') => async ({ agent, rawInput, signal }: Invocation): Promise<string> => {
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
        if (option === undefined) throw new Error(`This backend does not advertise an ACP ${category} selector`)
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
        const updated = await client.selectOption(option, value, lifetime)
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
  register('acp-model', 'Choose the model for this ACP session', setting('model'), { hint: 'Optional model ID' })
  register('acp-permissions', 'Choose the ACP backend permission mode', setting('mode'), { hint: 'Optional mode ID' })
  const control = (run: (input: Invocation) => Promise<string>) => async (input: Invocation): Promise<string> => {
    const id = String(input.agent.session.id)
    if (activeControls.has(id)) throw new Error('An ACP session action is still in progress')
    activeControls.add(id)
    try { return await run(input) }
    finally { activeControls.delete(id) }
  }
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
