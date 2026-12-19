import { describe, expect, it } from 'vitest'
import {
  extractAntigravitySteps,
  extractPlanStepsFromTool,
  extractTodoWriteSteps,
  normalizePlanEntries,
  normalizePlanStepStatus,
  parseMarkdownPlanSteps,
  summarizePlanSteps,
} from '../../src/shared/plan-model'
import { extractKindMetadata, inferToolKind, mapAcpKindToDshKind } from '../../src/shared/tool-presentation'

describe('canonical cross-backend plan model', () => {
  it('normalizes vendor statuses into 5 canonical states and computes auto-hide summary', () => {
    expect(normalizePlanStepStatus('done')).toBe('completed')
    expect(normalizePlanStepStatus('completed')).toBe('completed')
    expect(normalizePlanStepStatus('in_progress')).toBe('in_progress')
    expect(normalizePlanStepStatus('running')).toBe('in_progress')
    expect(normalizePlanStepStatus('skipped')).toBe('skipped')
    expect(normalizePlanStepStatus('omitted')).toBe('skipped')
    expect(normalizePlanStepStatus('failed')).toBe('failed')
    expect(normalizePlanStepStatus('pending')).toBe('pending')
    expect(normalizePlanStepStatus(undefined)).toBe('pending')

    const finished = summarizePlanSteps([
      { content: 'A', status: 'completed' },
      { content: 'B', status: 'skipped' },
    ])
    expect(finished.allFinished).toBe(true)
    expect(finished.completed).toBe(1)
    expect(finished.skipped).toBe(1)

    const withFailure = summarizePlanSteps([
      { content: 'A', status: 'completed' },
      { content: 'B', status: 'failed' },
    ])
    expect(withFailure.allFinished).toBe(false)
    expect(withFailure.failed).toBe(1)
  })

  it('extracts Antigravity update_steps from JSON rawInput and falls back to Markdown checklist output', () => {
    const fromJson = extractAntigravitySteps({
      title: 'update_steps',
      rawInput: JSON.stringify({
        steps: [
          { title: 'Inspect code', status: 'done' },
          { title: 'Edit files', status: 'in_progress' },
          { title: 'Skip lint', status: 'skipped' },
          { title: 'Deploy', status: 'failed' },
        ],
      }),
    })
    expect(fromJson).toEqual([
      { content: 'Inspect code', status: 'completed' },
      { content: 'Edit files', status: 'in_progress' },
      { content: 'Skip lint', status: 'skipped' },
      { content: 'Deploy', status: 'failed' },
    ])

    const fromMarkdown = extractAntigravitySteps({
      title: 'default_api:update_steps',
      text: '- [x] Inspect code\n- [/] Edit files\n- [-] Skip lint\n- [!] Deploy\n- [ ] Verify',
    })
    expect(fromMarkdown).toEqual([
      { content: 'Inspect code', status: 'completed' },
      { content: 'Edit files', status: 'in_progress' },
      { content: 'Skip lint', status: 'skipped' },
      { content: 'Deploy', status: 'failed' },
      { content: 'Verify', status: 'pending' },
    ])
    expect(parseMarkdownPlanSteps('')).toEqual([])
  })

  it('extracts TodoWrite, todowrite, and Codex update_plan checklists', () => {
    expect(extractTodoWriteSteps({
      title: 'TodoWrite',
      rawInput: {
        todos: [
          { content: 'Read tests', status: 'completed' },
          { content: 'Fix bug', status: 'in_progress' },
        ],
      },
    })).toEqual([
      { content: 'Read tests', status: 'completed' },
      { content: 'Fix bug', status: 'in_progress' },
    ])

    expect(extractTodoWriteSteps({
      title: 'update_plan',
      rawInput: {
        plan: [
          { step: 'Step 1', status: 'completed' },
          { step: 'Step 2', status: 'pending' },
        ],
      },
    })).toEqual([
      { content: 'Step 1', status: 'completed' },
      { content: 'Step 2', status: 'pending' },
    ])

    expect(normalizePlanEntries([{ title: 'A', status: 'done', priority: 'high' }])).toEqual([
      { content: 'A', status: 'completed', priority: 'high' },
    ])
  })

  it('infers plan kind while preserving DSH ToolCallKind="other" and extracts plan/task tool metadata', () => {
    const rawInput = JSON.stringify({
      steps: [
        { title: 'Step 1', status: 'done' },
        { title: 'Step 2', status: 'in_progress' },
      ],
    })
    expect(inferToolKind({ kind: 'other', title: 'update_steps', rawInput })).toBe('plan')
    expect(mapAcpKindToDshKind('plan')).toBe('other')

    const planMeta = extractKindMetadata({ kind: 'plan', title: 'update_steps', rawInput })
    expect(planMeta.plan).toEqual({
      completed: 1,
      total: 2,
      steps: [
        { content: 'Step 1', status: 'completed' },
        { content: 'Step 2', status: 'in_progress' },
      ],
    })

    const manageMeta = extractKindMetadata({
      kind: 'other',
      title: 'manage_task',
      rawInput: JSON.stringify({ Action: 'kill', TaskId: 'conv-1/task-42' }),
    })
    expect(manageMeta.task).toEqual({ action: 'kill', taskId: 'conv-1/task-42' })

    const bgLaunchMeta = extractKindMetadata({
      kind: 'execute',
      title: 'run_command',
      rawInput: JSON.stringify({ CommandLine: 'npm run dev', toolSummary: 'Dev server' }),
      text: 'Tool is running as a background task with task id: conv-1/task-9\nLog output:\nready',
    })
    expect(bgLaunchMeta.terminal?.command).toBe('npm run dev')
    expect(bgLaunchMeta.terminal?.description).toBe('Dev server')
    expect(bgLaunchMeta.task).toEqual({
      action: 'background',
      taskId: 'conv-1/task-9',
      isBackgroundLaunch: true,
    })
    expect(extractPlanStepsFromTool({ title: 'read_file', rawInput: { path: 'a.ts' } })).toBeUndefined()
  })
})
