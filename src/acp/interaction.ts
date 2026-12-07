import { z } from 'zod'

export const MAX_QUESTION_BYTES = 64 * 1024
const label = z.string().trim().min(1).max(1_000)
const description = z.string().max(16_384)
const valueOption = z.object({ value: z.string().max(4096), name: label, description: description.nullish() })
const optionGroup = z.object({
  group: z.string().optional(),
  groupId: z.string().optional(),
  name: label,
  options: z.array(valueOption).max(256),
}).refine(entry => (entry.group ?? entry.groupId) !== undefined)
const selectOption = z.object({
  type: z.literal('select'),
  id: label.optional(),
  configId: label.optional(),
  name: label,
  category: z.string().nullish(),
  currentValue: z.string(),
  options: z.array(z.union([valueOption, optionGroup])).max(256),
}).refine(entry => (entry.id ?? entry.configId) !== undefined)
const sessionModes = z.object({
  currentModeId: z.string(),
  availableModes: z.array(z.object({ id: label, name: label, description: description.nullish() })).max(256),
})
const legacyModels = z.object({
  currentModelId: z.string(),
  availableModels: z.array(z.object({ modelId: label, name: label, description: description.nullish() })).max(256),
})

export interface AcpSessionOption {
  id: string
  name: string
  category?: string
  currentValue: string
  options: readonly z.infer<typeof valueOption>[]
  legacy?: 'mode'
  mutable?: false
}

export function sessionOptions(options: readonly unknown[], modes?: unknown, models?: unknown): AcpSessionOption[] {
  const result: AcpSessionOption[] = []
  for (const raw of options.slice(0, 128)) {
    const parsed = selectOption.safeParse(raw)
    if (!parsed.success) continue
    const { id: rawId, configId, name, category, currentValue, options: choices } = parsed.data
    const id = rawId ?? configId!
    result.push({ id, name, category: category ?? undefined, currentValue,
      options: choices.flatMap(choice => 'options' in choice ? choice.options : [choice]) })
  }
  const legacy = sessionModes.safeParse(modes)
  if (legacy.success && !result.some(option => option.category === 'mode')) {
    result.push({
      id: 'mode', name: 'Mode', category: 'mode', currentValue: legacy.data.currentModeId, legacy: 'mode',
      options: legacy.data.availableModes.map(({ id: value, name, description }) => ({ value, name, description })),
    })
  }
  const legacyModel = legacyModels.safeParse(models)
  if (legacyModel.success && !result.some(option => option.category === 'model')) {
    result.push({
      id: 'model', name: 'Model', category: 'model', currentValue: legacyModel.data.currentModelId, mutable: false,
      options: legacyModel.data.availableModels.map(({ modelId: value, name, description }) => ({ value, name, description })),
    })
  }
  return result
}

const choices = {
  enum: z.array(z.string()).max(100).optional(),
  enumNames: z.array(label).max(100).optional(),
  oneOf: z.array(z.object({ const: z.string(), title: label, description: description.nullish() })).max(100).optional(),
  anyOf: z.array(z.object({ const: z.string(), title: label, description: description.nullish() })).max(100).optional(),
}
const fieldSchema = z.object({
  type: z.enum(['string', 'boolean', 'number', 'integer', 'array']),
  _meta: z.object({ codex: z.object({
    role: z.literal('user_note').optional().catch(undefined),
    questionId: z.string().min(1).max(256).optional().catch(undefined),
  }).optional().catch(undefined) }).nullish().catch(undefined),
  title: label.optional(),
  description: description.optional(),
  default: z.unknown().optional(),
  minLength: z.number().int().nonnegative().optional(),
  maxLength: z.number().int().nonnegative().optional(),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
  minItems: z.number().int().nonnegative().optional(),
  maxItems: z.number().int().nonnegative().optional(),
  format: z.enum(['email', 'uri', 'date', 'date-time']).optional(),
  ...choices,
  items: z.object({ type: z.literal('string').optional(), ...choices }).optional(),
})

export const questionSchema = z.object({
  mode: z.literal('form').default('form'),
  sessionId: z.string().min(1),
  toolCallId: z.string().nullish(),
  message: description.min(1),
  requestedSchema: z.object({
    type: z.literal('object'),
    properties: z.record(z.string().min(1).max(256), fieldSchema),
    required: z.array(z.string()).max(32).nullish(),
  }),
}).refine(question => {
  const properties = Object.entries(question.requestedSchema.properties)
  return properties.length <= 32
    && (question.requestedSchema.required ?? []).every(key => Object.hasOwn(question.requestedSchema.properties, key))
    && properties.every(([, field]) => field.type !== 'array'
      || (field.items !== undefined && fieldChoices(field.items).length > 0))
})

