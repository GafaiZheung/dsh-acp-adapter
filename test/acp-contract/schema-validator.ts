/**
 * Wire-conformance assertions against the official ACP v1 JSON Schema.
 *
 * `@agentclientprotocol/sdk` is a **devDependency** used only here: the plugin
 * runtime never imports it. Every outbound request/notification the client
 * writes must satisfy the SDK's `schema.json` definition for its method, and
 * every permission response must satisfy `RequestPermissionResponse`.
 */
import { expect } from 'vitest'
import { Validator } from '@cfworker/json-schema'
import schemaJson from '@agentclientprotocol/sdk/schema/schema.json'
import type { RecordedMessage } from '../helpers'

interface SchemaDefinition {
  readonly [key: string]: unknown
}

const schema = schemaJson as unknown as {
  readonly $schema?: string
  readonly $defs: Record<string, SchemaDefinition>
}

const validators = new Map<string, Validator>()

function validatorForDefinition(name: string): Validator {
  const cached = validators.get(name)
  if (cached !== undefined) return cached
  const definition = schema.$defs[name]
  if (definition === undefined) throw new Error(`ACP schema has no definition ${name}`)
  const validator = new Validator({ $schema: schema.$schema, $defs: schema.$defs, $ref: `#/$defs/${name}` }, '2020-12')
  validators.set(name, validator)
  return validator
}

/** Definition name carrying `x-method` for one client→agent method. */
function definitionNameForMethod(method: string): string {
  const candidates = Object.entries(schema.$defs).filter(([name, definition]) => {
    if (definition['x-method'] !== method) return false
    if (definition['x-side'] !== 'agent') return false
    // Request params and response results share `x-method`; the request family
    // (`*Request` / `*Notification`) is what a client writes outbound.
    return name.endsWith('Request') || name.endsWith('Notification')
  })
  const selected = candidates[0]
  if (selected === undefined) throw new Error(`ACP schema has no client→agent definition for method ${method}`)
  return selected[0]
}

/** Validate one params object against the definition for `method`. */
export function assertParamsValid(method: string, params: unknown): void {
  const validator = validatorForDefinition(definitionNameForMethod(method))
  const result = validator.validate(params)
  expect(result.valid, `${method} params must satisfy ACP v1 schema: ${JSON.stringify(result.errors)}`).toBe(true)
}

/** Validate one permission response result against `RequestPermissionResponse`. */
export function assertPermissionResponseValid(result: unknown): void {
  const validator = validatorForDefinition('RequestPermissionResponse')
  const outcome = validator.validate(result)
  expect(outcome.valid, `permission response must satisfy ACP v1 schema: ${JSON.stringify(outcome.errors)}`).toBe(true)
}

/**
 * Assert the outbound wire recorded during one test:
 * JSON-RPC 2.0 envelope shape for every message, the ACP schema shape for
 * request/notification params of the listed methods, and permission responses.
 */
export function assertOutboundParamsValid(messages: readonly RecordedMessage[], allowedMethods: readonly string[]): void {
  const allowed = new Set(allowedMethods)
  for (const [index, message] of messages.entries()) {
    const raw = message.raw
    expect(raw['jsonrpc'], `message ${String(index)} must be JSON-RPC 2.0`).toBe('2.0')
    const method = raw['method']
    if (typeof method === 'string') {
      expect(allowed.has(method), `unexpected outbound method ${method}`).toBe(true)
      const hasId = 'id' in raw
      const expectsRequest = method !== 'session/cancel'
      expect(hasId).toBe(expectsRequest)
      assertParamsValid(method, raw['params'])
      continue
    }
    // A response to a reverse request (permission or an unadvertised method).
    expect('id' in raw).toBe(true)
    if ('result' in raw && raw['result'] !== undefined && raw['result'] !== null) {
      const result = raw['result'] as Record<string, unknown>
      if ('outcome' in result) assertPermissionResponseValid(result)
    }
  }
}
