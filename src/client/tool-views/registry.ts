/**
 * Kind-aware native DSH `tool.call.toolview` router with ErrorBoundary protection.
 *
 * Maps ACP tool calls & results onto DSH's native `bash`, `apply_patch`,
 * `edit`, `write`, `read`, `glob`, `web_fetch`, `ask_user_question`, or generic
 * rows, and guarantees graceful fallback to semantic lightweight cards whenever
 * a native slot entry is missing or throws.
 */
import type { ClientContextLike, SlotProps } from '../index'
import type { NativeSlotEntry } from '../host-compat/permission-slot-bridge'
import { renderWithErrorBoundary } from '../host-compat/error-boundary'
import type { ReactBoundaryRuntime } from '../host-compat/error-boundary'
import { parseDisplayQuestions } from '../../shared/question-model'
import {
  extractKindMetadata,
  inferLanguageFromPath,
  inferToolKind,
  safeParseJsonRecord,
} from '../../shared/tool-presentation'
import type { AcpToolDetails, NormalizedAcpToolKind } from '../../shared/tool-presentation'
import {
  renderDiffFallback,
  renderGenericFallback,
  renderQuestionFallback,
  renderReadFallback,
  renderSearchFallback,
  renderTerminalFallback,
  renderWebFallback,
} from './fallback-cards'

export interface ToolCardBlock {
  argsRaw?: string
  args?: Record<string, unknown>
  call?: { argsRaw?: string; args?: Record<string, unknown> }
  kind?: string
  content?: readonly { type: string; text?: string }[]
  isError?: boolean
  meta?: unknown
}

export interface ToolCardProps extends SlotProps {
  callId?: string
  block?: ToolCardBlock
}

interface ReactToolViewRuntime extends ReactBoundaryRuntime {
  useSyncExternalStore<T>(subscribe: (notify: () => void) => () => void, snapshot: () => T): T
}

const TOOL_VIEW_SLOT = 'tool.call.toolview'
const GENERIC_PROBE_KEYS = ['get_goal', 'create_goal', 'lsp', 'session_search'] as const
const noSubscribe = () => () => {}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function parse(text: unknown): Record<string, unknown> | undefined {
  if (typeof text !== 'string') return undefined
  try { return record(JSON.parse(text)) } catch { return undefined }
}

function nativeEntry(ctx: ClientContextLike, key: string): NativeSlotEntry | undefined {
  return ctx.slots.entries?.(TOOL_VIEW_SLOT).find(entry =>
    entry.options.key === key && entry.locale === 'conversation' && entry.children === undefined && entry.store === undefined)
}

function findFirstNativeEntry(ctx: ClientContextLike, keys: readonly string[]): NativeSlotEntry | undefined {
  for (const key of keys) {
    const found = nativeEntry(ctx, key)
    if (found !== undefined) return found
  }
  return undefined
}

function createArgsView(obj: Record<string, unknown>): Record<string, unknown> {
  return {
    has: (k: string) => Object.hasOwn(obj, k) && obj[k] !== undefined,
    complete: (k: string) => Object.hasOwn(obj, k) && obj[k] !== undefined,
    stringLength: (k: string) => (typeof obj[k] === 'string' ? (obj[k] as string).length : 0),
  }
}

function withArguments(
  block: ToolCardBlock,
  argsRaw: string,
  extra?: {
    readonly argsObj?: Record<string, unknown>
    readonly content?: readonly { type: string; text?: string }[]
    readonly meta?: unknown
  },
): ToolCardBlock {
  const argsView = extra?.argsObj === undefined ? undefined : createArgsView(extra.argsObj)
  const contentProp = extra?.content === undefined ? {} : { content: extra.content }
  const metaProp = extra?.meta === undefined ? {} : { meta: extra.meta }
  if (block.kind === 'tool-result') {
    return {
      ...block,
      ...contentProp,
      ...metaProp,
      call: { ...block.call, argsRaw, ...(argsView === undefined ? {} : { args: argsView }) },
    }
  }
  return {
    ...block,
    ...contentProp,
    ...metaProp,
    argsRaw,
    ...(argsView === undefined ? {} : { args: argsView }),
  }
}

