/**
 * Lightweight, zero-dependency semantic fallback cards for ACP tool views when
 * DSH's native `tool.call.toolview` does not match or throws inside ErrorBoundary.
 */
import type { AcpToolDetails } from '../../shared/tool-presentation'
import type { DisplayQuestionItem } from '../../shared/question-model'

export interface FallbackReactLike {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
}

const bodyStyle = {
  color: 'var(--dsw-alias-label-secondary, inherit)',
  fontSize: 13,
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
}

const codeStyle = {
  ...bodyStyle,
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
  fontSize: 12,
  margin: '4px 0 0',
}

const pillStyle = {
  fontSize: 11,
  padding: '1px 6px',
  borderRadius: 4,
  background: 'rgba(127,127,127,0.14)',
  marginInlineStart: 8,
}

function shortTaskId(taskId: string | undefined): string | undefined {
  if (taskId === undefined || taskId.trim() === '') return undefined
  const trimmed = taskId.trim()
  const slash = trimmed.lastIndexOf('/')
  return slash >= 0 && slash < trimmed.length - 1 ? trimmed.slice(slash + 1) : trimmed
}

function stepGlyph(status: string): string {
  switch (status) {
    case 'completed': return '✓'
    case 'in_progress': return '◐'
    case 'skipped': return '⊘'
    case 'failed': return '✗'
    default: return '○'
  }
}

export function renderTerminalFallback(
  React: FallbackReactLike,
  input: {
    readonly title: string
    readonly details?: AcpToolDetails
    readonly output: string
    readonly isError?: boolean
  },
): unknown {
  const h = React.createElement
  const cmd = input.details?.terminal?.command ?? input.title
  const cwd = input.details?.terminal?.cwd
  const exit = input.details?.terminal?.exitCode
  const signal = input.details?.terminal?.signal
  const bgTag = input.details?.task?.isBackgroundLaunch === true
    ? `bg: ${shortTaskId(input.details.task.taskId) ?? 'task'}`
    : undefined
  const statusLabel = signal !== undefined ? `signal ${signal}`
    : exit !== undefined ? `exit ${String(exit)}`
      : input.isError ? 'failed' : undefined

  const header = h(
    'span',
    { style: { fontWeight: 500, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 12 } },
    `$ ${cmd}`,
    cwd ? h('span', { style: { opacity: 0.7, marginInlineStart: 8 } }, cwd) : null,
    bgTag ? h('span', { style: pillStyle }, bgTag) : null,
    statusLabel ? h('span', { style: pillStyle }, statusLabel) : null,
  )

  if (input.output === '') {
    return h('div', { style: bodyStyle, 'data-acp-tool-fallback': 'terminal' }, header)
  }
  return h('details', { style: bodyStyle, 'data-acp-tool-fallback': 'terminal' },
    h('summary', { style: { cursor: 'pointer' } }, header),
    h('pre', { style: codeStyle }, input.output),
  )
}

export function renderDiffFallback(
  React: FallbackReactLike,
  input: {
    readonly title: string
    readonly details?: AcpToolDetails
    readonly output: string
  },
): unknown {
  const h = React.createElement
  const diffs = input.details?.diffs ?? []
  const fileLabel = diffs.length > 0 ? diffs.map(d => d.path).join(', ') : input.title
  const summary = h('summary', { style: { cursor: 'pointer', fontWeight: 500 } },
    diffs.length > 0 ? `${input.title} (${String(diffs.length)} file${diffs.length === 1 ? '' : 's'}: ${fileLabel})` : input.title,
  )
  if (diffs.length === 0 && input.output === '') {
    return h('div', { style: bodyStyle, 'data-acp-tool-fallback': 'diff' },
      h('span', { style: { fontWeight: 500 } }, input.title))
  }
  return h('details', { style: bodyStyle, 'data-acp-tool-fallback': 'diff' },
    summary,
    ...diffs.map((diff, index) => h('div', { key: diff.path + String(index), style: { marginTop: 6 } },
      h('div', { style: { fontSize: 12, fontWeight: 500 } }, diff.path),
      diff.oldText === null ? null : h('pre', { style: { ...codeStyle, opacity: 0.75 } }, `- ${diff.oldText}`),
      h('pre', { style: codeStyle }, `+ ${diff.newText}`),
    )),
    input.output === '' ? null : h('pre', { style: codeStyle }, input.output),
  )
}

