import { describe, expect, it, vi } from 'vitest'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { ACP_TOOL_NAME, createAcpTool } from '../../src/tools'
import type { AcpToolBridge } from '../../src/tools'
import { admitsAcpTool, createAcpToolSource } from '../../src/index'
import { AcpSessionBinding } from '../../src/bindings'
import { AcpEventQueue } from '../../src/acp/event-queue'
import type { AcpEvent } from '../../src/acp/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { backend, createFakeAgent, memoryStore, silentLogger } from './fixtures'

interface FakeExec extends ToolRunContext {
  readonly controller: AbortController
}

function fakeExec(agent: unknown, options: { callId?: string; concludeTurn?: () => void } = {}): FakeExec {
  const controller = new AbortController()
  return {
    agent,
    callId: (options.callId ?? 'call_1') as never,
    signal: controller.signal,
    concludeTurn: options.concludeTurn ?? (() => {}),
    deferContext: () => {},
    controller,
  } as unknown as FakeExec
}

function makeTool() {
  const completeTool = vi.fn(async () => ({ text: 'mirrored result' }))
  const bridge: AcpToolBridge = { completeTool }
  return { tool: createAcpTool(bridge), completeTool }
}

describe('acp_tool definition', () => {
  it('is named acp_tool with host independent and a string-only mirror shape', () => {
    const { tool } = makeTool()
    expect(tool.name).toBe(ACP_TOOL_NAME)
    expect(tool.host).toBe('independent')
    expect(tool.timeoutMs).toBeUndefined()
    expect(tool.parameters).toMatchObject({
      type: 'object',
      properties: {
        title: { type: 'string' },
        kind: { type: 'string' },
        input: { type: 'string' },
      },
      required: ['title'],
    })
  })

  it('exposes acp_tool only for unscoped catalog queries and ACP-routed agents', () => {
    const { tool } = makeTool()
    const source = createAcpToolSource(tool)
    const acpAgent = createFakeAgent({ provider: 'acp', model: 'codex' }).agent
    const plainAgent = createFakeAgent({ provider: 'deepseek', model: 'deepseek-chat' }).agent
    const unknownScope = {} as never

    expect(admitsAcpTool(undefined)).toBe(true)
    expect(admitsAcpTool(acpAgent)).toBe(true)
    expect(admitsAcpTool(plainAgent)).toBe(false)
    expect(admitsAcpTool(unknownScope)).toBe(false)

    expect(source.getAll(undefined)).toEqual([tool])
    expect(source.get(ACP_TOOL_NAME, undefined)).toBe(tool)
    expect(source.get('other_tool', undefined)).toBeUndefined()

    expect(source.getAll(acpAgent)).toEqual([tool])
    expect(source.get(ACP_TOOL_NAME, acpAgent)).toBe(tool)

    expect(source.getAll(plainAgent)).toEqual([])
    expect(source.get(ACP_TOOL_NAME, plainAgent)).toBeUndefined()

    expect(source.getAll(unknownScope)).toEqual([])
    expect(source.get(ACP_TOOL_NAME, unknownScope)).toBeUndefined()
  })

  it('renders the mirrored text as the model-facing content', () => {
    const { tool } = makeTool()
    expect(tool.output.render({ title: 'T' }, { text: 'hello' })).toEqual([{ type: 'text', text: 'hello' }])
  })

  it('delegates execution to the bridge with the DSH call id', async () => {
    const { tool, completeTool } = makeTool()
    const fake = createFakeAgent()
    const exec = fakeExec(fake.agent, { callId: 'call_42' })
    await expect(tool.execute({ title: 'Run tests', kind: 'execute', input: '{"cmd":"npm test"}' }, exec))
      .resolves.toEqual({ text: 'mirrored result' })
    expect(completeTool).toHaveBeenCalledWith(expect.objectContaining({
      agent: fake.agent,
      callId: 'call_42',
      args: { title: 'Run tests', kind: 'execute', input: '{"cmd":"npm test"}' },
    }))
  })

  it('requires an agent-scoped execution', async () => {
    const { tool } = makeTool()
    await expect(tool.execute({ title: 'T' }, fakeExec(undefined))).rejects.toMatchObject({ code: 'ACP_NO_SESSION' })
  })

  it('presents a generic card with parsed rawInput', () => {
    const { tool } = makeTool()
    expect(tool.presentCall?.({ title: 'Read file', input: '{"path":"a.txt"}' })).toEqual({
      card: 'generic',
      title: 'Read file',
      kind: 'other',
      rawInput: { path: 'a.txt' },
    })
    expect(tool.presentResult?.({ title: 'Read file' }, { content: [], isError: false })).toEqual({
      card: 'generic',
      title: 'Read file',
    })
  })
})

