/**
 * Kind-aware native DSH `tool.call.toolview` router with ErrorBoundary protection.
 *
 * Maps ACP tool calls & results onto DSH's native `bash`, `apply_patch`,
 * `edit`, `write`, `read`, `grep`, `glob`, `web_fetch`, `web_search`,
 * `ask_user_question`, or generic `DetailsRow`, preserving the exact `ToolArgs`
 * (`PartialArguments`) and `ToolCallBlock` wire contracts expected by DSH
 * `0.3.0-rc.1`. Guarantees graceful fallback to semantic lightweight cards
 * whenever a native slot entry is missing or throws.
 */
import type { ClientContextLike, SlotProps } from '../index'
import type { NativeSlotEntry } from '../host-compat/permission-slot-bridge'
import { renderWithErrorBoundary } from '../host-compat/error-boundary'
import type { ReactBoundaryRuntime } from '../host-compat/error-boundary'
import { parseDisplayQuestions } from '../../shared/question-model'
import {
  extractKindMetadata,
  extractPathFromTitle,
  inferLanguageFromPath,
  inferToolKind,
  safeParseJsonRecord,
} from '../../shared/tool-presentation'
import type { AcpToolDetails, AcpToolFileDiff, NormalizedAcpToolKind } from '../../shared/tool-presentation'
import {
  renderDiffFallback,
  renderGenericFallback,
  renderPlanFallback,
  renderQuestionFallback,
  renderReadFallback,
  renderSearchFallback,
  renderTaskFallback,
  renderTerminalFallback,
  renderWebFallback,
} from './fallback-cards'

