import { describe, expect, it } from 'vitest'
import { AcpBackgroundTracker, decodeTerminalBase64, terminalKey, toolCallKey, subagentKey } from '../../src/acp/background-tracker'
import type { AcpBackgroundEvent } from '../../src/acp/types'

function b64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64')
}

describe('AcpBackgroundTracker', () => {
  it('promotes terminals named in state_update.background, streams decoded base64 chunks, and settles on exitStatus', () => {
    const events: AcpBackgroundEvent[] = []
    const tracker = new AcpBackgroundTracker({ label: 'Codex', emit: e => events.push(e) })

    // Terminal starts during a foreground turn with initial output before background promotion.
    tracker.handleTerminalUpdate({
      sessionUpdate: 'terminal_update',
      terminalId: 'term_1',
      command: 'npm run dev',
      cwd: '/repo',
      capabilities: { cancel: {} },
    }, false)
    tracker.handleTerminalOutputChunk({
      sessionUpdate: 'terminal_output_chunk',
      terminalId: 'term_1',
      data: b64('booting...\n'),
    })
    // Not promoted yet while foreground is still running and background list has not named it.
    expect(events).toHaveLength(0)
    expect(tracker.canCancelTerminal('term_1')).toBe(true)

    // Promoted via state_update.background: buffered initial output is flushed.
    tracker.handleStateUpdate({
      sessionUpdate: 'state_update',
      state: 'idle',
      stopReason: 'end_turn',
      background: [{ type: 'terminal', terminalId: 'term_1' }],
    })
    expect(tracker.hasActiveBackground()).toBe(true)
    expect(events).toEqual([{
      type: 'started',
      key: terminalKey('term_1'),
      kind: 'terminal',
      id: 'term_1',
      label: 'npm run dev',
      cwd: '/repo',
      cancellable: true,
      initialOutput: 'booting...\n',
    }])

    // Live chunk arrives while idle.
    tracker.handleTerminalOutputChunk({
      sessionUpdate: 'terminal_output_chunk',
      terminalId: 'term_1',
      data: b64('ready on :3000\n'),
    })
    expect(events.at(-1)).toEqual({
      type: 'output',
      key: terminalKey('term_1'),
      text: 'ready on :3000\n',
      channel: 'stdout',
    })

    // Terminal exits cleanly with exitCode 0.
    tracker.handleTerminalUpdate({
      sessionUpdate: 'terminal_update',
      terminalId: 'term_1',
      exitStatus: { exitCode: 0 },
      capabilities: { cancel: null },
    }, true)
    expect(tracker.hasActiveBackground()).toBe(false)
    expect(tracker.canCancelTerminal('term_1')).toBe(false)
    expect(events.at(-1)).toEqual({
      type: 'settled',
      key: terminalKey('term_1'),
      status: 'completed',
      detail: 'exit code: 0',
    })
  })

  it('does not promote short-lived foreground terminals that exit before idle', () => {
    const events: AcpBackgroundEvent[] = []
    const tracker = new AcpBackgroundTracker({ emit: e => events.push(e) })

    tracker.handleTerminalUpdate({
      sessionUpdate: 'terminal_update',
      terminalId: 'fg_1',
      command: 'echo hi',
    }, false)
    tracker.handleTerminalUpdate({
      sessionUpdate: 'terminal_update',
      terminalId: 'fg_1',
      exitStatus: { exitCode: 0 },
    }, false)
    tracker.handleStateUpdate({
      sessionUpdate: 'state_update',
      state: 'idle',
      stopReason: 'end_turn',
    })
    expect(events).toHaveLength(0)
    expect(tracker.hasActiveBackground()).toBe(false)
  })

  it('promotes non-exited terminals surviving past state_update: idle even without background array', () => {
    const events: AcpBackgroundEvent[] = []
    const tracker = new AcpBackgroundTracker({ emit: e => events.push(e) })

    tracker.handleTerminalUpdate({
      sessionUpdate: 'terminal_update',
      terminalId: 'bg_implicit',
      command: 'vite',
      output: { data: b64('started\n') },
    }, false)
    tracker.handleStateUpdate({
      sessionUpdate: 'state_update',
      state: 'idle',
      stopReason: 'end_turn',
    })
    expect(events).toEqual([{
      type: 'started',
      key: terminalKey('bg_implicit'),
      kind: 'terminal',
      id: 'bg_implicit',
      label: 'vite',
      cancellable: false,
      initialOutput: 'started\n',
    }])

    // Replacement snapshot with appended suffix emits only the delta (no duplication).
    tracker.handleTerminalUpdate({
      sessionUpdate: 'terminal_update',
      terminalId: 'bg_implicit',
      output: { data: b64('started\nlistening\n') },
    }, true)
    expect(events.at(-1)).toEqual({
      type: 'output',
      key: terminalKey('bg_implicit'),
      text: 'listening\n',
      channel: 'stdout',
    })

    // Signal exit settles as killed.
    tracker.handleTerminalUpdate({
      sessionUpdate: 'terminal_update',
      terminalId: 'bg_implicit',
      exitStatus: { signal: 'SIGTERM' },
    }, true)
    expect(events.at(-1)).toEqual({
      type: 'settled',
      key: terminalKey('bg_implicit'),
      status: 'killed',
      detail: 'signal: SIGTERM',
    })
  })

  it('tracks background tool calls, tool_call_content_chunk, subagents, and settleAll', () => {
    const events: AcpBackgroundEvent[] = []
    const tracker = new AcpBackgroundTracker({ emit: e => events.push(e) })

    tracker.handleToolCallUpdate({
      toolCallId: 'tc_bg',
      title: 'Long indexing job',
      status: 'in_progress',
      capabilities: { cancel: {} },
    }, false)
    tracker.handleStateUpdate({
      sessionUpdate: 'state_update',
      state: 'idle',
      background: [
        { type: 'tool_call', toolCallId: 'tc_bg' },
        { type: 'subagent', sessionId: 'sub_1234567890' },
      ],
    })
    expect(tracker.canCancelToolCall('tc_bg')).toBe(true)
    expect(events.some(e => e.type === 'started' && e.key === toolCallKey('tc_bg') && e.cancellable)).toBe(true)
    expect(events.some(e => e.type === 'started' && e.key === subagentKey('sub_1234567890'))).toBe(true)

    tracker.handleToolCallContentChunk({
      sessionUpdate: 'tool_call_content_chunk',
      toolCallId: 'tc_bg',
      content: { type: 'content', content: { type: 'text', text: '50% indexed' } },
    })
    expect(events.at(-1)).toEqual({
      type: 'output',
      key: toolCallKey('tc_bg'),
      text: '50% indexed',
      channel: 'log',
    })

    tracker.handleSubagentUpdate({ sessionId: 'sub_1234567890', state: { state: 'running' } })
    expect(events.at(-1)).toEqual({
      type: 'updated',
      key: subagentKey('sub_1234567890'),
      progress: 'running',
    })

    // Removing subagent from background settles it; remaining tool call settles via settleAll.
    tracker.handleStateUpdate({
      sessionUpdate: 'state_update',
      state: 'idle',
      background: [{ type: 'tool_call', toolCallId: 'tc_bg' }],
    })
    expect(events.at(-1)).toEqual({
      type: 'settled',
      key: subagentKey('sub_1234567890'),
      status: 'completed',
    })

    tracker.settleAll('killed', 'connection closed')
    expect(tracker.hasActiveBackground()).toBe(false)
    expect(events.at(-1)).toEqual({
      type: 'settled',
      key: toolCallKey('tc_bg'),
      status: 'killed',
      detail: 'connection closed',
    })
    expect(decodeTerminalBase64(b64('hello 你好'))).toBe('hello 你好')
  })
})
