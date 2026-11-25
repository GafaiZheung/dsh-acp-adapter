const CODEX_OTHER_CHOICE = 'None of the above'

export function isCodexOtherChoice(value: unknown, description: unknown): boolean {
  return value === CODEX_OTHER_CHOICE && description === 'Provide a different answer in the note field.'
}

interface ChoiceNote {
  id: string
  customChoiceValue?: string
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function choicesOf(field: Record<string, unknown> | undefined): readonly unknown[] {
  const choices = field?.oneOf ?? field?.anyOf ?? field?.enum
  return Array.isArray(choices) ? choices : []
}

/** Link backend-specific companion fields to the native choice input. */
export function choiceNotes(properties: Record<string, unknown>, required: readonly unknown[] = []): Map<string, ChoiceNote> {
  const notes = new Map<string, ChoiceNote>()
  for (const [id, value] of Object.entries(properties)) {
    const field = record(value)
    if (field?.type !== 'string' || required.includes(id) || choicesOf(field).length > 0) continue
    const codex = record(record(field._meta)?.codex)
    if (codex?.role === 'user_note' && typeof codex.questionId === 'string') {
      const questionId = codex.questionId
      const question = Object.hasOwn(properties, questionId) ? record(properties[questionId]) : undefined
      if (question?.type === 'string' && choicesOf(question).some(choice => record(choice)?.const === CODEX_OTHER_CHOICE)) {
        notes.set(questionId, { id, customChoiceValue: CODEX_OTHER_CHOICE })
      }
      continue
    }

    // OpenCode links a free-form answer as `<questionId>_custom` and copies the
    // question title into the companion's title. Single choice replaces the
    // selection; multiple choice appends to it. Both are handled by the backend.
    if (id.endsWith('_custom')) {
      const questionId = id.slice(0, -'_custom'.length)
      const question = Object.hasOwn(properties, questionId) ? record(properties[questionId]) : undefined
      const questionTitle = typeof question?.title === 'string' ? question.title : questionId
      const kind = field.description === 'Type your own answer' ? 'single'
        : field.description === 'Add your own answer' ? 'multiple'
          : undefined
      if (kind === undefined || field.title !== `${questionTitle} (other)` || notes.has(questionId)) continue
      const options = question?.type === 'array' ? record(question.items) : question
      if ((kind === 'single' ? question?.type !== 'string' : question?.type !== 'array')
        || choicesOf(options).length === 0) continue
      notes.set(questionId, { id })
      continue
    }

    // Antigravity links Other by ID and description and allows a text-only answer.
    if (!id.endsWith('_other') || field.title !== 'Other') continue
    const questionId = id.slice(0, -'_other'.length)
    if (!Object.hasOwn(properties, questionId) || required.includes(questionId) || notes.has(questionId)) continue
    const question = record(properties[questionId])
    if (typeof question?.title !== 'string' || field.description !== `Optional free-form answer to: ${question.title}`) continue
    const options = question.type === 'array' ? record(question.items) : question.type === 'string' ? question : undefined
    if (choicesOf(options).length > 0) notes.set(questionId, { id })
  }
  return notes
}