export type AcpQuestion = z.infer<typeof questionSchema>
export type AcpQuestionDecision =
  | { action: 'accept'; content: Record<string, string | number | boolean | string[]> }
  | { action: 'decline' | 'cancel' }

export function fieldChoices(field: Pick<z.infer<typeof fieldSchema>, 'oneOf' | 'anyOf' | 'enum' | 'enumNames'>) {
  return (field.oneOf ?? field.anyOf)?.map(choice => ({
    value: choice.const, label: choice.title, description: choice.description ?? undefined,
  })) ?? field.enum?.map((value, index) => ({ value, label: field.enumNames?.[index] ?? value, description: undefined })) ?? []
}

export type QuestionValidationResult =
  | { readonly ok: true; readonly content: Record<string, string | number | boolean | string[]> }
  | { readonly ok: false; readonly errors: readonly string[] }

export function validateQuestionAnswerDetailed(question: AcpQuestion, answer: unknown): QuestionValidationResult {
  if (typeof answer !== 'object' || answer === null || Array.isArray(answer)) {
    return { ok: false, errors: ['Expected an object of answers'] }
  }
  const submitted = answer as Record<string, unknown>
  const values: [string, string | number | boolean | string[]][] = []
  const errors: string[] = []
  for (const [key, field] of Object.entries(question.requestedSchema.properties)) {
    const labelName = field.title ?? key
    const value = Object.hasOwn(submitted, key) ? submitted[key] : undefined
    if (value === undefined) {
      if (question.requestedSchema.required?.includes(key)) {
        errors.push(`${labelName}: required`)
      }
      continue
    }
    switch (field.type) {
      case 'string': {
        if (typeof value !== 'string') {
          errors.push(`${labelName}: expected a string`)
          break
        }
        if (value.length < (field.minLength ?? 0)) {
          errors.push(`${labelName}: must be at least ${String(field.minLength)} characters`)
          break
        }
        if (value.length > (field.maxLength ?? 16_384)) {
          errors.push(`${labelName}: exceeds maximum length ${String(field.maxLength ?? 16_384)}`)
          break
        }
        const choices = fieldChoices(field)
        if (choices.length > 0 && !choices.some(choice => choice.value === value)) {
          errors.push(`${labelName}: must be one of the available options`)
          break
        }
        if (field.format === 'email' && !z.email().safeParse(value).success) {
          errors.push(`${labelName}: must be a valid email address`)
          break
        }
        if (field.format === 'uri' && !z.url().safeParse(value).success) {
          errors.push(`${labelName}: must be a valid URL`)
          break
        }
        if (field.format === 'date' && !z.iso.date().safeParse(value).success) {
          errors.push(`${labelName}: must be a valid YYYY-MM-DD date`)
          break
        }
        if (field.format === 'date-time' && !z.iso.datetime({ offset: true }).safeParse(value).success) {
          errors.push(`${labelName}: must be a valid ISO-8601 date-time with timezone offset`)
          break
        }
        values.push([key, value])
        break
      }
      case 'array': {
        const allowed = new Set(fieldChoices(field.items ?? {}).map(choice => choice.value))
        if (!Array.isArray(value)) {
          errors.push(`${labelName}: expected a list of selections`)
          break
        }
        if (value.length < (field.minItems ?? 0) || value.length > (field.maxItems ?? 100)) {
          errors.push(`${labelName}: select between ${String(field.minItems ?? 0)} and ${String(field.maxItems ?? 100)} items`)
          break
        }
        if (new Set(value).size !== value.length || !value.every(item => allowed.has(item))) {
          errors.push(`${labelName}: contains invalid or duplicate selection`)
          break
        }
        values.push([key, value])
        break
      }
      case 'number':
      case 'integer':
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          errors.push(`${labelName}: must be a valid ${field.type}`)
          break
        }
        if (field.type === 'integer' && !Number.isInteger(value)) {
          errors.push(`${labelName}: must be an integer`)
          break
        }
        if (value < (field.minimum ?? -Infinity) || value > (field.maximum ?? Infinity)) {
          errors.push(`${labelName}: out of allowed range`)
          break
        }
        values.push([key, value])
        break
      case 'boolean':
        if (typeof value !== 'boolean') {
          errors.push(`${labelName}: expected true or false`)
          break
        }
        values.push([key, value])
    }
  }
  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, content: Object.fromEntries(values) }
}

export function validateQuestionAnswer(question: AcpQuestion, answer: unknown): AcpQuestionDecision {
  const result = validateQuestionAnswerDetailed(question, answer)
  return result.ok ? { action: 'accept', content: result.content } : { action: 'decline' }
}