export interface ToolCardBlock {
  name?: string
  phase?: string
  argsRaw?: string
  args?: Record<string, unknown>
  call?: { name?: string; argsRaw?: string; args?: Record<string, unknown> }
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

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : undefined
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

/**
 * Full DSH `ToolArgs` (`PartialArguments`) adapter over a materialized JSON
 * object. DSH's `toolRowModel`, `argumentSummary`, `patchSummary`, `BashRow`,
 * `FileMutationRow`, `ReadRow`, `SearchRow`, `WebRow`, and `DetailsRow` all
 * read arguments through this interface (`text`, `textPrefix`, `complete`,
 * `has`, `stringLength`, `stringExceeds`, `value`, `keys`, `closed`).
 */
export function createArgsView(obj: Record<string, unknown>): Record<string, unknown> {
  const keys = Object.keys(obj)
  const has = (k: string): boolean => Object.hasOwn(obj, k) && obj[k] !== undefined
  const text = (k: string): string | undefined => (has(k) && typeof obj[k] === 'string' ? obj[k] as string : undefined)
  const value = (k: string): unknown => (has(k) && typeof obj[k] !== 'string' ? obj[k] : undefined)
  return {
    isSealed: true,
    invalid: false,
    closed: () => true,
    keys: () => keys,
    has,
    complete: has,
    text,
    textPrefix: (k: string, maxLength: number): string | undefined => {
      const str = text(k)
      return str === undefined ? undefined : str.slice(0, Math.max(0, Math.floor(maxLength)))
    },
    stringLength: (k: string): number | undefined => {
      const str = text(k)
      return str === undefined ? undefined : str.length
    },
    stringExceeds: (k: string, maxLength: number): boolean => {
      const str = text(k)
      return str !== undefined && str.length > Math.max(0, Math.floor(maxLength))
    },
    value,
  }
}

function adaptBlock(
  block: ToolCardBlock,
  toolName: string,
  argsObj: Record<string, unknown>,
  extra?: {
    readonly content?: readonly { type: string; text?: string }[]
    readonly meta?: unknown
  },
): ToolCardBlock {
  const argsRaw = JSON.stringify(argsObj)
  const argsView = createArgsView(argsObj)
  const contentProp = extra?.content === undefined ? {} : { content: extra.content }
  const metaProp = extra?.meta === undefined ? {} : { meta: extra.meta }
  if (block.kind === 'tool-result') {
    return {
      ...block,
      ...contentProp,
      ...metaProp,
      args: argsView,
      call: {
        ...block.call,
        name: toolName,
        argsRaw,
      },
    }
  }
  return {
    ...block,
    ...contentProp,
    ...metaProp,
    name: toolName,
    argsRaw,
    args: argsView,
  }
}

/** Synthesize a valid `dsh-fs-patch` header so `FileMutationRow` renders file links for multi-file diffs. */
function synthesizeApplyPatchInput(diffs: readonly AcpToolFileDiff[]): string {
  const lines = ['*** Begin Patch']
  for (const diff of diffs) {
    if (diff.oldText === null) {
      lines.push(`*** Add File: ${diff.path}`)
      const first = diff.newText.split(/\r?\n/u)[0] ?? ''
      lines.push(`+${first}`)
    } else {
      lines.push(`*** Update File: ${diff.path}`)
      lines.push('@@')
      const oldFirst = diff.oldText.split(/\r?\n/u)[0] ?? ''
      const newFirst = diff.newText.split(/\r?\n/u)[0] ?? ''
      if (oldFirst !== '') lines.push(`-${oldFirst}`)
      lines.push(`+${newFirst}`)
    }
  }
  lines.push('*** End Patch')
  return lines.join('\n')
}

function extractDetails(
  title: string,
  kind: NormalizedAcpToolKind,
  rawInput: unknown,
  visibleOutput: string,
  existing?: AcpToolDetails,
): AcpToolDetails {
  const extracted = extractKindMetadata({
    kind,
    title,
    rawInput,
    ...(visibleOutput === '' ? {} : { text: visibleOutput }),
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
    ...(existing?.plan !== undefined ? { plan: existing.plan } : extracted.plan !== undefined ? { plan: extracted.plan } : {}),
    ...(existing?.task !== undefined ? { task: existing.task } : extracted.task !== undefined ? { task: extracted.task } : {}),
  }
}

function resolveGenericRoute(
  ctx: ClientContextLike,
  block: ToolCardBlock,
  input: unknown,
): { readonly key: string; readonly entry: NativeSlotEntry; readonly toolName: string; readonly viewBlock: ToolCardBlock } | undefined {
  const genericEntry = findFirstNativeEntry(ctx, GENERIC_PROBE_KEYS)
  if (genericEntry === undefined) return undefined
  const inputBody = parse(input) ?? (typeof input === 'string' && input !== '' ? { input } : undefined)
  if (inputBody !== undefined) {
    return { key: 'generic', entry: genericEntry, toolName: '', viewBlock: adaptBlock(block, '', inputBody) }
  }
  const safeArgs = block.args !== undefined && typeof (block.args as { text?: unknown }).text === 'function'
    ? block.args
    : createArgsView({})
  const viewBlock: ToolCardBlock = block.kind === 'tool-result'
    ? { ...block, args: safeArgs, call: { ...block.call, name: '' } }
    : { ...block, name: '', args: safeArgs }
  return { key: 'generic', entry: genericEntry, toolName: '', viewBlock }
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
    const command = (details.terminal?.command ?? name).trim()
    if (bashEntry !== undefined && command !== '') {
      const description = (details.terminal?.description?.trim() ? details.terminal.description : name).trim() || command
      const argsObj: Record<string, unknown> = {
        command,
        description,
        ...(details.terminal?.cwd === undefined ? {} : { workdir: details.terminal.cwd }),
      }
      let formattedOutput = visibleOutput
      if (details.terminal?.exitCode !== undefined && !/\[exit code:\s*-?\d+\]/u.test(formattedOutput)) {
        formattedOutput += `${formattedOutput === '' ? '' : '\n'}[exit code: ${String(details.terminal.exitCode)}]`
      } else if (details.terminal?.signal !== undefined && !/\[killed by signal:/u.test(formattedOutput)) {
        formattedOutput += `${formattedOutput === '' ? '' : '\n'}[killed by signal: ${details.terminal.signal}]`
      }
      const includeContent = (!block.isError && block.kind === 'tool-result') || formattedOutput !== ''
      const viewBlock = adaptBlock(block, 'bash', argsObj, {
        ...(includeContent ? { content: [{ type: 'text', text: formattedOutput }] } : {}),
        ...(details.terminal?.cwd === undefined ? {} : { meta: { ...existingMeta, cwd: details.terminal.cwd } }),
      })
      return { key: 'bash', entry: bashEntry, toolName: 'bash', viewBlock }
    }
    return resolveGenericRoute(ctx, block, input)
  }

  if (kind === 'edit' || kind === 'delete' || kind === 'move') {
    const diffs = details.diffs
    if (diffs !== undefined && diffs.length > 0) {
      if (diffs.length === 1) {
        const only = diffs[0]!
        if (only.oldText === null) {
          const writeEntry = nativeEntry(ctx, 'write')
          if (writeEntry !== undefined) {
            const argsObj = { file_path: only.path, content: only.newText }
            const viewBlock = adaptBlock(block, 'write', argsObj, {
              meta: { ...existingMeta, path: only.path, diffs: [{ path: only.path, oldText: only.oldText, newText: only.newText }] },
            })
            return { key: 'write', entry: writeEntry, toolName: 'write', viewBlock }
          }
        } else {
          const editEntry = nativeEntry(ctx, 'edit')
          if (editEntry !== undefined) {
            const argsObj = { file_path: only.path, old_string: only.oldText, new_string: only.newText }
            const viewBlock = adaptBlock(block, 'edit', argsObj, {
              meta: { ...existingMeta, path: only.path, diffs: [{ path: only.path, oldText: only.oldText, newText: only.newText }] },
            })
            return { key: 'edit', entry: editEntry, toolName: 'edit', viewBlock }
          }
        }
      }
      const patchEntry = nativeEntry(ctx, 'apply_patch')
      if (patchEntry !== undefined) {
        const argsObj = { input: synthesizeApplyPatchInput(diffs) }
        const viewBlock = adaptBlock(block, 'apply_patch', argsObj, {
          meta: { ...existingMeta, diffs: diffs.map(d => ({ path: d.path, oldText: d.oldText, newText: d.newText })) },
        })
        return { key: 'apply_patch', entry: patchEntry, toolName: 'apply_patch', viewBlock }
      }
    }
    const parsedIn = safeParseJsonRecord(input)
    const filePath = (typeof parsedIn?.['file_path'] === 'string' && parsedIn['file_path'].trim() !== '' ? parsedIn['file_path'] : undefined)
      ?? (typeof parsedIn?.['filePath'] === 'string' && parsedIn['filePath'].trim() !== '' ? parsedIn['filePath'] : undefined)
      ?? (typeof parsedIn?.['path'] === 'string' && parsedIn['path'].trim() !== '' ? parsedIn['path'] : undefined)
      ?? details.locations?.[0]?.path
      ?? extractPathFromTitle(name)
    if (filePath !== undefined) {
      if (typeof parsedIn?.['old_string'] === 'string' && typeof parsedIn['new_string'] === 'string') {
        const editEntry = nativeEntry(ctx, 'edit')
        if (editEntry !== undefined) {
          const argsObj = { file_path: filePath, old_string: parsedIn['old_string'], new_string: parsedIn['new_string'] }
          return { key: 'edit', entry: editEntry, toolName: 'edit', viewBlock: adaptBlock(block, 'edit', argsObj) }
        }
      }
      if (typeof parsedIn?.['content'] === 'string') {
        const writeEntry = nativeEntry(ctx, 'write')
        if (writeEntry !== undefined) {
          const argsObj = { file_path: filePath, content: parsedIn['content'] }
          return { key: 'write', entry: writeEntry, toolName: 'write', viewBlock: adaptBlock(block, 'write', argsObj) }
        }
      }
      const editEntry = nativeEntry(ctx, 'edit')
      if (editEntry !== undefined) {
        const argsObj = { file_path: filePath }
        return { key: 'edit', entry: editEntry, toolName: 'edit', viewBlock: adaptBlock(block, 'edit', argsObj) }
      }
    }
    return resolveGenericRoute(ctx, block, input)
  }

  if (kind === 'read') {
    const readEntry = nativeEntry(ctx, 'read')
    const filePath = details.read?.path ?? details.locations?.[0]?.path ?? extractPathFromTitle(name)
    if (readEntry !== undefined && filePath !== undefined) {
      const offset = positiveInt(details.read?.offset)
      const limit = positiveInt(details.read?.limit)
      const argsObj: Record<string, unknown> = {
        file_path: filePath,
        ...(offset === undefined ? {} : { offset }),
        ...(limit === undefined ? {} : { limit }),
      }
      if (block.kind === 'tool-result' && visibleOutput !== '') {
        const lineOffset = offset ?? 1
        const split = visibleOutput.split(/\r?\n/u)
        const lines = split.map((text, index) => ({ number: lineOffset + index, text }))
        const lang = details.read?.lang ?? inferLanguageFromPath(filePath)
        const wrappedText = `<path>${filePath}</path>\n<type>file</type>\n<content>\n${visibleOutput}\n</content>`
        const viewBlock = adaptBlock(block, 'read', argsObj, {
          content: [{ type: 'text', text: wrappedText }],
          meta: {
            ...existingMeta,
            path: filePath,
            offset: lineOffset,
            lines,
            totalLines: lineOffset + lines.length - 1,
            ...(lang === undefined ? {} : { lang }),
          },
        })
        return { key: 'read', entry: readEntry, toolName: 'read', viewBlock }
      }
      return { key: 'read', entry: readEntry, toolName: 'read', viewBlock: adaptBlock(block, 'read', argsObj) }
    }
    return resolveGenericRoute(ctx, block, input)
  }

  if (kind === 'search') {
    const pattern = (details.search?.pattern ?? name).trim()
    const path = details.search?.path?.trim()
    if (details.search?.shape === 'paths' && details.search.paths !== undefined) {
      const globEntry = nativeEntry(ctx, 'glob')
      if (globEntry !== undefined && pattern !== '') {
        const argsObj: Record<string, unknown> = {
          pattern,
          ...(path === undefined || path === '' ? {} : { path }),
        }
        const viewBlock = adaptBlock(block, 'glob', argsObj, {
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
    if (pattern !== '') {
      const preferGlob = details.search?.shape === 'paths'
      const primaryKey = preferGlob ? 'glob' : 'grep'
      const secondaryKey = preferGlob ? 'grep' : 'glob'
      const entry = nativeEntry(ctx, primaryKey) ?? nativeEntry(ctx, secondaryKey)
      if (entry !== undefined) {
        const key = entry.options.key === 'glob' ? 'glob' : 'grep'
        const argsObj: Record<string, unknown> = {
          pattern,
          ...(path === undefined || path === '' ? {} : { path }),
        }
        return { key, entry, toolName: key, viewBlock: adaptBlock(block, key, argsObj) }
      }
    }
    return resolveGenericRoute(ctx, block, input)
  }

  if (kind === 'fetch') {
    if (details.web?.mode === 'fetch' && details.web.url !== undefined) {
      const fetchEntry = nativeEntry(ctx, 'web_fetch')
      if (fetchEntry !== undefined) {
        const argsObj = { url: details.web.url }
        const viewBlock = adaptBlock(block, 'web_fetch', argsObj, block.kind === 'tool-result'
          ? {
            meta: {
              ...existingMeta,
              url: details.web.url,
              statusCode: details.web.statusCode ?? 200,
              truncated: false,
            },
          }
          : undefined)
        return { key: 'web_fetch', entry: fetchEntry, toolName: 'web_fetch', viewBlock }
      }
    }
    if (details.web?.mode === 'search' && details.web.query !== undefined && details.web.query.trim() !== '') {
      const searchEntry = nativeEntry(ctx, 'web_search')
      if (searchEntry !== undefined) {
        const argsObj = { queries: [details.web.query.trim()] }
        return { key: 'web_search', entry: searchEntry, toolName: 'web_search', viewBlock: adaptBlock(block, 'web_search', argsObj) }
      }
    }
    return resolveGenericRoute(ctx, block, input)
  }

  if (kind === 'plan') {
    const plan = details.plan
    if (plan !== undefined && plan.steps.length > 0) {
      const fitsNativeTodo = plan.steps.every(
        step => step.status === 'pending' || step.status === 'in_progress' || step.status === 'completed',
      )
      if (fitsNativeTodo) {
        const todoEntry = nativeEntry(ctx, 'todo_write')
        if (todoEntry !== undefined) {
          const argsObj = {
            todos: plan.steps.map(step => ({ content: step.content, status: step.status })),
          }
          return {
            key: 'todo_write',
            entry: todoEntry,
            toolName: 'todo_write',
            viewBlock: adaptBlock(block, 'todo_write', argsObj),
          }
        }
      }
      // Render our compact 5-state checklist card instead of dumping raw JSON into DetailsRow.
      return undefined
    }
    return resolveGenericRoute(ctx, block, input)
  }

  if (details.task !== undefined && details.task.isBackgroundLaunch !== true) {
    return undefined
  }

  if (kind === 'question') {
    const askEntry = nativeEntry(ctx, 'ask_user_question')
    const questionEntry = askEntry ?? findFirstNativeEntry(ctx, GENERIC_PROBE_KEYS)
    if (questionEntry === undefined) return undefined
    const isAsk = questionEntry === askEntry
    const toolName = isAsk ? 'ask_user_question' : ''
    const question = parseDisplayQuestions(input)
    const inputBody = question?.args ?? parse(input) ?? (typeof input === 'string' && input !== '' ? { input } : {})
    const label = (k: string, fb: string) => props.t?.(k) ?? fb
    const verdict = visibleOutput === 'accept' ? label('acpQuestionAnswered', 'Answered')
      : visibleOutput === 'decline' ? label('acpQuestionDeclined', 'Declined')
        : visibleOutput === 'cancel' ? label('acpQuestionClosed', 'Closed') : visibleOutput
    const contentOverride = verdict !== visibleOutput ? { content: [{ type: 'text', text: verdict }] } : undefined
    return {
      key: isAsk ? 'ask_user_question' : 'generic',
      entry: questionEntry,
      toolName,
      viewBlock: adaptBlock(block, toolName, inputBody, contentOverride),
    }
  }

  return resolveGenericRoute(ctx, block, input)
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
    const details = extractDetails(name, kind, input, visibleOutput, rawMetaDetails)
    const parsedQuestion = kind === 'question' ? parseDisplayQuestions(input) : undefined

    const renderFallback = (): unknown => {
      if (kind === 'plan') {
        return renderPlanFallback(React, { title: name, details, output: visibleOutput })
      }
      if (details.task !== undefined && details.task.isBackgroundLaunch !== true) {
        return renderTaskFallback(React, { title: name, details, output: visibleOutput })
      }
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
      const resetKey = `${props.callId ?? name}:${routed.key}:${block.kind ?? 'running'}`
      return renderWithErrorBoundary(React, routed.entry.component, nativeProps, renderFallback, resetKey)
    }

    return renderFallback()
  }
}
