/**
 * Shared ACP elicitation question model & pluggable companion-field folding.
 *
 * Eliminates the duplicated schema-parsing and vendor-specific companion field
 * logic between Host (`src/questions.ts`) and Client (`src/client/tool-card.ts`).
 *
 * Zero Node dependencies (browser-safe).
 */

export const CODEX_OTHER_CHOICE = 'None of the above'
const CODEX_OTHER_DESC = 'Provide a different answer in the note field.'

export function isCodexOtherChoice(value: unknown, description: unknown): boolean {
  return value === CODEX_OTHER_CHOICE && description === CODEX_OTHER_DESC
}

export interface CompanionFieldMatch {
  readonly questionId: string
  readonly id: string
  readonly customChoiceValue?: string
}

export interface CompanionFieldRule {
  readonly id: string
  match(
    fieldId: string,
    field: Record<string, unknown>,
    properties: Record<string, unknown>,
    required: readonly unknown[],
    matched: ReadonlyMap<string, CompanionFieldMatch>,
  ): CompanionFieldMatch | undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function choicesOf(field: Record<string, unknown> | undefined): readonly unknown[] {
  const choices = field?.['oneOf'] ?? field?.['anyOf'] ?? field?.['enum']
  return Array.isArray(choices) ? choices : []
}

/** Codex `_meta.codex.role === 'user_note'` companion rule. */
export const codexCompanionRule: CompanionFieldRule = {
  id: 'codex-user-note',
  match(fieldId, field, properties) {
    const codex = asRecord(asRecord(field['_meta'])?.['codex'])
    if (codex?.['role'] !== 'user_note' || typeof codex['questionId'] !== 'string') return undefined
    const questionId = codex['questionId']
    const question = Object.hasOwn(properties, questionId) ? asRecord(properties[questionId]) : undefined
    if (question?.['type'] === 'string' && choicesOf(question).some(choice => asRecord(choice)?.['const'] === CODEX_OTHER_CHOICE)) {
      return { questionId, id: fieldId, customChoiceValue: CODEX_OTHER_CHOICE }
    }
    return undefined
  },
}

/** OpenCode `<questionId>_custom` companion rule. */
export const opencodeCompanionRule: CompanionFieldRule = {
  id: 'opencode-custom',
  match(fieldId, field, properties, _required, matched) {
    if (!fieldId.endsWith('_custom')) return undefined
    const questionId = fieldId.slice(0, -'_custom'.length)
    if (matched.has(questionId)) return undefined
    const question = Object.hasOwn(properties, questionId) ? asRecord(properties[questionId]) : undefined
    const questionTitle = typeof question?.['title'] === 'string' ? question['title'] : questionId
    const kind = field['description'] === 'Type your own answer' ? 'single'
      : field['description'] === 'Add your own answer' ? 'multiple'
        : undefined
    if (kind === undefined || field['title'] !== `${questionTitle} (other)`) return undefined
    const options = question?.['type'] === 'array' ? asRecord(question['items']) : question
    if ((kind === 'single' ? question?.['type'] !== 'string' : question?.['type'] !== 'array')
      || choicesOf(options).length === 0) return undefined
    return { questionId, id: fieldId }
  },
}

/** Antigravity `<questionId>_other` companion rule. */
export const antigravityCompanionRule: CompanionFieldRule = {
  id: 'antigravity-other',
  match(fieldId, field, properties, required, matched) {
    if (!fieldId.endsWith('_other') || field['title'] !== 'Other') return undefined
    const questionId = fieldId.slice(0, -'_other'.length)
    if (!Object.hasOwn(properties, questionId) || required.includes(questionId) || matched.has(questionId)) return undefined
    const question = asRecord(properties[questionId])
    if (typeof question?.['title'] !== 'string' || field['description'] !== `Optional free-form answer to: ${question['title']}`) {
      return undefined
    }
    const options = question['type'] === 'array'
      ? asRecord(question['items'])
      : question['type'] === 'string' ? question : undefined
    if (choicesOf(options).length === 0) return undefined
    return { questionId, id: fieldId }
  },
}

export const BUILTIN_COMPANION_RULES: readonly CompanionFieldRule[] = Object.freeze([
  codexCompanionRule,
  opencodeCompanionRule,
  antigravityCompanionRule,
])

/** Match companion free-form fields to their primary choice question. */
export function resolveChoiceNotes(
  properties: Record<string, unknown>,
  required: readonly unknown[] = [],
  rules: readonly CompanionFieldRule[] = BUILTIN_COMPANION_RULES,
): Map<string, { id: string; customChoiceValue?: string }> {
  const matched = new Map<string, CompanionFieldMatch>()
  for (const [fieldId, value] of Object.entries(properties)) {
    const field = asRecord(value)
    if (field?.['type'] !== 'string' || required.includes(fieldId) || choicesOf(field).length > 0) continue
    for (const rule of rules) {
      const hit = rule.match(fieldId, field, properties, required, matched)
      if (hit !== undefined) {
        matched.set(hit.questionId, hit)
        break
      }
    }
  }
  const result = new Map<string, { id: string; customChoiceValue?: string }>()
  for (const [questionId, hit] of matched.entries()) {
    result.set(questionId, hit.customChoiceValue === undefined ? { id: hit.id } : { id: hit.id, customChoiceValue: hit.customChoiceValue })
  }
  return result
}

export interface DisplayQuestionOption {
  readonly label: string
  readonly description?: string
}

export interface DisplayQuestionItem {
  readonly id: string
  readonly question: string
  readonly header?: string
  readonly detail?: string
  readonly options?: readonly DisplayQuestionOption[]
  readonly multi_select?: boolean
}

/** Parse a serialized elicitation payload into display-ready questions (for Client tool cards). */
export function parseDisplayQuestions(
  rawInput: unknown,
  rules: readonly CompanionFieldRule[] = BUILTIN_COMPANION_RULES,
): { readonly message: string; readonly args: { readonly questions: readonly DisplayQuestionItem[] } } | undefined {
  let question: Record<string, unknown> | undefined
  if (typeof rawInput === 'string') {
    try { question = asRecord(JSON.parse(rawInput)) } catch { return undefined }
  } else {
    question = asRecord(rawInput)
  }
  const message = typeof question?.['message'] === 'string' ? question['message'] : undefined
  if (message === undefined) return undefined
  const schema = asRecord(question?.['requestedSchema'])
  const fields = asRecord(schema?.['properties']) ?? {}
  const required = Array.isArray(schema?.['required']) ? schema['required'] : []
  const notes = resolveChoiceNotes(fields, required, rules)
  const noteIds = new Set([...notes.values()].map(note => note.id))
  const questions: DisplayQuestionItem[] = Object.entries(fields)
    .filter(([id]) => !noteIds.has(id))
    .map(([id, field], index) => {
      const value = asRecord(field) ?? {}
      const options = asRecord(value['items']) ?? value
      const union = options['oneOf'] ?? options['anyOf']
      const title = typeof value['title'] === 'string' ? value['title'] : id
      const choices: DisplayQuestionOption[] = Array.isArray(union)
        ? union.flatMap(item => {
            const choice = asRecord(item)
            if (typeof choice?.['title'] !== 'string'
              || (notes.get(id)?.customChoiceValue !== undefined && isCodexOtherChoice(choice['const'], choice['description']))) {
              return []
            }
            const description = typeof choice['description'] === 'string' ? choice['description'] : undefined
            return [{ label: choice['title'], ...(description === undefined ? {} : { description }) }]
          })
        : Array.isArray(options['enum'])
          ? options['enum'].map((item, i) => ({
              label: Array.isArray(options['enumNames']) && typeof options['enumNames'][i] === 'string'
                ? options['enumNames'][i] as string
                : String(item),
            }))
          : []
      const detail = [index === 0 ? title : undefined, value['description']]
        .filter((part): part is string => typeof part === 'string' && part.trim() !== '')
        .join('\n\n')
      return {
        id,
        header: title,
        question: index === 0 ? message : title,
        detail,
        options: choices,
        multi_select: value['type'] === 'array',
      }
    })
  return {
    message,
    args: { questions: questions.length > 0 ? questions : [{ id: 'confirmation', question: message }] },
  }
}
