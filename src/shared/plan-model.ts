/**
 * Canonical cross-backend plan / checklist model shared by Host and Web Client.
 *
 * Pure module with zero Node.js dependencies. Normalizes native ACP `plan`
 * updates as well as tool-based checklist updates from Antigravity
 * (`update_steps`), Claude Code (`TodoWrite`), OpenCode (`todowrite`), and
 * Codex (`update_plan`).
 */
export type CanonicalPlanStepStatus =
  | 'pending'
  | 'in_progress'
  | 'completed'
  | 'skipped'
  | 'failed'

export interface CanonicalPlanStep {
  readonly content: string
  readonly status: CanonicalPlanStepStatus
  readonly priority?: string
}

export interface PlanSummaryMeta {
  readonly steps: readonly CanonicalPlanStep[]
  readonly completed: number
  readonly inProgress: number
  readonly skipped: number
  readonly failed: number
  readonly total: number
  readonly allFinished: boolean
}

export const MAX_PLAN_STEPS = 24

const ANTIGRAVITY_STEPS_TOOL_RE = /(?:^|[:./])update_steps$/i
const TODO_WRITE_TOOL_RE = /(?:^|[:./])(?:todo_?write|update_plan)$/i
const MARKDOWN_CHECKLIST_LINE_RE = /^\s*[-*•]\s+(?:\[([ xX/!\-✓✔✗✕])\]|([☑✓✔◐▶⏳☐⊘✗✕]))\s+(.+)$/u

/** Normalize vendor-specific step statuses (`done`, `running`, `omitted`, …) into 5 canonical states. */
export function normalizePlanStepStatus(raw: unknown): CanonicalPlanStepStatus {
  if (typeof raw !== 'string') return 'pending'
  switch (raw.trim().toLowerCase()) {
    case 'completed':
    case 'done':
    case 'complete':
    case 'finished':
      return 'completed'
    case 'in_progress':
    case 'in-progress':
    case 'in progress':
    case 'running':
    case 'active':
    case 'ongoing':
      return 'in_progress'
    case 'skipped':
    case 'omitted':
    case 'cancelled':
    case 'canceled':
      return 'skipped'
    case 'failed':
    case 'error':
    case 'errored':
      return 'failed'
    default:
      return 'pending'
  }
}

/** Normalize an array of raw plan/todo/step objects into canonical steps. */
export function normalizePlanEntries(raw: readonly unknown[]): readonly CanonicalPlanStep[] {
  const steps: CanonicalPlanStep[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const rec = item as Record<string, unknown>
    const content = firstNonEmptyString(rec['content'], rec['title'], rec['step'], rec['text'], rec['subject'])
    if (content === undefined) continue
    const status = normalizePlanStepStatus(rec['status'])
    const priority = typeof rec['priority'] === 'string' && rec['priority'].trim() !== ''
      ? rec['priority'].trim()
      : undefined
    steps.push({
      content,
      status,
      ...(priority === undefined ? {} : { priority }),
    })
    if (steps.length >= MAX_PLAN_STEPS) break
  }
  return steps
}

/** Summarize canonical steps for dock headers, compact cards, and auto-hide logic. */
export function summarizePlanSteps(steps: readonly CanonicalPlanStep[]): PlanSummaryMeta {
  let completed = 0
  let inProgress = 0
  let skipped = 0
  let failed = 0
  for (const step of steps) {
    switch (step.status) {
      case 'completed':
        completed += 1
        break
      case 'in_progress':
        inProgress += 1
        break
      case 'skipped':
        skipped += 1
        break
      case 'failed':
        failed += 1
        break
      case 'pending':
        break
    }
  }
  const total = steps.length
  const allFinished = total > 0 && steps.every(step => step.status === 'completed' || step.status === 'skipped')
  return { steps, completed, inProgress, skipped, failed, total, allFinished }
}

/** Parse a `rawInput` value (object or JSON string) into a record. */
function parseRawInputRecord(rawInput: unknown): Record<string, unknown> | undefined {
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim()
    if (!trimmed.startsWith('{')) return undefined
    try {
      const parsed: unknown = JSON.parse(trimmed)
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : undefined
    } catch {
      return undefined
    }
  }
  if (typeof rawInput === 'object' && rawInput !== null && !Array.isArray(rawInput)) {
    return rawInput as Record<string, unknown>
  }
  return undefined
}

/** Parse Markdown checklist fallback emitted by `agy`'s `formatUpdateStepsMarkdown`. */
export function parseMarkdownPlanSteps(text: string | undefined): readonly CanonicalPlanStep[] {
  if (text === undefined || text.trim() === '') return []
  const steps: CanonicalPlanStep[] = []
  for (const line of text.split(/\r?\n/u)) {
    const match = MARKDOWN_CHECKLIST_LINE_RE.exec(line)
    if (match === null) continue
    const marker = match[1] ?? match[2] ?? ' '
    const content = (match[3] ?? '').trim()
    if (content === '') continue
    steps.push({ content, status: statusFromChecklistMarker(marker) })
    if (steps.length >= MAX_PLAN_STEPS) break
  }
  return steps
}

function statusFromChecklistMarker(marker: string): CanonicalPlanStepStatus {
  switch (marker) {
    case 'x':
    case 'X':
    case '✓':
    case '✔':
    case '☑':
      return 'completed'
    case '/':
    case '◐':
    case '▶':
    case '⏳':
      return 'in_progress'
    case '-':
    case '⊘':
      return 'skipped'
    case '!':
    case '✗':
    case '✕':
      return 'failed'
    default:
      return 'pending'
  }
}

/** Extract steps from Antigravity's `update_steps` tool call (JSON `rawInput` first, Markdown output fallback). */
export function extractAntigravitySteps(input: {
  readonly title: string
  readonly rawInput?: unknown
  readonly text?: string
}): readonly CanonicalPlanStep[] | undefined {
  if (!ANTIGRAVITY_STEPS_TOOL_RE.test(input.title.trim())) return undefined
  const record = parseRawInputRecord(input.rawInput)
  if (record !== undefined && Array.isArray(record['steps'])) {
    const steps = normalizePlanEntries(record['steps'])
    if (steps.length > 0) return steps
  }
  const fromMarkdown = parseMarkdownPlanSteps(input.text)
  return fromMarkdown.length > 0 ? fromMarkdown : undefined
}

/** Extract steps from `TodoWrite` / `todowrite` / `todo_write` / `update_plan` tool calls. */
export function extractTodoWriteSteps(input: {
  readonly title: string
  readonly rawInput?: unknown
}): readonly CanonicalPlanStep[] | undefined {
  if (!TODO_WRITE_TOOL_RE.test(input.title.trim())) return undefined
  const record = parseRawInputRecord(input.rawInput)
  if (record === undefined) return undefined
  const list = Array.isArray(record['todos'])
    ? record['todos']
    : Array.isArray(record['plan'])
      ? record['plan']
      : Array.isArray(record['steps'])
        ? record['steps']
        : undefined
  if (list === undefined) return undefined
  const steps = normalizePlanEntries(list)
  return steps.length > 0 ? steps : undefined
}

/** Generic checklist extractor used by `tool-presentation` for both Host and Client rendering. */
export function extractPlanStepsFromTool(input: {
  readonly title: string
  readonly rawInput?: unknown
  readonly text?: string
}): readonly CanonicalPlanStep[] | undefined {
  return extractAntigravitySteps(input) ?? extractTodoWriteSteps(input)
}

function firstNonEmptyString(...values: readonly unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed !== '') return trimmed
    }
  }
  return undefined
}
