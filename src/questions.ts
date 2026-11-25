import type { Agent } from '@deepseek-ai/dsh-agent'
import { fieldChoices, validateQuestionAnswer } from './acp/interaction'
import type { AcpQuestion, AcpQuestionDecision } from './acp/interaction'
import { choiceNotes, isCodexOtherChoice } from './acp/question-fields'

interface QuestionItem {
  id: string
  header?: string
  question: string
  detail?: string
  options?: { label: string; description?: string }[]
  multiSelect?: boolean
}

export interface QuestionsFace {
  ask(input: { agent: Agent; questions: QuestionItem[]; signal: AbortSignal }): Promise<{
    answers: { id: string; selected: string[]; custom?: string }[]
  }>
}

export async function askAcpQuestion(
  service: QuestionsFace,
  agent: Agent,
  backendLabel: string,
  request: AcpQuestion,
  signal: AbortSignal,
  onError?: (error: unknown) => void,
): Promise<AcpQuestionDecision> {
  const { properties, required } = request.requestedSchema
  const notes = choiceNotes(properties, required ?? [])
  const noteIds = new Set([...notes.values()].map(note => note.id))
  const fields = Object.entries(properties).filter(([id]) => !noteIds.has(id)).map(([id, field]) => {
    const note = notes.get(id)
    const allChoices = field.type === 'boolean'
      ? [{ label: 'Yes · 是', value: 'true', description: undefined }, { label: 'No · 否', value: 'false', description: undefined }]
      : fieldChoices(field.type === 'array' ? field.items ?? {} : field)
    const choices = note?.customChoiceValue === undefined ? allChoices
      : allChoices.filter(choice => !isCodexOtherChoice(choice.value, choice.description))
    const labels = choices.map(choice => choice.label)
    const values = new Map(choices.map((choice, index) => [
      labels.indexOf(choice.label) === labels.lastIndexOf(choice.label) ? choice.label : `${choice.label} (${index + 1})`,
      choice.value,
    ]))
    return { id, field, choices, values, note }
  })
  const questions: QuestionItem[] = fields.map(({ id, field, choices, values }, index) => ({
    id,
    header: backendLabel + ' · ' + (field.title ?? id),
    question: index === 0 ? request.message : field.title ?? id,
    detail: [
      index === 0 ? field.title ?? id : undefined,
      field.description,
      required?.includes(id) ? 'Required · 必填' : undefined,
      field.default === undefined ? undefined : `Default · 默认值 ${JSON.stringify(field.default)}`,
    ].filter(Boolean).join('\n\n'),
    ...(values.size === 0 ? {} : { options: [...values.keys()].map((label, i) => {
      const description = choices[i]?.description
      return { label, ...(description === undefined ? {} : { description }) }
    }) }),
    multiSelect: field.type === 'array',
  }))
  if (questions.length === 0) {
    questions.push({ id: 'confirmation', header: backendLabel, question: request.message, options: [
      { label: 'Continue · 继续' }, { label: 'Decline · 拒绝' },
    ] })
  }
  try {
    const answer = await service.ask({ agent, questions, signal })
    if (fields.length === 0) {
      return answer.answers[0]?.selected[0] === 'Continue · 继续' ? { action: 'accept', content: {} } : { action: 'decline' }
    }
    const entries = fields.flatMap(({ id, field, values, note }) => {
      const item = answer.answers.find(candidate => candidate.id === id)
      if (item === undefined) return []
      const selected = item.selected.map(label => values.get(label) ?? label)
      if (note !== undefined) {
        const entries: [string, string | string[]][] = []
        const custom = item.custom?.trim() ? item.custom : undefined
        const first = selected[0]
        if (first !== undefined) entries.push([id, field.type === 'array' ? selected : first])
        else if (custom !== undefined && note.customChoiceValue !== undefined) entries.push([id, note.customChoiceValue])
        if (custom !== undefined) entries.push([note.id, custom])
        return entries
      }
      if (selected.length === 0 && item.custom === undefined) return []
      let value: unknown = item.custom ?? selected[0]
      if (field.type === 'array') value = selected
      if (field.type === 'boolean') value = value === 'true' ? true : value === 'false' ? false : value
      if ((field.type === 'number' || field.type === 'integer') && typeof value === 'string' && value.trim() !== '') {
        value = Number(value)
      }
      return [[id, value]]
    })
    return validateQuestionAnswer(request, Object.fromEntries(entries))
  } catch (error) {
    if (!signal.aborted) onError?.(error)
    return { action: 'cancel' }
  }
}
