/**
 * Shared kind-aware tool presentation vocabulary & pure extractors.
 *
 * Used by both Host (`ToolCallTracker`, `acp_tool.presentCall/presentResult`,
 * `PermissionBridge`) and Client (`tool.call.toolview` kind router) so that
 * live rendering, history replay, and approval summaries share one canonical
 * interpretation of ACP tool payloads.
 *
 * Zero Node dependencies (browser-safe).
 */

import type { CanonicalPlanStep } from './plan-model'
import { extractPlanStepsFromTool, summarizePlanSteps } from './plan-model'

export type NormalizedAcpToolKind =
  | 'execute'
  | 'edit'
  | 'delete'
  | 'move'
  | 'read'
  | 'search'
  | 'fetch'
  | 'question'
  | 'think'
  | 'switch_mode'
  | 'plan'
  | 'other'

export type DshToolCallKind =
  | 'read'
  | 'edit'
  | 'delete'
  | 'move'
  | 'search'
  | 'execute'
  | 'fetch'
  | 'other'

export interface AcpToolLocation {
  readonly path: string
  readonly line?: number
}

export interface AcpToolFileDiff {
  readonly path: string
  readonly oldText: string | null
  readonly newText: string
}

export interface AcpToolTerminalMeta {
  readonly command?: string
  readonly description?: string
  readonly cwd?: string
  readonly exitCode?: number
  readonly signal?: string
}

export interface AcpToolReadMeta {
  readonly path?: string
  readonly offset?: number
  readonly limit?: number
  readonly lang?: string
}

export interface AcpToolSearchMeta {
  readonly shape: 'matches' | 'paths'
  readonly pattern?: string
  readonly path?: string
  readonly paths?: readonly string[]
  readonly truncated?: boolean
  readonly total?: number
}

export interface AcpToolWebMeta {
  readonly mode: 'fetch' | 'search'
  readonly url?: string
  readonly query?: string
  readonly statusCode?: number
}

export interface AcpToolPlanMeta {
  readonly completed: number
  readonly total: number
  readonly skipped?: number
  readonly failed?: number
  readonly steps: readonly CanonicalPlanStep[]
}

export interface AcpToolTaskMeta {
  readonly action: string
  readonly taskId?: string
  readonly isBackgroundLaunch?: boolean
}

/** Durable structured presentation details attached to `tool/result.meta.acp`. */
export interface AcpToolDetails {
  readonly title: string
  readonly kind?: string
  readonly rawInput?: string
  readonly locations?: readonly AcpToolLocation[]
  readonly diffs?: readonly AcpToolFileDiff[]
  readonly terminal?: AcpToolTerminalMeta
  readonly read?: AcpToolReadMeta
  readonly search?: AcpToolSearchMeta
  readonly web?: AcpToolWebMeta
  readonly plan?: AcpToolPlanMeta
  readonly task?: AcpToolTaskMeta
}

const KNOWN_ACP_KINDS = new Set<string>([
  'execute',
  'edit',
  'delete',
  'move',
  'read',
  'search',
  'fetch',
  'question',
  'think',
  'switch_mode',
  'plan',
  'other',
])

const DSH_TOOL_KINDS = new Set<DshToolCallKind>([
  'read',
  'edit',
  'delete',
  'move',
  'search',
  'execute',
  'fetch',
  'other',
])

const EXT_TO_LANG: Readonly<Record<string, string>> = Object.freeze({
  ts: 'ts',
  tsx: 'tsx',
  mts: 'ts',
  cts: 'ts',
  js: 'js',
  jsx: 'jsx',
  mjs: 'js',
  cjs: 'js',
  json: 'json',
  md: 'markdown',
  py: 'python',
  rs: 'rust',
  go: 'go',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  yml: 'yaml',
  yaml: 'yaml',
  toml: 'toml',
  css: 'css',
  scss: 'scss',
  html: 'html',
  xml: 'xml',
  sql: 'sql',
  java: 'java',
  kt: 'kotlin',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  hpp: 'cpp',
  rb: 'ruby',
  php: 'php',
  swift: 'swift',
})

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function safeParseJsonRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed.startsWith('{')) return undefined
    try {
      return asRecord(JSON.parse(trimmed))
    } catch {
      return undefined
    }
  }
  return asRecord(value)
}

