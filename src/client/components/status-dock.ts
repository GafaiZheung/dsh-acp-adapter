/**
 * Ambient composer status dock (`conversation.input.dock`).
 *
 * Quiet by default on healthy idle and normal tool-running ACP turns (live
 * tool calls render directly in the conversation transcript via `acp_tool` and
 * `tool.call.toolview`). Appears only when user attention or plan progress is
 * genuinely needed:
 * - an error/problem occurs (structured hint, Retry, Copy diagnostics),
 * - the ACP session is paused (Resume affordance),
 * - an actionable lifecycle notice is active (cancel recycle, cwd reset, permission downgrade; routine idle_recycle stays quiet),
 * - a turn is actively cancelling,
 * - or the backend published an active multi-step plan.
 *
 * Styled to match DSH's native `TodoPanel` / composer dock card geometry and
 * uses `@deepseek-ai/dsh-client-ui-primitives` (`Button`, `StateDot`, icons)
 * when available.
 */
import type { ComposerActionKind, ComposerSessionState, ComposerSettings } from '../../composer-contract'
import { formatProblemTag } from '../../shared/error-catalog'
import { normalizePlanStepStatus, summarizePlanSteps } from '../../shared/plan-model'
import type { CanonicalPlanStep } from '../../shared/plan-model'
import type { DshStateDotState, DshUiPrimitives } from '../host-compat/ui-primitives'
import type { SlotProps } from '../index'

export interface DockReactLike {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
  useSyncExternalStore<T>(subscribe: (notify: () => void) => () => void, getSnapshot: () => T): T
  useState?<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void]
}

export interface DockStoreLike {
  subscribe(notify: () => void): () => void
  getSnapshot(): {
    readonly route?: { readonly backend: string; readonly label: string }
    readonly settings?: ComposerSettings
    readonly model: { readonly status: string; readonly error: string | null }
    readonly sessionState?: ComposerSessionState
  }
  load(fresh?: boolean): Promise<unknown>
  runAction(action: ComposerActionKind): Promise<unknown>
  copyDiagnostics(): Promise<string>
}

export interface StatusDockProps extends SlotProps {
  store?: DockStoreLike
  tLocale?: (key: string, params?: Record<string, string | number>) => string
}

const noSubscribe = () => () => {}
const emptySnapshot = (): ReturnType<DockStoreLike['getSnapshot']> => ({ model: { status: 'idle', error: null } })

function planDotState(status: string | undefined): DshStateDotState {
  const normalized = normalizePlanStepStatus(status)
  if (normalized === 'completed') return 'done'
  if (normalized === 'in_progress') return 'ongoing'
  if (normalized === 'failed') return 'error'
  return 'idle'
}