export function renderReadFallback(
  React: FallbackReactLike,
  input: {
    readonly title: string
    readonly details?: AcpToolDetails
    readonly output: string
  },
): unknown {
  const h = React.createElement
  const path = input.details?.read?.path ?? input.details?.locations?.[0]?.path
  const headerText = path ? `${input.title} · ${path}` : input.title
  if (input.output === '') {
    return h('div', { style: bodyStyle, 'data-acp-tool-fallback': 'read' },
      h('span', { style: { fontWeight: 500 } }, headerText))
  }
  return h('details', { style: bodyStyle, 'data-acp-tool-fallback': 'read' },
    h('summary', { style: { cursor: 'pointer', fontWeight: 500 } }, headerText),
    h('pre', { style: codeStyle }, input.output),
  )
}

export function renderSearchFallback(
  React: FallbackReactLike,
  input: {
    readonly title: string
    readonly details?: AcpToolDetails
    readonly output: string
  },
): unknown {
  const h = React.createElement
  const search = input.details?.search
  const countText = search?.total !== undefined ? `${String(search.total)} matches` : undefined
  const header = h('span', { style: { fontWeight: 500 } },
    search?.pattern ? `${input.title}: ${search.pattern}` : input.title,
    countText ? h('span', { style: pillStyle }, countText) : null,
  )
  if (input.output === '' && (search?.paths?.length ?? 0) === 0) {
    return h('div', { style: bodyStyle, 'data-acp-tool-fallback': 'search' }, header)
  }
  return h('details', { style: bodyStyle, 'data-acp-tool-fallback': 'search' },
    h('summary', { style: { cursor: 'pointer' } }, header),
    search?.paths?.length ? h('pre', { style: codeStyle }, search.paths.join('\n')) : null,
    input.output === '' ? null : h('pre', { style: codeStyle }, input.output),
  )
}

export function renderWebFallback(
  React: FallbackReactLike,
  input: {
    readonly title: string
    readonly details?: AcpToolDetails
    readonly output: string
  },
): unknown {
  const h = React.createElement
  const web = input.details?.web
  const label = web?.url ? `${input.title} · ${web.url}`
    : web?.query ? `${input.title} · ${web.query}`
      : input.title
  if (input.output === '') {
    return h('div', { style: bodyStyle, 'data-acp-tool-fallback': 'web' },
      h('span', { style: { fontWeight: 500 } }, label))
  }
  return h('details', { style: bodyStyle, 'data-acp-tool-fallback': 'web' },
    h('summary', { style: { cursor: 'pointer', fontWeight: 500 } }, label),
    h('pre', { style: codeStyle }, input.output),
  )
}

export function renderQuestionFallback(
  React: FallbackReactLike,
  input: {
    readonly title: string
    readonly question?: { readonly message: string; readonly args: { readonly questions: readonly DisplayQuestionItem[] } }
    readonly status: string
  },
): unknown {
  const h = React.createElement
  return h('section', { style: { ...bodyStyle, padding: '6px 0' }, 'data-acp-question': true },
    h('strong', null, input.title),
    input.question === undefined ? null : h('div', null, input.question.message),
    input.question === undefined ? null : h('ul', { style: { margin: '4px 0', paddingInlineStart: 18 } },
      ...input.question.args.questions.filter(field => field.header !== undefined).map(field =>
        h('li', { key: field.id }, field.header,
          field.detail ? ` · ${field.detail}` : '',
          field.options?.length ? ` · ${field.options.map(choice => choice.label).join(' / ')}` : ''))),
    h('small', { role: 'status' }, input.status),
  )
}