/** Normalize a raw ACP kind string into a known canonical kind. */
export function normalizeAcpToolKind(kind: string | undefined): NormalizedAcpToolKind | undefined {
  if (kind === undefined) return undefined
  const lower = kind.trim().toLowerCase()
  if (KNOWN_ACP_KINDS.has(lower)) return lower as NormalizedAcpToolKind
  switch (lower) {
    case 'bash':
    case 'shell':
    case 'terminal':
    case 'command':
    case 'run':
    case 'exec':
      return 'execute'
    case 'write':
    case 'patch':
    case 'apply_patch':
    case 'replace':
    case 'modify':
      return 'edit'
    case 'remove':
    case 'rm':
      return 'delete'
    case 'rename':
    case 'mv':
      return 'move'
    case 'view':
    case 'open':
    case 'read_file':
      return 'read'
    case 'grep':
    case 'glob':
    case 'find':
    case 'list':
    case 'ripgrep':
      return 'search'
    case 'web':
    case 'web_fetch':
    case 'web_search':
    case 'http':
    case 'browse':
      return 'fetch'
    default:
      return undefined
  }
}

/** Map normalized ACP tool kind onto DSH's official `ToolCallKind`. */
export function mapAcpKindToDshKind(kind: string | undefined): DshToolCallKind {
  const normalized = normalizeAcpToolKind(kind)
  if (normalized !== undefined && DSH_TOOL_KINDS.has(normalized as DshToolCallKind)) {
    return normalized as DshToolCallKind
  }
  return 'other'
}

/** Heuristic kind inference when a backend omits `kind` or sends generic `other`. */
export function inferToolKind(input: {
  readonly kind?: string
  readonly title?: string
  readonly rawInput?: unknown
  readonly hasDiffs?: boolean
}): NormalizedAcpToolKind {
  const explicit = normalizeAcpToolKind(input.kind)
  if (explicit !== undefined && explicit !== 'other') return explicit
  if (input.hasDiffs === true) return 'edit'

  if (input.title !== undefined && /(?:^|[:./])(?:update_steps|todo_?write|update_plan)$/i.test(input.title.trim())) {
    return 'plan'
  }

  const parsed = safeParseJsonRecord(input.rawInput)
  if (parsed !== undefined) {
    if (
      asString(parsed['command']) !== undefined
      || asString(parsed['cmd']) !== undefined
      || asString(parsed['CommandLine']) !== undefined
      || Array.isArray(parsed['argv'])
    ) {
      return 'execute'
    }
    if (
      parsed['DurationSeconds'] !== undefined
      || parsed['CronExpression'] !== undefined
      || parsed['durationSeconds'] !== undefined
      || parsed['cronExpression'] !== undefined
    ) {
      return explicit ?? 'other'
    }
    if (
      (asString(parsed['old_string']) !== undefined && typeof parsed['new_string'] === 'string')
      || (asString(parsed['oldText']) !== undefined && typeof parsed['newText'] === 'string')
      || asString(parsed['patch']) !== undefined
      || asString(parsed['diff']) !== undefined
      || (asString(parsed['file_path']) !== undefined && typeof parsed['content'] === 'string')
    ) {
      return 'edit'
    }
    if (asString(parsed['url']) !== undefined || asString(parsed['uri']) !== undefined) {
      if (asString(parsed['url'])?.startsWith('http')) return 'fetch'
    }
    if (asString(parsed['pattern']) !== undefined || asString(parsed['glob']) !== undefined || asString(parsed['query']) !== undefined) {
      if (asString(parsed['query']) !== undefined && /\b(web|search|internet|google|bing)\b/i.test(input.title ?? '')) {
        return 'fetch'
      }
      return 'search'
    }
    if (asString(parsed['file_path']) !== undefined || asString(parsed['filePath']) !== undefined || asString(parsed['path']) !== undefined) {
      const titleLower = (input.title ?? '').toLowerCase()
      if (/\b(delete|remove|rm)\b/.test(titleLower)) return 'delete'
      if (/\b(move|rename|mv)\b/.test(titleLower)) return 'move'
      if (/\b(write|edit|patch|create|update|modify)\b/.test(titleLower)) return 'edit'
      if (/\b(list|ls|find|glob|search|grep)\b/.test(titleLower)) return 'search'
      return 'read'
    }
  }

  const title = (input.title ?? '').trim()
  if (title !== '') {
    if (/^(?:run|exec|execute)\s+(?:schedule|timer|cron|workflow|subagent|agent|question|task)\b/i.test(title)) {
      return explicit ?? 'other'
    }
    if (/^(run|exec|execute|bash|shell|terminal)\b/i.test(title) || /^`[^`]+`$/.test(title)) return 'execute'
    if (/^(edit|write|patch|apply_patch|modify|create file|update file)\b/i.test(title)) return 'edit'
    if (/^(delete|remove)\b/i.test(title)) return 'delete'
    if (/^(move|rename)\b/i.test(title)) return 'move'
    if (/^(read|view|open|inspect file)\b/i.test(title)) return 'read'
    if (/^(grep|glob|search|find|list files?)\b/i.test(title)) return 'search'
    if (/^(fetch|web_?fetch|web_?search|browse|http)\b/i.test(title)) return 'fetch'
  }

  return explicit ?? 'other'
}

export function extractPathFromTitle(title: string | undefined): string | undefined {
  if (title === undefined) return undefined
  const match = /^(?:file|read|view|open|edit|write|modify|update|delete|create)\s+[`"']?([^\s`"']+)[`"']?$/iu.exec(title.trim())
  const candidate = match?.[1]
  if (candidate === undefined) return undefined
  if (candidate.includes('/') || candidate.includes('\\') || /\.[a-z0-9]{1,10}$/iu.test(candidate)) {
    return candidate
  }
  return undefined
}

