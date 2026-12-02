/**
 * ACP v1 wire schemas (inbound + the few outbound payloads we must build).
 *
 * The schemas intentionally validate only what this client consumes. Unknown
 * object properties are preserved (`z.looseObject`) and unknown `sessionUpdate`
 * discriminators are NOT a protocol error: the ACP spec grows monotonically and
 * every backend adds non-breaking update kinds over time. Only the JSON-RPC
 * envelope and the envelope fields we depend on are strict.
 *
 * Authoritative source: `@agentclientprotocol/sdk` `schema/schema.json` v1.
 */
import { z } from 'zod'
import { AcpError } from './errors'

export type JsonRpcId = string | number

export interface JsonRpcErrorObject {
  readonly code: number
  readonly message: string
  readonly data?: unknown
}

export type ParsedEnvelope =
  | { readonly kind: 'request'; readonly id: JsonRpcId; readonly method: string; readonly params: unknown }
  | { readonly kind: 'notification'; readonly method: string; readonly params: unknown }
  | { readonly kind: 'response'; readonly id: JsonRpcId; readonly result: unknown }
  | { readonly kind: 'error-response'; readonly id: JsonRpcId | null; readonly error: JsonRpcErrorObject }

const jsonRpcIdSchema = z.union([z.string(), z.number().int()])

const errorObjectSchema = z.object({
  code: z.number().int(),
  message: z.string(),
  data: z.unknown().optional(),
})

/** Parse one decoded NDJSON payload into a JSON-RPC envelope. */
export function parseEnvelope(value: unknown, label = 'ACP'): ParsedEnvelope {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw protocolError(label, 'message is not a JSON object')
  }
  const record = value as Record<string, unknown>
  if (record['jsonrpc'] !== '2.0') {
    throw protocolError(label, 'message is not JSON-RPC 2.0')
  }
  const method = record['method']
  if (typeof method === 'string') {
    const id = record['id']
    if (id !== undefined && id !== null) {
      const parsedId = jsonRpcIdSchema.safeParse(id)
      if (!parsedId.success) throw protocolError(label, 'request id must be a string or integer')
      return { kind: 'request', id: parsedId.data, method, params: record['params'] }
    }
    return { kind: 'notification', method, params: record['params'] }
  }
  if (!('id' in record)) {
    throw protocolError(label, 'message has neither method nor id')
  }
  const rawId = record['id']
  if (rawId === null) {
    if (!('error' in record)) throw protocolError(label, 'response id must not be null')
    const parsedError = errorObjectSchema.safeParse(record['error'])
    if (!parsedError.success) throw protocolError(label, 'malformed JSON-RPC error object')
    return { kind: 'error-response', id: null, error: parsedError.data }
  }
  const parsedId = jsonRpcIdSchema.safeParse(rawId)
  if (!parsedId.success) throw protocolError(label, 'response id must be a string or integer')
  const id: JsonRpcId = parsedId.data
  if ('error' in record) {
    const parsedError = errorObjectSchema.safeParse(record['error'])
    if (!parsedError.success) throw protocolError(label, 'malformed JSON-RPC error object')
    return { kind: 'error-response', id, error: parsedError.data }
  }
  if (!('result' in record)) {
    throw protocolError(label, 'response has neither result nor error')
  }
  return { kind: 'response', id, result: record['result'] }
}

export function protocolError(label: string, detail: string): AcpError {
  return new AcpError('ACP_PROTOCOL_ERROR', `${label} protocol error: ${detail}`)
}

/** Validate one payload against a schema, surfacing failures as ACP_PROTOCOL_ERROR. */
export function parseWith<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const result = schema.safeParse(value)
  if (!result.success) {
    throw protocolError(label, result.error.issues.map(issue => `${issue.path.join('.') || '<root>'}: ${issue.message}`).join('; '))
  }
  return result.data
}

const textContentSchema = z.looseObject({
  type: z.literal('text'),
  text: z.string(),
})

const resourceLinkSchema = z.looseObject({
  type: z.literal('resource_link'),
  uri: z.string(),
  name: z.string().optional(),
  title: z.string().optional(),
})

const embeddedResourceSchema = z.looseObject({
  type: z.literal('resource'),
  resource: z.looseObject({
    uri: z.string(),
    text: z.string().optional(),
    blob: z.string().optional(),
    mimeType: z.string().optional(),
  }),
})

const mediaContentSchema = z.looseObject({
  type: z.union([z.literal('image'), z.literal('audio')]),
  mimeType: z.string().optional(),
  data: z.string().optional(),
  uri: z.string().optional(),
})