export function renderPlanFallback(
  React: FallbackReactLike,
  input: {
    readonly title: string
    readonly details?: AcpToolDetails
    readonly output: string
  },
): unknown {
  const h = React.createElement
  const plan = input.details?.plan
  if (plan === undefined || plan.steps.length === 0) {
    return renderGenericFallback(React, {
      title: input.title,
      output: input.output,
    })
  }
  const active = plan.steps.find(step => step.status === 'in_progress')
    ?? plan.steps.find(step => step.status === 'failed')
    ?? plan.steps.find(step => step.status === 'pending')
  const skipped = plan.skipped ?? plan.steps.filter(step => step.status === 'skipped').length
  const failed = plan.failed ?? plan.steps.filter(step => step.status === 'failed').length
  const extraCounts: string[] = []
  if (failed > 0) extraCounts.push(`${String(failed)} failed`)
  if (skipped > 0) extraCounts.push(`${String(skipped)} skipped`)
  const baseCount = `Steps ${String(plan.completed)}/${String(plan.total)}`
  const count = extraCounts.length > 0 ? `${baseCount} (${extraCounts.join(', ')})` : baseCount
  const allFinished = plan.total > 0 && failed === 0 && (plan.completed + skipped) === plan.total
  const summaryText = active !== undefined
    ? `${count} · ${active.content}`
    : allFinished
      ? `${count} · done`
      : count
  return h('details', { style: bodyStyle, 'data-acp-tool-fallback': 'plan' },
    h('summary', { style: { cursor: 'pointer', fontWeight: 500 } }, summaryText),
    h('ul', { style: { margin: '6px 0 0', paddingInlineStart: 18, listStyle: 'none' } },
      ...plan.steps.map((step, index) => h('li', {
        key: `${step.content}-${String(index)}`,
        'data-status': step.status,
        style: {
          margin: '2px 0',
          opacity: step.status === 'skipped' ? 0.6 : step.status === 'completed' ? 0.8 : 1,
          textDecoration: step.status === 'skipped' ? 'line-through' : undefined,
        },
      }, `${stepGlyph(step.status)} ${step.content}`))),
  )
}

export function renderTaskFallback(
  React: FallbackReactLike,
  input: {
    readonly title: string
    readonly details?: AcpToolDetails
    readonly output: string
  },
): unknown {
  const h = React.createElement
  const task = input.details?.task
  const shortId = shortTaskId(task?.taskId)
  const label = task === undefined
    ? input.title
    : `Manage task · ${task.action}${shortId === undefined ? '' : ` ${shortId}`}`
  if (input.output === '') {
    return h('div', { style: bodyStyle, 'data-acp-tool-fallback': 'task' },
      h('span', { style: { fontWeight: 500 } }, label))
  }
  return h('details', { style: bodyStyle, 'data-acp-tool-fallback': 'task' },
    h('summary', { style: { cursor: 'pointer', fontWeight: 500 } }, label),
    h('pre', { style: codeStyle }, input.output),
  )
}

export function renderGenericFallback(
  React: FallbackReactLike,
  input: {
    readonly title: string
    readonly rawInput?: string
    readonly output: string
  },
): unknown {
  const h = React.createElement
  const primary = h('span', { style: { fontWeight: 500 } }, input.title)
  if ((input.rawInput === undefined || input.rawInput === '') && input.output === '') {
    return h('div', { style: bodyStyle }, primary)
  }
  return h('details', { style: bodyStyle, 'data-acp-tool-card': true },
    h('summary', { style: { cursor: 'pointer' } }, primary),
    input.rawInput === undefined || input.rawInput === '' ? null : h('pre', { style: bodyStyle }, input.rawInput),
    input.output === '' ? null : h('pre', { style: bodyStyle }, input.output),
  )
}