export function inferLanguageFromPath(path: string | undefined): string | undefined {
  if (path === undefined) return undefined
  const base = path.split(/[\\/]/u).pop() ?? path
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot === base.length - 1) return undefined
  const ext = base.slice(dot + 1).toLowerCase()
  return EXT_TO_LANG[ext]
}

/** Extract bounded `FileLocation[]` from ACP `locations` and/or parsed `rawInput`. */
export function extractToolLocations(
  rawLocations: unknown,
  parsedInput: Record<string, unknown> | undefined,
  diffs?: readonly AcpToolFileDiff[],
  maxItems = 16,
): AcpToolLocation[] | undefined {
  const result: AcpToolLocation[] = []
  const seen = new Set<string>()
  const push = (path: string | undefined, line?: number) => {
    if (path === undefined || result.length >= maxItems) return
    const key = `${path}:${line ?? ''}`
    if (seen.has(key)) return
    seen.add(key)
    result.push(line !== undefined && Number.isInteger(line) && line >= 1 ? { path, line } : { path })
  }

  if (Array.isArray(rawLocations)) {
    for (const item of rawLocations) {
      const rec = asRecord(item)
      if (rec === undefined) continue
      push(asString(rec['path']), asNumber(rec['line']))
    }
  }
  if (diffs !== undefined) {
    for (const diff of diffs) push(diff.path)
  }
  if (parsedInput !== undefined) {
    const path = asString(parsedInput['file_path'])
      ?? asString(parsedInput['filePath'])
      ?? asString(parsedInput['path'])
      ?? asString(parsedInput['target_file'])
      ?? asString(parsedInput['filename'])
    const line = asNumber(parsedInput['line']) ?? asNumber(parsedInput['offset']) ?? asNumber(parsedInput['start_line'])
    push(path, line)
  }
  return result.length > 0 ? result : undefined
}

const BG_TASK_LAUNCH_RE = /Tool is running as a background task with task id:\s*([^\s\r\n]+)/i
const MANAGE_TASK_TITLE_RE = /(?:^|[:./])manage_task$/i

function extractTaskMetadata(
  title: string,
  parsedIn: Record<string, unknown> | undefined,
  text: string | undefined,
): AcpToolTaskMeta | undefined {
  if (MANAGE_TASK_TITLE_RE.test(title.trim())) {
    const action = asString(parsedIn?.['Action']) ?? asString(parsedIn?.['action']) ?? 'manage'
    const taskId = asString(parsedIn?.['TaskId']) ?? asString(parsedIn?.['taskId'])
    return {
      action: action.toLowerCase(),
      ...(taskId === undefined ? {} : { taskId }),
    }
  }
  if (text !== undefined) {
    const match = BG_TASK_LAUNCH_RE.exec(text)
    if (match?.[1] !== undefined) {
      return {
        action: 'background',
        taskId: match[1].trim(),
        isBackgroundLaunch: true,
      }
    }
  }
  return undefined
}