function extractDetails(
  block: ToolCardBlock,
  title: string,
  kind: NormalizedAcpToolKind,
  rawInput: unknown,
  existing?: AcpToolDetails,
): AcpToolDetails {
  const extracted = extractKindMetadata({
    kind,
    title,
    rawInput,
    diffs: existing?.diffs,
    locations: existing?.locations,
  })
  return {
    title,
    kind,
    ...(existing?.rawInput !== undefined ? { rawInput: existing.rawInput } : typeof rawInput === 'string' ? { rawInput } : {}),
    ...(existing?.locations !== undefined ? { locations: existing.locations } : {}),
    ...(existing?.diffs !== undefined ? { diffs: existing.diffs } : extracted.diffs !== undefined ? { diffs: extracted.diffs } : {}),
    ...(existing?.terminal !== undefined ? { terminal: existing.terminal } : extracted.terminal !== undefined ? { terminal: extracted.terminal } : {}),
    ...(existing?.read !== undefined ? { read: existing.read } : extracted.read !== undefined ? { read: extracted.read } : {}),
    ...(existing?.search !== undefined ? { search: existing.search } : extracted.search !== undefined ? { search: extracted.search } : {}),
    ...(existing?.web !== undefined ? { web: existing.web } : extracted.web !== undefined ? { web: extracted.web } : {}),
  }
}

