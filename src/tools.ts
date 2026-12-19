/**
 * `acp_tool` — the reflection tool that mirrors an external ACP tool call.
 *
 * The ACP CLI executes its own tools; the DSH side must not run anything twice.
 * The adapter therefore emits a normal `tool-call` block named `acp_tool`, the
 * standard agent loop dispatches it, and this tool simply waits for the matching
 * ACP `tool_call_update` to settle, returning its text as the tool result. That
 * keeps timeline rendering, replay, and the session log on native DSH machinery.
 *
 * Included in `ctx.tools` via an Agent-scoped tool source that exposes it only
 * when `agent.model.current()?.provider === 'acp'`, so ordinary sessions never
 * see or dispatch it.
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolResult, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { BridgeError } from './errors'
import {
  extractKindMetadata,
  extractToolLocations,
  inferToolKind,
  mapAcpKindToDshKind,
  safeParseJsonRecord,
} from './shared/tool-presentation'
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

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function readAcpDetails(meta: unknown): AcpToolDetails | undefined {
  const acp = asRecord(asRecord(meta)?.['acp'])
  if (acp === undefined || typeof acp['title'] !== 'string') return undefined
  return acp as unknown as AcpToolDetails
}

function extractResultText(result: ToolResult): string {
  return (result.content ?? [])
    .flatMap(block => block.type === 'text' && typeof block.text === 'string' ? [block.text] : [])
    .join('\n')
}

/** Build the reflection tool bound to one bridge instance. */
export function createAcpTool(bridge: AcpToolBridge): ToolDefinition {
  return defineTool({
    name: ACP_TOOL_NAME,
    host: 'independent',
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
              locations: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    path: { type: 'string', required: true },
                    line: { type: 'number' },
                  },
                  additionalProperties: false,
                },
              },
              diffs: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    path: { type: 'string', required: true },
                    oldText: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
                    newText: { type: 'string', required: true },
                  },
                  additionalProperties: false,
                },
              },
              terminal: {
                type: 'object',
                properties: {
                  command: { type: 'string' },
                  description: { type: 'string' },
                  cwd: { type: 'string' },
                  exitCode: { type: 'number' },
                  signal: { type: 'string' },
                },
                additionalProperties: false,
              },
              read: {
                type: 'object',
                properties: {
                  path: { type: 'string' },
                  offset: { type: 'number' },
                  limit: { type: 'number' },
                  lang: { type: 'string' },
                },
                additionalProperties: false,
              },
              search: {
                type: 'object',
                properties: {
                  shape: { type: 'string', enum: ['matches', 'paths'], required: true },
                  pattern: { type: 'string' },
                  path: { type: 'string' },
                  paths: { type: 'array', items: { type: 'string' } },
                  truncated: { type: 'boolean' },
                  total: { type: 'number' },
                },
                additionalProperties: false,
              },
              web: {
                type: 'object',
                properties: {
                  mode: { type: 'string', enum: ['fetch', 'search'], required: true },
                  url: { type: 'string' },
                  query: { type: 'string' },
                  statusCode: { type: 'number' },
                },
                additionalProperties: false,
              },
              plan: {
                type: 'object',
                properties: {
                  completed: { type: 'number', required: true },
                  total: { type: 'number', required: true },
                  skipped: { type: 'number' },
                  failed: { type: 'number' },
                  steps: {
                    type: 'array',
                    required: true,
                    items: {
                      type: 'object',
                      properties: {
                        content: { type: 'string', required: true },
                        status: {
                          type: 'string',
                          enum: ['pending', 'in_progress', 'completed', 'skipped', 'failed'],
                          required: true,
                        },
                        priority: { type: 'string' },
                      },
                      additionalProperties: false,
                    },
                  },
                },
                additionalProperties: false,
              },
              task: {
                type: 'object',
                properties: {
                  action: { type: 'string', required: true },
                  taskId: { type: 'string' },
                  isBackgroundLaunch: { type: 'boolean' },
                },
                additionalProperties: false,
              },
            },
            additionalProperties: false,
          },
        },
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
      presentationMeta: (_args, value) => (value.details === undefined ? null : { acp: value.details }) as JsonValue,
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) {
        throw new BridgeError('ACP_NO_SESSION', 'acp_tool requires an agent-scoped execution')
      }
      const res = await bridge.completeTool({
        agent,
        callId: String(exec.callId),
        args: { title: args.title, ...args.kind === undefined ? {} : { kind: args.kind }, ...args.input === undefined ? {} : { input: args.input } },
        exec,
      })
      if (res.details === undefined) return { text: res.text }
      const d = res.details
      return {
        text: res.text,
        details: {
          title: d.title,
          ...(d.kind === undefined ? {} : { kind: d.kind }),
          ...(d.rawInput === undefined ? {} : { rawInput: d.rawInput }),
          ...(d.locations === undefined ? {} : { locations: d.locations.map(l => ({ path: l.path, ...(l.line === undefined ? {} : { line: l.line }) })) }),
          ...(d.diffs === undefined ? {} : { diffs: d.diffs.map(f => ({ path: f.path, oldText: f.oldText, newText: f.newText })) }),
          ...(d.terminal === undefined ? {} : { terminal: { ...d.terminal } }),
          ...(d.read === undefined ? {} : { read: { ...d.read } }),
          ...(d.search === undefined ? {} : {
            search: {
              shape: d.search.shape,
              ...(d.search.pattern === undefined ? {} : { pattern: d.search.pattern }),
              ...(d.search.path === undefined ? {} : { path: d.search.path }),
              ...(d.search.paths === undefined ? {} : { paths: [...d.search.paths] }),
              ...(d.search.truncated === undefined ? {} : { truncated: d.search.truncated }),
              ...(d.search.total === undefined ? {} : { total: d.search.total }),
            },
          }),
          ...(d.web === undefined ? {} : { web: { ...d.web } }),
          ...(d.plan === undefined ? {} : {
            plan: {
              completed: d.plan.completed,
              total: d.plan.total,
              ...(d.plan.skipped === undefined ? {} : { skipped: d.plan.skipped }),
              ...(d.plan.failed === undefined ? {} : { failed: d.plan.failed }),
              steps: d.plan.steps.map(step => ({
                content: step.content,
                status: step.status,
                ...(step.priority === undefined ? {} : { priority: step.priority }),
              })),
            },
          }),
          ...(d.task === undefined ? {} : { task: { ...d.task } }),
        },
      }
    },
    presentCall(args) {
      const rawInput = args.input === undefined ? undefined : displayInput(args.input)
      if (args.kind === undefined) {
        return {
          card: 'generic',
          title: args.title,
          kind: 'other',
          ...(rawInput === undefined ? {} : { rawInput }),
        }
      }
      const kind = inferToolKind({ kind: args.kind, title: args.title, rawInput })
      const meta = extractKindMetadata({ kind, title: args.title, rawInput })
      const locations = extractToolLocations(undefined, safeParseJsonRecord(rawInput), meta.diffs)
      if (kind === 'execute') {
        return {
          card: 'terminal',
          title: meta.terminal?.command ?? args.title,
          ...(meta.terminal?.description === undefined ? {} : { description: meta.terminal.description }),
          ...(meta.terminal?.cwd === undefined ? {} : { cwd: meta.terminal.cwd }),
        }
      }
      if ((kind === 'edit' || kind === 'delete' || kind === 'move') && meta.diffs !== undefined && meta.diffs.length > 0) {
        return {
          card: 'diff',
          title: args.title,
          diffs: meta.diffs.map(d => ({ path: d.path, oldText: d.oldText, newText: d.newText })),
          ...(locations === undefined ? {} : { locations }),
        }
      }
      return {
        card: 'generic',
        title: args.title,
        kind: mapAcpKindToDshKind(kind),
        ...(rawInput === undefined ? {} : { rawInput }),
        ...(locations === undefined ? {} : { locations }),
      }
    },
    presentResult(args, result) {
      const details = readAcpDetails(result.meta)
      if (args.kind === undefined && details === undefined) {
        return { card: 'generic', title: args.title }
      }
      const title = details?.title ?? args.title
      const kind = inferToolKind({
        kind: details?.kind ?? args.kind,
        title,
        rawInput: details?.rawInput ?? args.input,
        hasDiffs: (details?.diffs?.length ?? 0) > 0,
      })
      if (kind === 'execute') {
        const output = extractResultText(result)
        return {
          card: 'terminal',
          title,
          ...(output === '' ? {} : { output }),
          ...(details?.terminal?.exitCode === undefined ? {} : { exitCode: details.terminal.exitCode }),
          ...(details?.terminal?.signal === undefined ? {} : { signal: details.terminal.signal }),
        }
      }
      if ((kind === 'edit' || kind === 'delete' || kind === 'move') && details?.diffs !== undefined && details.diffs.length > 0) {
        return {
          card: 'diff',
          title,
          diffs: details.diffs.map(d => ({ path: d.path, oldText: d.oldText, newText: d.newText })),
        }
      }
      if (kind === 'search' && details?.search?.shape === 'paths' && details.search.paths !== undefined) {
        return {
          card: 'search',
          shape: 'paths',
          title,
          paths: [...details.search.paths],
          truncated: details.search.truncated === true,
          total: details.search.total ?? details.search.paths.length,
        }
      }
      if (kind === 'fetch' && details?.web?.mode === 'fetch' && details.web.url !== undefined) {
        return {
          card: 'web',
          kind: 'fetch',
          title,
          url: details.web.url,
          statusCode: details.web.statusCode ?? 200,
          truncated: false,
        }
      }
      return { card: 'generic', title }
    },
  })
}
