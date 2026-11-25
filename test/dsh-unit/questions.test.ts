import { describe, expect, it, vi } from 'vitest'
import { questionSchema } from '../../src/acp/interaction'
import { askAcpQuestion } from '../../src/questions'
import type { QuestionsFace } from '../../src/questions'
import { createFakeAgent } from './fixtures'

const input = {
  sessionId: 'codex-session', message: 'Choose a path',
  requestedSchema: {
    type: 'object', required: ['path'],
    properties: {
      path: { type: 'string', title: 'Which path?', oneOf: [
        { const: 'fast', title: 'Fast' },
        { const: 'slow', title: 'Slow' },
        { const: 'None of the above', title: 'None of the above', description: 'Provide a different answer in the note field.' },
      ] },
      path_note: { type: 'string', title: 'Additional answer or note', _meta: { codex: { role: 'user_note', questionId: 'path' } } },
    },
  },
}

describe('ACP choice question notes', () => {
  it.each([
    { selected: ['Fast'], content: { path: 'fast' } },
    { selected: [], custom: 'I need another path', content: { path: 'None of the above', path_note: 'I need another path' } },
    { selected: ['Slow'], custom: 'Run the checks first', content: { path: 'slow', path_note: 'Run the checks first' } },
  ])('represents a Codex choice and its note as one native question', async ({ selected, custom, content }) => {
    const ask = vi.fn<QuestionsFace['ask']>(async () => ({ answers: [{ id: 'path', selected, custom }] }))
    const question = questionSchema.parse(input)
    const { agent } = createFakeAgent()
    const result = await askAcpQuestion({ ask }, agent, 'Codex CLI', question, new AbortController().signal)

    expect(ask.mock.calls[0]?.[0].questions).toMatchObject([
      { id: 'path', multiSelect: false, options: [{ label: 'Fast' }, { label: 'Slow' }] },
    ])
    expect(result).toEqual({ action: 'accept', content })
  })

  it('retains a genuinely required field', async () => {
    const ask = vi.fn<QuestionsFace['ask']>(async () => ({ answers: [
      { id: 'path', selected: ['Fast'] }, { id: 'path_note', selected: [], custom: 'Required detail' },
    ] }))
    const question = questionSchema.parse({ ...input, requestedSchema: { ...input.requestedSchema, required: ['path', 'path_note'] } })
    const { agent } = createFakeAgent()
    const result = await askAcpQuestion({ ask }, agent, 'Codex CLI', question, new AbortController().signal)

    expect(ask.mock.calls[0]?.[0].questions.map(item => item.id)).toEqual(['path', 'path_note'])
    expect(result).toEqual({ action: 'accept', content: { path: 'fast', path_note: 'Required detail' } })
  })
})

describe('Antigravity Other answers', () => {
  const options = [{ const: '1', title: '(Recommended) Option A' }, { const: '2', title: 'Option B' }]
  const schema = {
    type: 'object',
    properties: {
      q1: { type: 'string', title: 'Pick one', oneOf: options },
      q1_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Pick one' },
      q2: { type: 'array', title: 'Pick several', items: { anyOf: options } },
      q2_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Pick several' },
    },
  }
  const question = questionSchema.parse({ sessionId: 'agy-session', message: 'The agent has 2 questions.', requestedSchema: schema })

  it.each([
    {
      answers: [{ id: 'q1', selected: ['Option B'] }, { id: 'q2', selected: ['(Recommended) Option A', 'Option B'] }],
      content: { q1: '2', q2: ['1', '2'] },
    },
    {
      answers: [{ id: 'q1', selected: [], custom: 'Something else' }, { id: 'q2', selected: ['Option B'], custom: 'Another detail' }],
      content: { q1_other: 'Something else', q2: ['2'], q2_other: 'Another detail' },
    },
    {
      answers: [{ id: 'q1', selected: ['Option B'] }, { id: 'q2', selected: [], custom: 'Text only' }],
      content: { q1: '2', q2_other: 'Text only' },
    },
  ])('keeps two native questions and encodes each answer using the backend fields', async ({ answers, content }) => {
    const ask = vi.fn<QuestionsFace['ask']>(async () => ({ answers }))
    const { agent } = createFakeAgent()
    const result = await askAcpQuestion({ ask }, agent, 'Antigravity', question, new AbortController().signal)

    expect(ask.mock.calls[0]?.[0].questions).toMatchObject([
      { id: 'q1', multiSelect: false, options: [{ label: '(Recommended) Option A' }, { label: 'Option B' }] },
      { id: 'q2', multiSelect: true, options: [{ label: '(Recommended) Option A' }, { label: 'Option B' }] },
    ])
    expect(result).toEqual({ action: 'accept', content })
  })

  it('preserves unrelated fields whose IDs end with _other', async () => {
    const standalone = questionSchema.parse({ ...question, requestedSchema: {
      ...schema, properties: { ...schema.properties, q1_other: { type: 'string', title: 'Other', description: 'An independent field' } },
    } })
    const ask = vi.fn<QuestionsFace['ask']>(async () => ({ answers: [] }))
    const { agent } = createFakeAgent()
    await askAcpQuestion({ ask }, agent, 'Antigravity', standalone, new AbortController().signal)

    expect(ask.mock.calls[0]?.[0].questions.map(item => item.id)).toEqual(['q1', 'q1_other', 'q2'])
  })
})

