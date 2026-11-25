import type { ClientContextLike, SlotProps } from './index'
import type { NativeSlotEntry } from './composer'
import { choiceNotes, isCodexOtherChoice } from '../acp/question-fields'

interface CardProps extends SlotProps {
  block?: {
    argsRaw?: string
    call?: { argsRaw?: string }
    kind?: string
    content?: readonly { type: string; text?: string }[]
    isError?: boolean
    meta?: unknown
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function parse(text: unknown): Record<string, unknown> | undefined {
  if (typeof text !== 'string') return undefined
  try { return record(JSON.parse(text)) } catch { return undefined }
}

const bodyStyle = { color: 'var(--dsw-alias-label-secondary, inherit)', fontSize: 13, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }

const TOOL_VIEW_SLOT = 'tool.call.toolview'
const noSubscribe = () => () => {}

function nativeEntry(ctx: ClientContextLike, key: string): NativeSlotEntry | undefined {
  return ctx.slots.entries?.(TOOL_VIEW_SLOT).find(entry =>
    entry.options.key === key && entry.locale === 'conversation' && entry.children === undefined && entry.store === undefined)
}

function withArguments(block: NonNullable<CardProps['block']>, argsRaw: string) {
  if (block.kind === 'tool-result') return { ...block, call: { ...block.call, argsRaw } }
  return { ...block, argsRaw }
}

interface DisplayQuestion {
  id: string
  question: string
  header?: string
  detail?: string
  options?: { label: string; description?: string }[]
  multi_select?: boolean
}

function questionArguments(input: unknown): { message: string; args: { questions: DisplayQuestion[] } } | undefined {
  const question = parse(input)
  const message = typeof question?.message === 'string' ? question.message : undefined
  if (message === undefined) return undefined
  const schema = record(question?.requestedSchema)
  const fields = record(schema?.properties) ?? {}
  const notes = choiceNotes(fields, Array.isArray(schema?.required) ? schema.required : [])
  const noteIds = new Set([...notes.values()].map(note => note.id))
  const questions = Object.entries(fields).filter(([id]) => !noteIds.has(id)).map(([id, field], index) => {
    const value = record(field) ?? {}
    const options = record(value.items) ?? value
    const union = options.oneOf ?? options.anyOf
    const title = typeof value.title === 'string' ? value.title : id
    const choices = Array.isArray(union) ? union.flatMap(item => {
      const choice = record(item)
      if (typeof choice?.title !== 'string'
        || (notes.get(id)?.customChoiceValue !== undefined && isCodexOtherChoice(choice.const, choice.description))) return []
      return [{ label: choice.title, description: typeof choice.description === 'string' ? choice.description : undefined }]
    })
      : Array.isArray(options.enum) ? options.enum.map((item, i) => ({
        label: Array.isArray(options.enumNames) && typeof options.enumNames[i] === 'string' ? options.enumNames[i] : String(item),
      })) : []
    return {
      id, header: title, question: index === 0 ? message : title,
      detail: [index === 0 ? title : undefined, value.description].filter(value => typeof value === 'string').join('\n\n'),
      options: choices, multi_select: value.type === 'array',
    }
  })
  return { message, args: { questions: questions.length > 0 ? questions : [{ id: 'confirmation', question: message }] } }
}

export function createToolCard(
  React: {
    createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
    useSyncExternalStore<T>(subscribe: (notify: () => void) => () => void, snapshot: () => T): T
  },
  ctx: ClientContextLike,
) {
  const h = React.createElement
  const subscribe = ctx.slots.subscribe === undefined ? noSubscribe : (notify: () => void) => ctx.slots.subscribe!(TOOL_VIEW_SLOT, notify)
  const readDetails = () => nativeEntry(ctx, 'get_goal')
  const readQuestion = () => nativeEntry(ctx, 'ask_user_question')
  return function AcpToolCard(props: CardProps): unknown {
    const { block, t } = props
    const nativeDetails = React.useSyncExternalStore(subscribe, readDetails)
    const nativeQuestion = React.useSyncExternalStore(subscribe, readQuestion)
    if (block === undefined) return null
    const label = (key: string, fallback: string): string => t?.(key) ?? fallback
    const call = parse(block.call?.argsRaw ?? block.argsRaw)
    const output = (block.content ?? []).flatMap(part => part.type === 'text' && typeof part.text === 'string' ? [part.text] : [])
    const details = record(record(block.meta)?.acp)
    const visibleOutput = output.join('\n')
    const input = details?.rawInput ?? call?.input
    const title = details?.title ?? call?.title
    const name = typeof title === 'string' && title.trim() !== '' ? title : label('acpToolTitle', 'ACP operation')
    const isQuestion = (details?.kind ?? call?.kind) === 'question'
    const question = isQuestion ? questionArguments(input) : undefined
    const native = isQuestion ? nativeQuestion ?? nativeDetails : nativeDetails
    const nativeLocale = native?.locale === undefined ? undefined : ctx.locale.bind?.(native.locale)
    if (native !== undefined && nativeLocale !== undefined) {
      const inputBody = question?.args ?? parse(input) ?? (typeof input === 'string' && input !== '' ? { input } : undefined)
      const viewBlock = inputBody === undefined ? block : withArguments(block, JSON.stringify(inputBody))
      const verdict = visibleOutput === 'accept' ? label('acpQuestionAnswered', 'Answered')
        : visibleOutput === 'decline' ? label('acpQuestionDeclined', 'Declined')
          : visibleOutput === 'cancel' ? label('acpQuestionClosed', 'Closed') : visibleOutput
      const content = isQuestion && verdict !== visibleOutput ? [{ type: 'text', text: verdict }] : viewBlock.content
      return h(native.component, {
        ...props,
        ...native.inject?.(props.sessionId),
        // The empty display name removes the generic wire-name prefix. The
        // slot dispatch, call ID, and recorded tool name stay on the real call.
        toolName: native === nativeQuestion ? 'ask_user_question' : '',
        block: { ...viewBlock, content },
        t: (key: string, params?: Record<string, string | number>) => {
          if (key === 'tool.title.generic' || key === 'ask.rowTitle') return name
          if (key === 'ask.waiting' && question !== undefined) return question.message
          return nativeLocale(key, params)
        },
      })
    }
    if (isQuestion) {
      const status = visibleOutput === 'accept' ? label('acpQuestionAnswered', 'Answered')
        : visibleOutput === 'decline' ? label('acpQuestionDeclined', 'Declined')
          : block.kind === 'tool-result' ? label('acpQuestionClosed', 'Closed') : label('acpQuestionPending', 'Waiting for an answer')
      return h('section', { style: { ...bodyStyle, padding: '6px 0' }, 'data-acp-question': true },
        h('strong', null, name),
        question === undefined ? null : h('div', null, question.message),
        question === undefined ? null : h('ul', { style: { margin: '4px 0', paddingInlineStart: 18 } },
          ...question.args.questions.filter(field => field.header !== undefined).map(field =>
            h('li', { key: field.id }, field.header,
              field.detail ? ' · ' + field.detail : '',
              field.options?.length ? ' · ' + field.options.map(choice => choice.label).join(' / ') : ''))),
        h('small', { role: 'status' }, status),
      )
    }
    const readableInput = typeof input === 'string' ? input : ''
    const primary = h('span', { style: { fontWeight: 500 } }, name)
    if (readableInput === '' && visibleOutput === '') return h('div', { style: bodyStyle }, primary)
    return h('details', { style: bodyStyle, 'data-acp-tool-card': true },
      h('summary', { style: { cursor: 'pointer' } }, primary),
      readableInput === '' ? null : h('pre', { style: bodyStyle }, readableInput),
      visibleOutput === '' ? null : h('pre', { style: bodyStyle }, visibleOutput),
    )
  }
}
