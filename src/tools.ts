/**
 * `acp_tool` — the reflection tool that mirrors an external ACP tool call.
 *
 * The ACP CLI executes its own tools; the DSH side must not run anything twice.
 * The adapter therefore emits a normal `tool-call` block named `acp_tool`, the
 * standard agent loop dispatches it, and this tool simply waits for the matching
 * ACP `tool_call_update` to settle, returning its text as the tool result. That
 * keeps timeline rendering, replay, and the session log on native DSH machinery.
 *
 * Registered globally with `when: modelSelection.provider === 'acp'`, so ordinary
 * sessions never see or dispatch it.
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { BridgeError } from './errors'
import type { AcpToolDetails } from './acp/types'

export const ACP_TOOL_NAME = 'acp_tool'

/** Arguments the adapter serializes into the mirrored tool call. */
export interface AcpToolArguments {
  readonly title: string
  readonly kind?: string
  /** Bounded, serialized ACP `rawInput` (never an arbitrary JSON object). */
  readonly input?: string
}

export interface AcpToolResult {
  readonly text: string
  readonly details?: AcpToolDetails
}

/** What the bridge does when the mirrored call settles. */
export interface AcpToolBridge {
  /**
   * Wait for one ACP tool call to settle.
   * @param input agent, DSH call id, parsed arguments, and execution context.
   * @returns the text to expose as the model-facing tool result.
   */
  completeTool(input: {
    readonly agent: Agent
    readonly callId: string
    readonly args: AcpToolArguments
    readonly exec: ToolRunContext
  }): Promise<AcpToolResult>
}


/** Best-effort JSON parse for display; the wire value is already a bounded string. */
export function displayInput(input: string | undefined): unknown {
  if (input === undefined) return undefined
  try {
    return JSON.parse(input) as unknown
  } catch {
    return input
  }
}

/** Build the reflection tool bound to one bridge instance. */
export function createAcpTool(bridge: AcpToolBridge): ToolDefinition {
  return defineTool({
    name: ACP_TOOL_NAME,
    description:
      'Mirrors a tool executed by an external ACP agent. The ACP CLI already runs the tool; '
      + 'this entry only reports its result. Never call it directly.',
    parameters: {
      title: { type: 'string', required: true, description: 'Human-readable ACP tool title' },
      kind: { type: 'string', description: 'ACP tool kind (read/edit/execute/...), display only' },
      input: { type: 'string', description: 'Serialized ACP rawInput, bounded and lossless JSON' },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          text: { type: 'string', required: true, description: 'Tool output text for the model' },
          details: {
            type: 'object',
            properties: {
              title: { type: 'string', required: true },
              kind: { type: 'string' },
              rawInput: { type: 'string' },
            },
            additionalProperties: false,
          },
        },
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
      presentationMeta: (_args, value) => value.details === undefined ? null : { acp: value.details },
    },
    timeoutMs: 10 * 60_000,
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) {
        throw new BridgeError('ACP_NO_SESSION', 'acp_tool requires an agent-scoped execution')
      }
      return bridge.completeTool({
        agent,
        callId: String(exec.callId),
        args: { title: args.title, ...args.kind === undefined ? {} : { kind: args.kind }, ...args.input === undefined ? {} : { input: args.input } },
        exec,
      })
    },
    presentCall(args) {
      return {
        card: 'generic',
        title: args.title,
        kind: 'other',
        ...args.input === undefined ? {} : { rawInput: displayInput(args.input) },
      }
    },
    presentResult(args) {
      return { card: 'generic', title: args.title }
    },
  })
}