/** Extract structured metadata matching the normalized kind from parsed `rawInput` & `rawOutput`. */
export function extractKindMetadata(input: {
  readonly kind: NormalizedAcpToolKind
  readonly title: string
  readonly rawInput?: unknown
  readonly rawOutput?: unknown
  readonly text?: string
  readonly locations?: readonly AcpToolLocation[]
  readonly diffs?: readonly AcpToolFileDiff[]
}): Pick<AcpToolDetails, 'terminal' | 'read' | 'search' | 'web' | 'diffs' | 'plan' | 'task'> {
  const parsedIn = safeParseJsonRecord(input.rawInput)
  const parsedOut = safeParseJsonRecord(input.rawOutput)
  const task = extractTaskMetadata(input.title, parsedIn, input.text)

  if (input.kind === 'plan') {
    const steps = extractPlanStepsFromTool({
      title: input.title,
      rawInput: input.rawInput,
      ...(input.text === undefined ? {} : { text: input.text }),
    })
    if (steps !== undefined && steps.length > 0) {
      const summary = summarizePlanSteps(steps)
      return {
        plan: {
          completed: summary.completed,
          total: summary.total,
          ...(summary.skipped === 0 ? {} : { skipped: summary.skipped }),
          ...(summary.failed === 0 ? {} : { failed: summary.failed }),
          steps: summary.steps,
        },
        ...(task === undefined ? {} : { task }),
      }
    }
  }

  if (input.kind === 'execute') {
    const argv = Array.isArray(parsedIn?.['argv'])
      ? parsedIn['argv'].filter((part): part is string => typeof part === 'string').join(' ')
      : undefined
    const command = asString(parsedIn?.['command'])
      ?? asString(parsedIn?.['cmd'])
      ?? asString(parsedIn?.['CommandLine'])
      ?? (argv && argv.trim() !== '' ? argv : undefined)
      ?? stripCommandPrefix(input.title)
    const cwd = asString(parsedIn?.['cwd']) ?? asString(parsedIn?.['workdir'])
    const description = asString(parsedIn?.['description']) ?? asString(parsedIn?.['toolSummary'])
    const exitCode = asNumber(parsedOut?.['exitCode']) ?? asNumber(parsedOut?.['exit_code']) ?? asNumber(parsedOut?.['code'])
    const signal = asString(parsedOut?.['signal'])
    if (command !== undefined || cwd !== undefined || exitCode !== undefined || signal !== undefined) {
      return {
        terminal: {
          ...(command === undefined ? {} : { command }),
          ...(description === undefined ? {} : { description }),
          ...(cwd === undefined ? {} : { cwd }),
          ...(exitCode === undefined ? {} : { exitCode }),
          ...(signal === undefined ? {} : { signal }),
        },
        ...(task === undefined ? {} : { task }),
      }
    }
  }

  if (input.kind === 'edit' || input.kind === 'delete' || input.kind === 'move') {
    if (input.diffs !== undefined && input.diffs.length > 0) {
      return { diffs: input.diffs }
    }
    const path = asString(parsedIn?.['file_path'])
      ?? asString(parsedIn?.['filePath'])
      ?? asString(parsedIn?.['path'])
      ?? input.locations?.[0]?.path
    if (path !== undefined) {
      const oldStr = typeof parsedIn?.['old_string'] === 'string'
        ? parsedIn['old_string']
        : typeof parsedIn?.['oldText'] === 'string'
          ? parsedIn['oldText']
          : null
      const newStr = typeof parsedIn?.['new_string'] === 'string'
        ? parsedIn['new_string']
        : typeof parsedIn?.['newText'] === 'string'
          ? parsedIn['newText']
          : typeof parsedIn?.['content'] === 'string'
            ? parsedIn['content']
            : undefined
      if (newStr !== undefined) {
        return { diffs: [{ path, oldText: oldStr, newText: newStr }] }
      }
    }
  }

  if (input.kind === 'read') {
    const path = asString(parsedIn?.['file_path'])
      ?? asString(parsedIn?.['filePath'])
      ?? asString(parsedIn?.['path'])
      ?? input.locations?.[0]?.path
      ?? extractPathFromTitle(input.title)
    const offset = asNumber(parsedIn?.['offset']) ?? asNumber(parsedIn?.['start_line']) ?? input.locations?.[0]?.line
    const limit = asNumber(parsedIn?.['limit'])
    const lang = inferLanguageFromPath(path)
    if (path !== undefined) {
      return {
        read: {
          path,
          ...(offset === undefined ? {} : { offset }),
          ...(limit === undefined ? {} : { limit }),
          ...(lang === undefined ? {} : { lang }),
        },
      }
    }
  }

  if (input.kind === 'search') {
    const pattern = asString(parsedIn?.['pattern'])
      ?? asString(parsedIn?.['query'])
      ?? asString(parsedIn?.['glob'])
      ?? asString(parsedIn?.['regex'])
    const path = asString(parsedIn?.['path']) ?? asString(parsedIn?.['dir']) ?? input.locations?.[0]?.path
    const isGlob = asString(parsedIn?.['glob']) !== undefined
      || /\b(glob|list|find\s+files?)\b/i.test(input.title)
    if (pattern !== undefined || path !== undefined) {
      return {
        search: {
          shape: isGlob ? 'paths' : 'matches',
          ...(pattern === undefined ? {} : { pattern }),
          ...(path === undefined ? {} : { path }),
        },
      }
    }
  }

  if (input.kind === 'fetch') {
    const url = asString(parsedIn?.['url']) ?? asString(parsedIn?.['uri'])
    const query = asString(parsedIn?.['query']) ?? asString(parsedIn?.['q'])
    const statusCode = asNumber(parsedOut?.['statusCode']) ?? asNumber(parsedOut?.['status'])
    if (url !== undefined || query !== undefined) {
      return {
        web: {
          mode: url !== undefined ? 'fetch' : 'search',
          ...(url === undefined ? {} : { url }),
          ...(query === undefined ? {} : { query }),
          ...(statusCode === undefined ? {} : { statusCode }),
        },
      }
    }
  }

  return task === undefined ? {} : { task }
}