/** One ACP content block, validated to the degree the client consumes it. */
export const contentBlockSchema = z.looseObject({
  type: z.string(),
}).and(z.union([textContentSchema, resourceLinkSchema, embeddedResourceSchema, mediaContentSchema]))

const toolCallContentSchema = z.union([
  z.looseObject({
    type: z.literal('content'),
    content: z.unknown(),
  }),
  z.looseObject({
    type: z.literal('diff'),
    path: z.string(),
    oldText: z.string().nullish(),
    newText: z.string(),
  }),
  z.looseObject({
    type: z.literal('terminal'),
    terminalId: z.string(),
  }),
])

export const toolCallSchema = z.looseObject({
  toolCallId: z.string().optional(),
  title: z.string().optional(),
  name: z.string().optional(),
  kind: z.string().optional(),
  status: z.string().optional(),
  content: z.array(toolCallContentSchema).optional(),
  rawInput: z.unknown().optional(),
  rawOutput: z.unknown().optional(),
  locations: z.array(z.unknown()).optional(),
})

/** One `session/update` notification envelope (`params`). */
export const sessionUpdateEnvelopeSchema = z.looseObject({
  sessionId: z.string(),
  update: z.looseObject({
    sessionUpdate: z.string(),
  }),
})

export type SessionUpdateEnvelope = z.infer<typeof sessionUpdateEnvelopeSchema>
export type SessionUpdate = SessionUpdateEnvelope['update']

export const initializeResultSchema = z.looseObject({
  protocolVersion: z.number().int(),
  agentCapabilities: z.looseObject({
    loadSession: z.boolean().optional(),
    sessionCapabilities: z.looseObject({
      resume: z.unknown().optional(),
      close: z.unknown().optional(),
      list: z.unknown().optional(),
      title: z.unknown().optional(),
      additionalDirectories: z.unknown().optional(),
    }).optional(),
    auth: z.looseObject({
      logout: z.unknown().optional(),
      status: z.unknown().optional(),
    }).optional(),
    promptCapabilities: z.looseObject({}).optional(),
    mcpCapabilities: z.looseObject({}).optional(),
  }).optional(),
  authMethods: z.array(z.looseObject({
    id: z.string(),
    name: z.string().optional(),
    description: z.string().optional(),
    type: z.string().optional(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
  })).optional(),
  agentInfo: z.looseObject({
    name: z.string(),
    title: z.string().optional(),
    version: z.string().optional(),
  }).optional(),
})

export const authStatusResponseSchema = z.looseObject({
  state: z.enum(['authenticated', 'unauthenticated', 'not_required', 'unknown']),
  accounts: z.array(z.looseObject({
    label: z.string(),
    description: z.string().nullish(),
    active: z.boolean().nullish(),
  })).optional(),
})

export const sessionListResultSchema = z.looseObject({
  sessions: z.array(z.looseObject({
    sessionId: z.string().min(1),
    cwd: z.string().optional(),
    title: z.string().nullish(),
    updatedAt: z.string().nullish(),
  })),
  nextCursor: z.string().nullish(),
})

export const newSessionResultSchema = z.looseObject({
  sessionId: z.string().min(1),
  configOptions: z.array(z.unknown()).optional(),
  modes: z.unknown().optional(),
  models: z.unknown().optional(),
})

export const resumeSessionResultSchema = z.looseObject({
  configOptions: z.array(z.unknown()).optional(),
  modes: z.unknown().optional(),
  models: z.unknown().optional(),
})

export const promptResultSchema = z.looseObject({
  stopReason: z.string(),
  usage: z.looseObject({
    inputTokens: z.number().optional(),
    outputTokens: z.number().optional(),
    totalTokens: z.number().optional(),
  }).optional(),
})

export const requestPermissionParamsSchema = z.looseObject({
  sessionId: z.string(),
  toolCall: z.looseObject({
    toolCallId: z.string(),
    title: z.string().optional(),
    kind: z.string().optional(),
    rawInput: z.unknown().optional(),
  }),
  options: z.array(z.looseObject({
    optionId: z.string(),
    name: z.string().optional(),
    kind: z.string().optional(),
  })).min(1),
})

export type RequestPermissionParams = z.infer<typeof requestPermissionParamsSchema>

export const permissionOutcomeSchema = z.union([
  z.looseObject({ outcome: z.literal('selected'), optionId: z.string() }),
  z.looseObject({ outcome: z.literal('cancelled') }),
])

/** Notification sent by the client to cancel the active prompt. */
export const cancelNotificationParamsSchema = z.object({ sessionId: z.string() })

/** `session/new` and `session/load` require `mcpServers` on the wire. */
export const EMPTY_MCP_SERVERS: readonly unknown[] = Object.freeze([])
