/**
 * Compact header session utility pill (`conversation.session.header.utilities`).
 *
 * Shows current ACP backend + connection dot and opens a lightweight native
 * `<details>` control panel (restart, fresh session, pause/resume, refresh
 * options, copy diagnostics). Completely hidden on non-ACP sessions.
 */
import type { ComposerActionKind, ComposerSessionState, ComposerSettings } from '../../composer-contract'
import type { SlotProps } from '../index'
import type { DockReactLike } from './status-dock'

export interface HeaderStoreLike {
  subscribe(notify: () => void): () => void
  getSnapshot(): {
    readonly route?: { readonly backend: string; readonly label: string }
    readonly settings?: ComposerSettings
    readonly sessionState?: ComposerSessionState
  }
  load(fresh?: boolean): Promise<unknown>
  runAction(action: ComposerActionKind): Promise<unknown>
  copyDiagnostics(): Promise<string>
}

export interface HeaderPillProps extends SlotProps {
  store?: HeaderStoreLike
  tLocale?: (key: string, params?: Record<string, string | number>) => string
}

const noSubscribe = () => () => {}
const emptySnapshot = (): ReturnType<HeaderStoreLike['getSnapshot']> => ({})

const actionBtnStyle = {
  border: '1px solid rgba(127,127,127,0.3)',
  background: 'transparent',
  color: 'inherit',
  borderRadius: 6,
  padding: '4px 8px',
  fontSize: 12,
  textAlign: 'left' as const,
  cursor: 'pointer',
}

export function createHeaderPill(React: DockReactLike, defaultTranslate?: (key: string, params?: Record<string, string | number>) => string) {
  const h = React.createElement
  return function AcpHeaderPill(props: HeaderPillProps): unknown {
    const store = props.store
    const snap = React.useSyncExternalStore(store?.subscribe ?? noSubscribe, store?.getSnapshot ?? emptySnapshot)
    if (snap.route === undefined || store === undefined) return null

    const t = props.t ?? props.tLocale ?? defaultTranslate
    const tr = (key: string, fallback: string) => t?.(key) ?? fallback
    const session = snap.sessionState
    const paused = snap.settings?.paused === true || session?.paused === true
    const phase = paused ? 'paused' : session?.connectionPhase ?? 'detached'
    const dotColor = phase === 'session_ready' ? '#22c55e'
      : phase === 'connecting' || phase === 'handshaked' ? '#3b82f6'
        : phase === 'paused' ? '#f59e0b'
          : '#94a3b8'

    const phaseLabel = phase === 'session_ready' ? tr('acpPhaseReady', 'Ready')
      : phase === 'connecting' || phase === 'handshaked' ? tr('acpPhaseConnecting', 'Connecting')
        : phase === 'paused' ? tr('acpStatusPaused', 'Paused')
          : tr('acpPhaseIdle', 'Idle')

    return h('details', {
      className: 'acp-header-pill',
      'data-acp-backend': snap.route.backend,
      'data-acp-phase': phase,
    },
      h('summary', { className: 'acp-header-pill-summary', title: `${snap.route.label} · ${phaseLabel}` },
        h('span', { className: 'acp-header-dot', style: { background: dotColor }, 'aria-hidden': true }),
        h('span', null, snap.route.label),
      ),
      h('div', { className: 'acp-header-menu' },
        h('div', { style: { fontSize: 11, opacity: 0.78, marginBottom: 4 } },
          `${phaseLabel}${session?.processId ? ` · PID ${String(session.processId)}` : ''}${session?.acpSessionId ? ` · ${session.acpSessionId.slice(0, 8)}` : ''}`),
        paused
          ? h('button', { key: 'resume', type: 'button', style: actionBtnStyle, onClick: () => { void store.runAction('resume') } }, tr('acpActionResume', 'Resume'))
          : h('button', { key: 'pause', type: 'button', style: actionBtnStyle, onClick: () => { void store.runAction('pause') } }, tr('acpActionPause', 'Pause')),
        h('button', { key: 'restart', type: 'button', style: actionBtnStyle, onClick: () => { void store.runAction('restart') } }, tr('acpActionRestart', 'Restart CLI')),
        h('button', { key: 'fresh', type: 'button', style: actionBtnStyle, onClick: () => { void store.runAction('restart_fresh') } }, tr('acpActionRestartFresh', 'New ACP context')),
        h('button', { key: 'refresh', type: 'button', style: actionBtnStyle, onClick: () => { void store.load(true) } }, tr('acpActionRefresh', 'Refresh options')),
        h('button', { key: 'diag', type: 'button', style: actionBtnStyle, onClick: () => { void store.copyDiagnostics() } }, tr('acpCopyDiagnostics', 'Copy diagnostics')),
      ),
    )
  }
}