describe('OpenCode custom answers', () => {
  const options = [{ const: 'a', title: 'Option A' }, { const: 'b', title: 'Option B' }]
  const schema = {
    type: 'object',
    properties: {
      q0: { type: 'string', title: 'Pick one', description: 'Which one?', oneOf: options },
      q0_custom: { type: 'string', title: 'Pick one (other)', description: 'Type your own answer' },
      q1: { type: 'array', title: 'Pick several', items: { anyOf: options } },
      q1_custom: { type: 'string', title: 'Pick several (other)', description: 'Add your own answer' },
    },
  }
  const question = questionSchema.parse({ sessionId: 'opencode-session', message: 'Questions', requestedSchema: schema })

  it.each([
    {
      answers: [{ id: 'q0', selected: ['Option B'] }, { id: 'q1', selected: ['Option A'] }],
      content: { q0: 'b', q1: ['a'] },
    },
    {
      answers: [{ id: 'q0', selected: [], custom: 'Something else' }, { id: 'q1', selected: ['Option A'], custom: 'More detail' }],
      content: { q0_custom: 'Something else', q1: ['a'], q1_custom: 'More detail' },
    },
    {
      answers: [{ id: 'q0', selected: ['Option A'] }, { id: 'q1', selected: [], custom: 'Only text' }],
      content: { q0: 'a', q1_custom: 'Only text' },
    },
  ])('folds each _custom companion into its question', async ({ answers, content }) => {
    const ask = vi.fn<QuestionsFace['ask']>(async () => ({ answers }))
    const { agent } = createFakeAgent()
    const result = await askAcpQuestion({ ask }, agent, 'OpenCode', question, new AbortController().signal)

    expect(ask.mock.calls[0]?.[0].questions).toMatchObject([
      { id: 'q0', multiSelect: false, options: [{ label: 'Option A' }, { label: 'Option B' }] },
      { id: 'q1', multiSelect: true, options: [{ label: 'Option A' }, { label: 'Option B' }] },
    ])
    expect(result).toEqual({ action: 'accept', content })
  })

  it('preserves unrelated fields whose IDs end with _custom', async () => {
    const standalone = questionSchema.parse({ ...question, requestedSchema: {
      ...schema, properties: { ...schema.properties, q0_custom: {
        type: 'string', title: 'A separate field', description: 'An independent field',
      } },
    } })
    const ask = vi.fn<QuestionsFace['ask']>(async () => ({ answers: [] }))
    const { agent } = createFakeAgent()
    await askAcpQuestion({ ask }, agent, 'OpenCode', standalone, new AbortController().signal)

    expect(ask.mock.calls[0]?.[0].questions.map(item => item.id)).toEqual(['q0', 'q0_custom', 'q1'])
  })
})