describe('AcpSessionBinding tool settlement', () => {
  function makeBinding() {
    const fake = createFakeAgent()
    const binding = new AcpSessionBinding({
      sessionId: fake.sessionId as unknown as SessionId,
      agent: fake.agent,
      backend: backend(),
      cwd: '/tmp',
      spawner: { resolveExecutable: async () => '/bin/true', spawn: () => { throw new Error('not used') } },
      storage: memoryStore(),
      approval: undefined,
      logger: silentLogger,
      liveClientCount: () => 0,
      maxConcurrentSessions: 4,
      onClientStateChange: () => {},
    })
    return { binding, fake }
  }

  type Internals = {
    handleToolUpdate(event: Extract<AcpEvent, { type: 'tool-update' }>): void
    promptSettled: boolean
    promptEndedNormally: boolean
    markPromptSettled(): void
    streamQueue: AcpEventQueue | undefined
  }

  function internals(binding: AcpSessionBinding): Internals {
    return binding as unknown as Internals
  }

  it('returns an early cached result without waiting', async () => {
    const { binding, fake } = makeBinding()
    const concludeTurn = vi.fn()
    internals(binding).handleToolUpdate({ type: 'tool-update', callId: 'call_1', status: 'completed', text: 'early' })
    internals(binding).promptSettled = true
    internals(binding).promptEndedNormally = true
    const result = await binding.completeTool({
      agent: fake.agent,
      callId: 'call_1',
      args: { title: 'T' },
      exec: fakeExec(fake.agent, { concludeTurn }),
    })
    expect(result).toEqual({ text: 'early' })
    expect(concludeTurn).toHaveBeenCalledTimes(1)
  })

  it('rejects a cached failure', async () => {
    const { binding, fake } = makeBinding()
    internals(binding).handleToolUpdate({ type: 'tool-update', callId: 'call_1', status: 'failed', text: 'boom' })
    await expect(binding.completeTool({ agent: fake.agent, callId: 'call_1', args: { title: 'T' }, exec: fakeExec(fake.agent) }))
      .rejects.toMatchObject({ code: 'ACP_TOOL_FAILED' })
  })

  it('waits for a late result', async () => {
    const { binding, fake } = makeBinding()
    internals(binding).promptSettled = false
    const promise = binding.completeTool({ agent: fake.agent, callId: 'call_1', args: { title: 'T' }, exec: fakeExec(fake.agent) })
    await Promise.resolve()
    internals(binding).handleToolUpdate({ type: 'tool-update', callId: 'call_1', status: 'completed', text: 'late' })
    await expect(promise).resolves.toEqual({ text: 'late' })
  })

  it('rejects a late failure', async () => {
    const { binding, fake } = makeBinding()
    internals(binding).promptSettled = false
    const promise = binding.completeTool({ agent: fake.agent, callId: 'call_1', args: { title: 'T' }, exec: fakeExec(fake.agent) })
    await Promise.resolve()
    internals(binding).handleToolUpdate({ type: 'tool-update', callId: 'call_1', status: 'failed', text: 'nope' })
    await expect(promise).rejects.toMatchObject({ code: 'ACP_TOOL_FAILED' })
  })

  it('rejects on execution abort', async () => {
    const { binding, fake } = makeBinding()
    internals(binding).promptSettled = false
    const exec = fakeExec(fake.agent)
    const promise = binding.completeTool({ agent: fake.agent, callId: 'call_1', args: { title: 'T' }, exec })
    await Promise.resolve()
    exec.controller.abort()
    await expect(promise).rejects.toMatchObject({ code: 'ACP_TOOL_FAILED' })
  })

  it('rejects unresolved tools when the prompt settles, including tools dispatched after settlement', async () => {
    const { binding, fake } = makeBinding()
    internals(binding).promptSettled = false
    const waiting = binding.completeTool({ agent: fake.agent, callId: 'call_1', args: { title: 'T' }, exec: fakeExec(fake.agent) })
    internals(binding).markPromptSettled()
    await expect(waiting).rejects.toMatchObject({ code: 'ACP_TOOL_FAILED' })
    await expect(binding.completeTool({ agent: fake.agent, callId: 'call_1', args: { title: 'T' }, exec: fakeExec(fake.agent) }))
      .rejects.toMatchObject({ code: 'ACP_TOOL_FAILED' })
  })

  it('rejects a tool from another session', async () => {
    const { binding } = makeBinding()
    const other = createFakeAgent({ sessionId: 'other' })
    await expect(binding.completeTool({ agent: other.agent, callId: 'call_1', args: { title: 'T' }, exec: fakeExec(other.agent) }))
      .rejects.toMatchObject({ code: 'ACP_NO_BINDING' })
  })

  it('does not conclude while visible text is still buffered', async () => {
    const { binding, fake } = makeBinding()
    const queue = new AcpEventQueue()
    queue.push({ type: 'text', text: 'pending' })
    internals(binding).streamQueue = queue
    internals(binding).promptSettled = true
    internals(binding).promptEndedNormally = true
    const concludeTurn = vi.fn()
    internals(binding).handleToolUpdate({ type: 'tool-update', callId: 'call_1', status: 'completed', text: 'done' })
    await binding.completeTool({ agent: fake.agent, callId: 'call_1', args: { title: 'T' }, exec: fakeExec(fake.agent, { concludeTurn }) })
    expect(concludeTurn).not.toHaveBeenCalled()
  })

  it('does not conclude while the prompt is still open', async () => {
    const { binding, fake } = makeBinding()
    internals(binding).promptSettled = false
    const concludeTurn = vi.fn()
    internals(binding).handleToolUpdate({ type: 'tool-update', callId: 'call_1', status: 'completed', text: 'done' })
    await binding.completeTool({ agent: fake.agent, callId: 'call_1', args: { title: 'T' }, exec: fakeExec(fake.agent, { concludeTurn }) })
    expect(concludeTurn).not.toHaveBeenCalled()
  })

  it('does not conclude while another tool is still pending', async () => {
    const { binding, fake } = makeBinding()
    internals(binding).promptSettled = false
    const waiting = binding.completeTool({ agent: fake.agent, callId: 'call_b', args: { title: 'B' }, exec: fakeExec(fake.agent) })
    internals(binding).promptSettled = true
    internals(binding).promptEndedNormally = true
    internals(binding).handleToolUpdate({ type: 'tool-update', callId: 'call_1', status: 'completed', text: 'done' })
    const concludeTurn = vi.fn()
    await binding.completeTool({ agent: fake.agent, callId: 'call_1', args: { title: 'T' }, exec: fakeExec(fake.agent, { concludeTurn }) })
    expect(concludeTurn).not.toHaveBeenCalled()
    internals(binding).handleToolUpdate({ type: 'tool-update', callId: 'call_b', status: 'completed', text: 'b' })
    await expect(waiting).resolves.toEqual({ text: 'b' })
  })
})