export function createStatusDock(
  React: DockReactLike,
  defaultTranslate?: (key: string, params?: Record<string, string | number>) => string,
  primitives?: DshUiPrimitives,
) {
  const h = React.createElement
  const canTogglePlan = typeof React.useState === 'function'

  return function AcpStatusDock(props: StatusDockProps): unknown {
    const store = props.store
    const snap = React.useSyncExternalStore(store?.subscribe ?? noSubscribe, store?.getSnapshot ?? emptySnapshot)
    const collapsedState = canTogglePlan ? React.useState!(true) : undefined
    if (snap.route === undefined || store === undefined) return null

    const t = props.t ?? props.tLocale ?? defaultTranslate
    const tr = (key: string, fallback: string) => t?.(key) ?? fallback
    const problem = snap.settings?.problem
    const paused = snap.settings?.paused === true || snap.sessionState?.paused === true
    const session = snap.sessionState
    const rawNotice = session?.notice
    const notice = rawNotice?.reason === 'idle_recycle' ? undefined : rawNotice
    const rawPlan = session?.plan ?? []
    const plan: readonly CanonicalPlanStep[] = rawPlan.map(step => ({
      content: step.content,
      status: normalizePlanStepStatus(step.status),
      ...(step.priority === undefined ? {} : { priority: step.priority }),
    }))
    const planSummary = summarizePlanSteps(plan)
    // Auto-hide once every step is completed/skipped (no failed steps), matching
    // native `agy` TUI and DSH TodoPanel ergonomics.
    const showPlan = planSummary.total > 0 && !planSummary.allFinished
    const cancelling = session?.turnPhase === 'cancelling'
    const hasError = problem !== undefined || snap.model.status === 'error'

    if (!hasError && !paused && notice === undefined && !cancelling && !showPlan) {
      return null
    }

    const Button = primitives?.Button
    const StateDot = primitives?.StateDot
    const renderActionButton = (
      key: string,
      actionName: string,
      label: string,
      onClick: () => void,
      variant: 'outline' | 'ghost' = 'outline',
    ) => (Button !== undefined
      ? h(Button, {
        key,
        size: 'sm',
        variant,
        className: 'acp-dock-action',
        'data-acp-dock-action': actionName,
        onClick,
      }, label)
      : h('button', {
        key,
        type: 'button',
        className: 'acp-dock-btn',
        'data-acp-dock-action': actionName,
        onClick,
      }, label))

    const actions: unknown[] = []
    let summaryText = ''
    let detailText: string | undefined
    let tone: 'error' | 'warn' | 'info' = 'info'

    if (hasError) {
      tone = 'error'
      if (problem !== undefined) {
        const tag = formatProblemTag(problem)
        summaryText = problem.message ?? snap.model.error ?? tr('acpComposerSettingsError', 'Could not load ACP model and permission settings')
        const hintParts = [problem.hint, problem.loginCommand, problem.installCommand, tag ? `(${tag})` : undefined].filter(Boolean)
        detailText = hintParts.length > 0 ? hintParts.join(' · ') : undefined
      } else {
        summaryText = snap.model.error ?? tr('acpComposerSettingsError', 'Could not load ACP model and permission settings')
      }
      if (problem?.retryable !== false) {
        actions.push(renderActionButton('retry', 'retry', tr('acpComposerRetry', 'Retry'), () => { void store.load(true) }, 'outline'))
      }
      actions.push(renderActionButton('diag', 'diagnostics', tr('acpCopyDiagnostics', 'Copy diagnostics'), () => { void store.copyDiagnostics() }, 'ghost'))
    } else if (paused) {
      tone = 'warn'
      summaryText = tr('acpDockPaused', '{label} session is paused').replace('{label}', snap.route.label)
      actions.push(renderActionButton('resume', 'resume', tr('acpActionResume', 'Resume'), () => { void store.runAction('resume') }, 'outline'))
    } else if (notice !== undefined) {
      tone = notice.reason === 'permission_downgraded' || notice.reason === 'context_reset' ? 'warn' : 'info'
      summaryText = notice.message
      actions.push(renderActionButton('dismiss', 'dismiss', tr('acpActionDismiss', 'Dismiss'), () => { void store.runAction('dismiss_notice') }, 'ghost'))
    } else if (cancelling) {
      summaryText = tr('acpDockCancelling', 'Cancelling {label} turn…').replace('{label}', snap.route.label)
    }

    let planProgressText: string | undefined
    if (showPlan) {
      const activeSteps = plan.filter(step => step.status === 'in_progress')
      const current = activeSteps[0]
        ?? plan.find(step => step.status === 'failed')
        ?? plan.find(step => step.status !== 'completed' && step.status !== 'skipped')
        ?? plan[0]
      const extraCounts: string[] = []
      if (planSummary.failed > 0) extraCounts.push(`${String(planSummary.failed)} ${tr('acpDockPlanFailed', 'failed')}`)
      if (planSummary.skipped > 0) extraCounts.push(`${String(planSummary.skipped)} ${tr('acpDockPlanSkipped', 'skipped')}`)
      const baseCounts = `${String(planSummary.completed)}/${String(planSummary.total)}`
      const countsWithExtras = extraCounts.length > 0 ? `${baseCounts} (${extraCounts.join(', ')})` : baseCounts
      const currentLabel = current === undefined
        ? undefined
        : activeSteps.length > 1
          ? `${current.content} (+${String(activeSteps.length - 1)})`
          : current.content
      planProgressText = currentLabel === undefined ? countsWithExtras : `${countsWithExtras} · ${currentLabel}`
      const planLine = `${tr('acpDockPlan', 'Plan')} ${planProgressText}`
      if (summaryText === '') summaryText = planLine
      else detailText = detailText === undefined ? planLine : `${detailText} · ${planLine}`
    }

    const planOnly = showPlan && !hasError && !paused && notice === undefined && !cancelling
    if (planOnly && collapsedState !== undefined) {
      const [collapsed, setCollapsed] = collapsedState
      const ChecklistIcon = primitives?.IconChecklistOutlineRegular
      const ChevronUp = primitives?.IconChevronUpOutlineRegular
      const ChevronDown = primitives?.IconChevronDownOutlineRegular
      return h('section', {
        className: 'acp-status-dock acp-status-dock-plan',
        'data-acp-dock-tone': 'info',
        'data-acp-backend': snap.route.backend,
        'data-acp-has-plan': 'true',
        'aria-label': tr('acpDockPlan', 'Plan'),
      },
        h('div', { className: 'acp-dock-plan-body' },
          h('button', {
            type: 'button',
            className: 'acp-dock-plan-header',
            'aria-expanded': !collapsed,
            onClick: () => { setCollapsed(prev => !prev) },
          },
            ChecklistIcon !== undefined ? h('span', { className: 'acp-dock-lead', 'aria-hidden': true }, h(ChecklistIcon, { size: 15 })) : null,
            h('span', { className: 'acp-dock-plan-title' }, tr('acpDockPlan', 'Plan')),
            h('span', { className: 'acp-dock-plan-progress' }, planProgressText ?? summaryText),
            (ChevronUp !== undefined && ChevronDown !== undefined)
              ? h('span', { className: 'acp-dock-chevron', 'aria-hidden': true }, h(collapsed ? ChevronUp : ChevronDown, { size: 14 }))
              : null,
          ),
          collapsed ? null : h('ul', { className: 'acp-dock-plan-list' },
            ...plan.map((step, index) => h('li', { key: `${step.content}-${String(index)}`, className: 'acp-dock-plan-item', 'data-status': step.status ?? 'pending' },
              StateDot !== undefined
                ? h('span', { className: 'acp-dock-plan-glyph', 'aria-hidden': true }, h(StateDot, { state: planDotState(step.status), size: step.status === 'in_progress' ? 12 : 10 }))
                : null,
              h('span', { className: 'acp-dock-plan-content' }, step.content),
            )),
          ),
        ),
      )
    }

    const leadIcon = tone === 'error' || tone === 'warn'
      ? (primitives?.IconWarningOutlineRegular !== undefined
        ? h('span', { className: 'acp-dock-lead', 'aria-hidden': true }, h(primitives.IconWarningOutlineRegular, { size: 15 }))
        : StateDot !== undefined ? h(StateDot, { state: tone === 'error' ? 'error' : 'warning', size: 10 }) : null)
      : cancelling && StateDot !== undefined
        ? h(StateDot, { state: 'ongoing', size: 12 })
        : primitives?.IconInfoOutlineRegular !== undefined
          ? h('span', { className: 'acp-dock-lead', 'aria-hidden': true }, h(primitives.IconInfoOutlineRegular, { size: 15 }))
          : null

    return h('div', {
      className: 'acp-status-dock',
      'data-acp-dock-tone': tone,
      'data-acp-backend': snap.route.backend,
      ...(showPlan ? { 'data-acp-has-plan': 'true' } : {}),
      role: tone === 'error' ? 'alert' : 'status',
    },
      leadIcon,
      h('div', { className: 'acp-dock-copy' },
        h('div', { className: 'acp-dock-summary' }, summaryText),
        detailText === undefined ? null : h('div', { className: 'acp-dock-detail' }, detailText),
      ),
      actions.length === 0 ? null : h('div', { className: 'acp-dock-actions' }, ...actions),
    )
  }
}
