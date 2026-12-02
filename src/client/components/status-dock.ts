/**
 * Ambient composer status dock (`conversation.input.dock`).
 *
 * Quiet by default on healthy idle ACP turns; appears automatically when:
 * - an error/problem occurs (renders structured hint, Retry, Copy diagnostics),
 * - the ACP session is paused (Resume affordance),
 * - a lifecycle notice is active (e.g. idle/cancel recycle, cwd reset, permission downgrade),
 * - or ACP tools/cancellation are actively running.
 */
import type { ComposerActionKind, ComposerSessionState, ComposerSettings } from '../../composer-contract'
import { formatProblemTag } from '../../shared/error-catalog'
import type { SlotProps } from '../index'

export interface DockReactLike {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
  useSyncExternalStore<T>(subscribe: (notify: () => void) => () => void, getSnapshot: () => T): T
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

const btnStyle = {
  border: '1px solid rgba(127,127,127,0.35)',
  background: 'transparent',
  color: 'inherit',
  borderRadius: 6,
  padding: '2px 8px',
  fontSize: 12,
  cursor: 'pointer',
}

export function createStatusDock(React: DockReactLike, defaultTranslate?: (key: string, params?: Record<string, string | number>) => string) {
  const h = React.createElement
  return function AcpStatusDock(props: StatusDockProps): unknown {
    const store = props.store
    const snap = React.useSyncExternalStore(store?.subscribe ?? noSubscribe, store?.getSnapshot ?? emptySnapshot)
    if (snap.route === undefined || store === undefined) return null

    const t = props.t ?? props.tLocale ?? defaultTranslate
    const tr = (key: string, fallback: string) => t?.(key) ?? fallback
    const problem = snap.settings?.problem
    const paused = snap.settings?.paused === true || snap.sessionState?.paused === true
    const session = snap.sessionState
    const notice = session?.notice
    const activeTools = session?.activeTools ?? 0
    const activeToolTitles = session?.activeToolTitles ?? []
    const plan = session?.plan ?? []
    const hasIncompletePlan = plan.some(step => step.status !== 'completed')
    const showPlan = plan.length > 0 && ((session?.turnPhase !== undefined && session.turnPhase !== 'idle') || hasIncompletePlan)
    const cancelling = session?.turnPhase === 'cancelling'
    const hasError = problem !== undefined || snap.model.status === 'error'

    if (!hasError && !paused && notice === undefined && activeTools === 0 && !cancelling && !showPlan) {
      return null
    }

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
        actions.push(h('button', {
          key: 'retry',
          type: 'button',
          style: btnStyle,
          'data-acp-dock-action': 'retry',
          onClick: () => { void store.load(true) },
        }, tr('acpComposerRetry', 'Retry')))
      }
      actions.push(h('button', {
        key: 'diag',
        type: 'button',
        style: btnStyle,
        'data-acp-dock-action': 'diagnostics',
        onClick: () => { void store.copyDiagnostics() },
      }, tr('acpCopyDiagnostics', 'Copy diagnostics')))
    } else if (paused) {
      tone = 'warn'
      summaryText = tr('acpDockPaused', '{label} session is paused').replace('{label}', snap.route.label)
      actions.push(h('button', {
        key: 'resume',
        type: 'button',
        style: btnStyle,
        'data-acp-dock-action': 'resume',
        onClick: () => { void store.runAction('resume') },
      }, tr('acpActionResume', 'Resume')))
    } else if (notice !== undefined) {
      tone = notice.reason === 'permission_downgraded' || notice.reason === 'context_reset' ? 'warn' : 'info'
      summaryText = notice.message
      actions.push(h('button', {
        key: 'dismiss',
        type: 'button',
        style: btnStyle,
        'data-acp-dock-action': 'dismiss',
        onClick: () => { void store.runAction('dismiss_notice') },
      }, tr('acpActionDismiss', 'Dismiss')))
    } else if (cancelling) {
      summaryText = tr('acpDockCancelling', 'Cancelling {label} turn…').replace('{label}', snap.route.label)
    } else if (activeTools > 0) {
      summaryText = activeToolTitles.length > 0
        ? `${snap.route.label}: ${activeToolTitles.join(', ')}`
        : tr('acpDockRunningTools', '{label}: running {count} tool(s)')
            .replace('{label}', snap.route.label)
            .replace('{count}', String(activeTools))
    }

    let planLine: string | undefined
    if (showPlan) {
      const completed = plan.filter(step => step.status === 'completed').length
      const current = plan.find(step => step.status === 'in_progress') ?? plan.find(step => step.status !== 'completed') ?? plan[0]
      const progress = `${tr('acpDockPlan', 'Plan')} ${String(completed)}/${String(plan.length)}`
      planLine = current === undefined ? progress : `${progress} · ${current.content}`
      if (summaryText === '') summaryText = planLine
      else detailText = detailText === undefined ? planLine : `${detailText} · ${planLine}`
    }

    return h('div', {
      className: 'acp-status-dock',
      'data-acp-dock-tone': tone,
      'data-acp-backend': snap.route.backend,
      ...(showPlan ? { 'data-acp-has-plan': 'true' } : {}),
      role: tone === 'error' ? 'alert' : 'status',
    },
      h('div', { style: { flex: '1 1 auto', minWidth: 0 } },
        h('div', { style: { fontWeight: 500, overflowWrap: 'anywhere' } }, summaryText),
        detailText === undefined ? null : h('div', { style: { opacity: 0.85, fontSize: 12, marginTop: 2, overflowWrap: 'anywhere' } }, detailText),
      ),
      actions.length === 0 ? null : h('div', { style: { display: 'flex', gap: 6, flex: 'none', alignItems: 'center' } }, ...actions),
    )
  }
}