function stripCommandPrefix(title: string): string | undefined {
  const trimmed = title.trim()
  if (trimmed === '') return undefined
  const stripped = trimmed.replace(/^(?:run|execute|exec|bash|shell)\s*[:：]?\s*/i, '').trim()
  if (stripped.startsWith('`') && stripped.endsWith('`') && stripped.length > 2) {
    return stripped.slice(1, -1).trim()
  }
  return stripped || undefined
}

/** Format human-readable bilingual permission summary from ACP request fields. */
export function formatPermissionSummary(input: {
  readonly backendLabel: string
  readonly title: string
  readonly kind?: string
  readonly description?: string
  readonly rawInput?: unknown
}): { readonly en: string; readonly zh: string } {
  const kind = inferToolKind({ kind: input.kind, title: input.title, rawInput: input.rawInput ?? input.description })
  const meta = extractKindMetadata({
    kind,
    title: input.title,
    rawInput: input.rawInput ?? input.description,
  })

  if (kind === 'execute' && meta.terminal?.command !== undefined) {
    const cmd = truncateText(meta.terminal.command, 260)
    const cwdSuffix = meta.terminal.cwd ? ` (${meta.terminal.cwd})` : ''
    return {
      en: `${input.backendLabel} wants to run command${cwdSuffix}:\n${cmd}`,
      zh: `${input.backendLabel} 请求执行命令${cwdSuffix}：\n${cmd}`,
    }
  }

  if ((kind === 'edit' || kind === 'delete' || kind === 'move') && meta.diffs?.[0]?.path !== undefined) {
    const target = meta.diffs.map(d => d.path).join(', ')
    const verbEn = kind === 'delete' ? 'delete' : kind === 'move' ? 'move' : 'edit'
    const verbZh = kind === 'delete' ? '删除' : kind === 'move' ? '移动' : '修改'
    return {
      en: `${input.backendLabel} wants to ${verbEn}: ${target}`,
      zh: `${input.backendLabel} 请求${verbZh}文件：${target}`,
    }
  }

  const parsed = safeParseJsonRecord(input.rawInput ?? input.description)
  const targetPath = asString(parsed?.['file_path']) ?? asString(parsed?.['filePath']) ?? asString(parsed?.['path'])
  if (targetPath !== undefined) {
    const verbEn = kind === 'read' ? 'read' : kind === 'delete' ? 'delete' : kind === 'edit' ? 'edit' : 'access'
    const verbZh = kind === 'read' ? '读取' : kind === 'delete' ? '删除' : kind === 'edit' ? '修改' : '访问'
    return {
      en: `${input.backendLabel} wants to ${verbEn}: ${targetPath}`,
      zh: `${input.backendLabel} 请求${verbZh}：${targetPath}`,
    }
  }

  if (kind === 'fetch' && meta.web?.url !== undefined) {
    return {
      en: `${input.backendLabel} wants to fetch: ${meta.web.url}`,
      zh: `${input.backendLabel} 请求访问网址：${meta.web.url}`,
    }
  }

  const detail = input.description && input.description !== input.title
    ? `\n${truncateText(input.description, 400)}`
    : ''
  return {
    en: `${input.backendLabel}: ${input.title}${detail}`,
    zh: `${input.backendLabel}：${input.title}${detail}`,
  }
}

function truncateText(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}…`
}