function resolveNativeRoute(
  ctx: ClientContextLike,
  props: ToolCardProps,
  block: ToolCardBlock,
  kind: NormalizedAcpToolKind,
  name: string,
  input: unknown,
  visibleOutput: string,
  details: AcpToolDetails,
): { readonly key: string; readonly entry: NativeSlotEntry; readonly toolName: string; readonly viewBlock: ToolCardBlock } | undefined {
  const existingMeta = record(block.meta) ?? {}

  if (kind === 'execute') {
    const bashEntry = nativeEntry(ctx, 'bash')
    const command = details.terminal?.command ?? name
    if (bashEntry !== undefined && command.trim() !== '') {
      const description = details.terminal?.description?.trim() ? details.terminal.description : name
      const argsObj = {
        command,
        description: description.trim() !== '' ? description : command,
        ...(details.terminal?.cwd === undefined ? {} : { workdir: details.terminal.cwd }),
      }
      let formattedOutput = visibleOutput
      if (details.terminal?.exitCode !== undefined && !/\[exit code:\s*-?\d+\]/u.test(formattedOutput)) {
        formattedOutput += `${formattedOutput === '' ? '' : '\n'}[exit code: ${String(details.terminal.exitCode)}]`
      } else if (details.terminal?.signal !== undefined && !/\[killed by signal:/u.test(formattedOutput)) {
        formattedOutput += `${formattedOutput === '' ? '' : '\n'}[killed by signal: ${details.terminal.signal}]`
      }
      const viewBlock = withArguments(block, JSON.stringify(argsObj), {
        argsObj,
        ...(formattedOutput === '' && (block.content?.length ?? 0) === 0 ? {} : { content: [{ type: 'text', text: formattedOutput }] }),
        ...(details.terminal?.cwd === undefined ? {} : { meta: { ...existingMeta, cwd: details.terminal.cwd } }),
      })
      return { key: 'bash', entry: bashEntry, toolName: 'bash', viewBlock }
    }
    return undefined
  }

  if (kind === 'edit' || kind === 'delete' || kind === 'move') {
    const diffs = details.diffs
    if (diffs !== undefined && diffs.length > 0) {
      const patchEntry = nativeEntry(ctx, 'apply_patch')
      if (patchEntry !== undefined) {
        const argsObj = { patch: '' }
        const viewBlock = withArguments(block, JSON.stringify(argsObj), {
          argsObj,
          meta: { ...existingMeta, diffs: diffs.map(d => ({ path: d.path, oldText: d.oldText, newText: d.newText })) },
        })
        return { key: 'apply_patch', entry: patchEntry, toolName: 'apply_patch', viewBlock }
      }
    }
    const parsedIn = safeParseJsonRecord(input)
    if (parsedIn !== undefined) {
      const filePath = typeof parsedIn['file_path'] === 'string' ? parsedIn['file_path'] : typeof parsedIn['path'] === 'string' ? parsedIn['path'] : undefined
      if (filePath !== undefined && typeof parsedIn['old_string'] === 'string' && typeof parsedIn['new_string'] === 'string') {
        const editEntry = nativeEntry(ctx, 'edit')
        if (editEntry !== undefined) {
          const argsObj = { file_path: filePath, old_string: parsedIn['old_string'], new_string: parsedIn['new_string'] }
          return { key: 'edit', entry: editEntry, toolName: 'edit', viewBlock: withArguments(block, JSON.stringify(argsObj), { argsObj }) }
        }
      }
      if (filePath !== undefined && typeof parsedIn['content'] === 'string') {
        const writeEntry = nativeEntry(ctx, 'write')
        if (writeEntry !== undefined) {
          const argsObj = { file_path: filePath, content: parsedIn['content'] }
          return { key: 'write', entry: writeEntry, toolName: 'write', viewBlock: withArguments(block, JSON.stringify(argsObj), { argsObj }) }
        }
      }
    }
    return undefined
  }

  if (kind === 'read') {
    const readEntry = nativeEntry(ctx, 'read')
    const filePath = details.read?.path ?? details.locations?.[0]?.path
    if (readEntry !== undefined && block.kind === 'tool-result' && filePath !== undefined && visibleOutput !== '') {
      const offset = Math.max(1, details.read?.offset ?? 1)
      const split = visibleOutput.split(/\r?\n/u)
      const lines = split.map((text, index) => ({ number: offset + index, text }))
      const lang = details.read?.lang ?? inferLanguageFromPath(filePath)
      const argsObj = {
        file_path: filePath,
        ...(details.read?.offset === undefined ? {} : { offset: details.read.offset }),
        ...(details.read?.limit === undefined ? {} : { limit: details.read.limit }),
      }
      const wrappedText = `<path>${filePath}</path>\n<type>file</type>\n<content>\n${visibleOutput}\n</content>`
      const viewBlock = withArguments(block, JSON.stringify(argsObj), {
        argsObj,
        content: [{ type: 'text', text: wrappedText }],
        meta: {
          ...existingMeta,
          path: filePath,
          offset,
          lines,
          totalLines: offset + lines.length - 1,
          ...(lang === undefined ? {} : { lang }),
        },
      })
      return { key: 'read', entry: readEntry, toolName: 'read', viewBlock }
    }
    return undefined
  }

  if (kind === 'search') {
    if (details.search?.shape === 'paths' && details.search.paths !== undefined) {
      const globEntry = nativeEntry(ctx, 'glob')
      if (globEntry !== undefined) {
        const argsObj = {
          pattern: details.search.pattern ?? name,
          ...(details.search.path === undefined ? {} : { path: details.search.path }),
        }
        const viewBlock = withArguments(block, JSON.stringify(argsObj), {
          argsObj,
          meta: {
            ...existingMeta,
            shape: 'paths',
            paths: [...details.search.paths],
            truncated: details.search.truncated === true,
            total: details.search.total ?? details.search.paths.length,
          },
        })
        return { key: 'glob', entry: globEntry, toolName: 'glob', viewBlock }
      }
    }
    return undefined
  }

  if (kind === 'fetch') {
    if (details.web?.mode === 'fetch' && details.web.url !== undefined) {
      const fetchEntry = nativeEntry(ctx, 'web_fetch')
      if (fetchEntry !== undefined) {
        const argsObj = { url: details.web.url }
        const viewBlock = withArguments(block, JSON.stringify(argsObj), {
          argsObj,
          meta: {
            ...existingMeta,
            url: details.web.url,
            statusCode: details.web.statusCode ?? 200,
            truncated: false,
          },
        })
        return { key: 'web_fetch', entry: fetchEntry, toolName: 'web_fetch', viewBlock }
      }
    }
    return undefined
  }

  if (kind === 'question') {
    const questionEntry = nativeEntry(ctx, 'ask_user_question') ?? findFirstNativeEntry(ctx, GENERIC_PROBE_KEYS)
    if (questionEntry === undefined) return undefined
    const question = parseDisplayQuestions(input)
    const inputBody = question?.args ?? parse(input) ?? (typeof input === 'string' && input !== '' ? { input } : undefined)
    const viewBlock = inputBody === undefined ? block : withArguments(block, JSON.stringify(inputBody))
    const label = (k: string, fb: string) => props.t?.(k) ?? fb
    const verdict = visibleOutput === 'accept' ? label('acpQuestionAnswered', 'Answered')
      : visibleOutput === 'decline' ? label('acpQuestionDeclined', 'Declined')
        : visibleOutput === 'cancel' ? label('acpQuestionClosed', 'Closed') : visibleOutput
    const content = verdict !== visibleOutput ? [{ type: 'text', text: verdict }] : viewBlock.content
    return {
      key: questionEntry === nativeEntry(ctx, 'ask_user_question') ? 'ask_user_question' : 'generic',
      entry: questionEntry,
      toolName: questionEntry.options.key === 'ask_user_question' ? 'ask_user_question' : '',
      viewBlock: { ...viewBlock, content },
    }
  }

  // Generic / other / think / switch_mode
  const genericEntry = findFirstNativeEntry(ctx, GENERIC_PROBE_KEYS)
  if (genericEntry !== undefined) {
    const inputBody = parse(input) ?? (typeof input === 'string' && input !== '' ? { input } : undefined)
    const viewBlock = inputBody === undefined ? block : withArguments(block, JSON.stringify(inputBody))
    return { key: 'generic', entry: genericEntry, toolName: '', viewBlock }
  }
  return undefined
}

export function createKindAwareToolCard(React: ReactToolViewRuntime, ctx: ClientContextLike) {
  const subscribe = ctx.slots.subscribe === undefined
    ? noSubscribe
    : (notify: () => void) => ctx.slots.subscribe!(TOOL_VIEW_SLOT, notify)
  const slotRevision = () => {
    const list = ctx.slots.entries?.(TOOL_VIEW_SLOT) ?? []
    return list.map(entry => entry.options.key ?? '').join(',')
  }

  return function AcpToolCard(props: ToolCardProps): unknown {
    const { block, t } = props
    React.useSyncExternalStore(subscribe, slotRevision)
    if (block === undefined) return null

    const label = (key: string, fallback: string): string => t?.(key) ?? fallback
    const call = parse(block.call?.argsRaw ?? block.argsRaw)
    const output = (block.content ?? []).flatMap(part => (part.type === 'text' && typeof part.text === 'string' ? [part.text] : []))
    const visibleOutput = output.join('\n')
    const rawMetaDetails = record(record(block.meta)?.['acp']) as AcpToolDetails | undefined
    const input = rawMetaDetails?.rawInput ?? call?.['input']
    const titleVal = rawMetaDetails?.title ?? call?.['title']
    const name = typeof titleVal === 'string' && titleVal.trim() !== '' ? titleVal : label('acpToolTitle', 'ACP operation')
    const rawKind = typeof rawMetaDetails?.kind === 'string'
      ? rawMetaDetails.kind
      : typeof call?.['kind'] === 'string' ? call['kind'] : undefined

    const kind = inferToolKind({
      kind: rawKind,
      title: name,
      rawInput: input,
      hasDiffs: (rawMetaDetails?.diffs?.length ?? 0) > 0,
    })
    const details = extractDetails(block, name, kind, input, rawMetaDetails)
    const parsedQuestion = kind === 'question' ? parseDisplayQuestions(input) : undefined

    const renderFallback = (): unknown => {
      switch (kind) {
        case 'execute':
          return renderTerminalFallback(React, { title: name, details, output: visibleOutput, isError: block.isError })
        case 'edit':
        case 'delete':
        case 'move':
          return renderDiffFallback(React, { title: name, details, output: visibleOutput })
        case 'read':
          return renderReadFallback(React, { title: name, details, output: visibleOutput })
        case 'search':
          return renderSearchFallback(React, { title: name, details, output: visibleOutput })
        case 'fetch':
          return renderWebFallback(React, { title: name, details, output: visibleOutput })
        case 'question': {
          const status = visibleOutput === 'accept' ? label('acpQuestionAnswered', 'Answered')
            : visibleOutput === 'decline' ? label('acpQuestionDeclined', 'Declined')
              : block.kind === 'tool-result' ? label('acpQuestionClosed', 'Closed') : label('acpQuestionPending', 'Waiting for an answer')
          return renderQuestionFallback(React, { title: name, question: parsedQuestion, status })
        }
        default:
          return renderGenericFallback(React, {
            title: name,
            rawInput: typeof input === 'string' ? input : undefined,
            output: visibleOutput,
          })
      }
    }

    const routed = resolveNativeRoute(ctx, props, block, kind, name, input, visibleOutput, details)
    const nativeLocale = routed?.entry.locale === undefined ? undefined : ctx.locale.bind?.(routed.entry.locale)
    if (routed !== undefined && nativeLocale !== undefined) {
      const nativeProps: Record<string, unknown> = {
        ...props,
        ...routed.entry.inject?.(props.sessionId),
        toolName: routed.toolName,
        block: routed.viewBlock,
        t: (key: string, params?: Record<string, string | number>) => {
          if (key === 'tool.title.generic' || key === 'ask.rowTitle') return name
          if (key === 'ask.waiting' && parsedQuestion !== undefined) return parsedQuestion.message
          return nativeLocale(key, params)
        },
      }
      return renderWithErrorBoundary(React, routed.entry.component, nativeProps, renderFallback, props.callId ?? name)
    }

    return renderFallback()
  }
}
