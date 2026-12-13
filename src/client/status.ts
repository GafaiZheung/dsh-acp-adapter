/**
 * Browser half of the ACP backend status surface.
 *
 * Registers one Settings → General group card (`settings.general.group`) that
 * shows the cached executable, sign-in state, and plan quota panels for every
 * configured backend using DSH's native UI primitives (`Button`, `StateDot`,
 * `Tag`) when available. "Refresh" re-resolves executables; "Check" starts
 * each backend through initialize (explicit user action) and reads optional
 * ACP auth and quota status.
 */
import { summarizeStatus } from '../backend-guidance'
import type { BackendStatusSnapshot } from '../backend-guidance'
import { statusNamespace, statusRemoteWith } from '../status-contract'
import { renderQuotaPanel } from './components/quota-panel'
import type { DshStateDotState, DshUiPrimitives } from './host-compat/ui-primitives'
import type { ClientContextLike, TranslateSeat } from './index'

interface Observable<T> {
  getSnapshot(): T
  subscribe(notify: () => void): () => void
}

type CallResult<T> = { ok: true; value: T } | { ok: false; error: { code: string; message: string } }

interface StatusRemote {
  list(signal: AbortSignal): Promise<CallResult<BackendStatusSnapshot>>
  refresh(signal: AbortSignal): Promise<CallResult<BackendStatusSnapshot>>
  check(backend: string, signal: AbortSignal): Promise<CallResult<BackendStatusSnapshot>>
}

export interface StatusContext {
  remote: {
    [statusNamespace]: StatusRemote
  }
  slots: ClientContextLike['slots']
  locale?: {
    bind?(namespace: string): TranslateSeat
  }
  effect?(body: () => () => void, label?: string): unknown
}

interface ReactFace {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
  useSyncExternalStore<T>(subscribe: Observable<T>['subscribe'], getSnapshot: () => T): T
}

export const statusRemote = statusRemoteWith((kind, typeSymbol) => ({
  mode: 'strict',
  typeSymbol,
  create: () => kind === 'backend'
    ? { parse: (value: unknown) => String(value) }
    : { parse: (value: unknown) => value as BackendStatusSnapshot },
}))

type StatusPhase = 'idle' | 'loading' | 'ready' | 'error'
interface StatusState {
  readonly phase: StatusPhase
  readonly snapshot?: BackendStatusSnapshot
  readonly error?: string
}

const INITIAL: StatusState = { phase: 'idle' }

class StatusStore implements Observable<StatusState> {
  private state = INITIAL
  private readonly listeners = new Set<() => void>()
  private readonly lifetime = new AbortController()

  constructor(
    private readonly remote: StatusRemote,
    private readonly onSnapshot?: (snapshot: BackendStatusSnapshot) => void,
  ) {}

  getSnapshot = (): StatusState => this.state

  subscribe = (notify: () => void): (() => void) => {
    this.listeners.add(notify)
    return () => { this.listeners.delete(notify) }
  }

  dispose(): void {
    this.lifetime.abort()
    this.listeners.clear()
  }

  async load(): Promise<void> {
    await this.run(signal => this.remote.list(signal))
  }

  async refresh(): Promise<void> {
    await this.run(signal => this.remote.refresh(signal))
  }

  async check(): Promise<void> {
    await this.run(signal => this.remote.check('all', signal))
  }

  private async run(request: (signal: AbortSignal) => Promise<CallResult<BackendStatusSnapshot>>): Promise<void> {
    const signal = this.lifetime.signal
    if (signal.aborted) return
    this.publish({ ...this.state, phase: 'loading', error: undefined })
    try {
      const result = await request(signal)
      if (signal.aborted) return
      if (result.ok) {
        this.publish({ phase: 'ready', snapshot: result.value })
        this.onSnapshot?.(result.value)
      } else {
        this.publish({ ...this.state, phase: 'error', error: result.error.message })
      }
    } catch (error) {
      if (signal.aborted) return
      this.publish({ ...this.state, phase: 'error', error: error instanceof Error ? error.message : String(error) })
    }
  }

  private publish(state: StatusState): void {
    this.state = state
    for (const notify of this.listeners) notify()
  }
}

interface StatusRowProps extends Record<string, unknown> {
  status?: Observable<StatusState>
  t?: TranslateSeat
}

function statusLabel(state: string, t?: TranslateSeat): string {
  switch (state) {
    case 'ready': return t?.('acpStatusReady') ?? 'Ready'
    case 'missing': return t?.('acpStatusMissing') ?? 'Not installed'
    case 'error': return t?.('acpStatusFailed') ?? 'Startup failed'
    default: return t?.('acpStatusUnknown') ?? 'Not checked'
  }
}

function authLabel(state: string, t?: TranslateSeat): string | undefined {
  switch (state) {
    case 'authenticated': return t?.('acpStatusAuthenticated') ?? 'Signed in'
    case 'unauthenticated': return t?.('acpStatusUnauthenticated') ?? 'Sign-in required'
    case 'not_required': return t?.('acpStatusNotRequired') ?? 'No sign-in required'
    default: return undefined
  }
}

function readinessDotState(state: string): DshStateDotState {
  if (state === 'ready') return 'done'
  if (state === 'missing') return 'warning'
  if (state === 'error') return 'error'
  return 'idle'
}

function tone(state: string): string {
  if (state === 'ready') return 'var(--dsw-alias-state-success-primary, #2f9e63)'
  if (state === 'missing' || state === 'unauthenticated') return 'var(--dsw-alias-state-warn-primary, #c2410c)'
  if (state === 'error') return 'var(--dsw-alias-state-error-primary, #b91c1c)'
  return 'var(--dsw-alias-label-tertiary, #64748b)'
}

function commands(lines: readonly string[], limit = 2): string {
  return lines.slice(0, limit).map(line => line.replace(/`/g, '')).join(' · ')
}

function StatusRow(React: ReactFace, store: StatusStore, locale: string, primitives?: DshUiPrimitives) {
  const h = React.createElement
  const Button = primitives?.Button
  const StateDot = primitives?.StateDot
  const Tag = primitives?.Tag

  return function StatusRowComponent(props: StatusRowProps): unknown {
    const tBound = props.t
    const source = props.status ?? store
    const state = React.useSyncExternalStore(source.subscribe, source.getSnapshot)
    const snapshot = state.snapshot
    const summary = snapshot === undefined ? undefined : summarizeStatus(snapshot)
    const busy = state.phase === 'loading'
    const description = tBound?.('acpStatusDescription')
      ?? 'Install and sign in to external ACP CLIs. Run /acp-status in any session for the same details.'
    const summaryText = summary === undefined
      ? (busy ? (tBound?.('acpStatusChecking') ?? 'Checking…') : tBound?.('acpStatusNotChecked') ?? 'Not checked yet')
      : [
          `${String(summary.ready)}/${String(summary.total)} ${tBound?.('acpStatusReadyCount') ?? 'ready'}`,
          summary.missing === 0 ? undefined : `${String(summary.missing)} ${tBound?.('acpStatusMissingCount') ?? 'not installed'}`,
          summary.failed === 0 ? undefined : `${String(summary.failed)} ${tBound?.('acpStatusFailedCount') ?? 'failed'}`,
          summary.needsLogin === 0 ? undefined : `${String(summary.needsLogin)} ${tBound?.('acpStatusLoginCount') ?? 'need sign-in'}`,
        ].filter((value): value is string => value !== undefined).join(' · ')

    const rows = (snapshot?.backends ?? []).map((backend) => {
      const install = backend.readiness.status === 'missing' || backend.readiness.status === 'error'
        ? backend.install
        : []
      const login = backend.auth?.state === 'unauthenticated'
        ? (backend.login.length > 0 ? backend.login : backend.authHint === undefined ? [] : [backend.authHint])
        : []
      const line = install.length > 0
        ? `${tBound?.('acpStatusInstall') ?? 'Install'}: ${commands(install)}`
        : login.length > 0
          ? `${tBound?.('acpStatusLogin') ?? 'Sign in'}: ${commands(login)}`
          : backend.readiness.status === 'ready' && backend.auth === undefined
            ? (tBound?.('acpStatusRunCheck') ?? 'Run Check to read sign-in state')
            : undefined

      const quotaPanel = backend.quota === undefined
        ? null
        : renderQuotaPanel(React, {
          quota: backend.quota,
          t: tBound,
          primitives,
          showHeader: true,
          dataTarget: backend.id,
        })

      const leadMarker = StateDot !== undefined
        ? h(StateDot, { state: readinessDotState(backend.readiness.status), size: 10 })
        : h('span', {
          'aria-hidden': true,
          style: { color: tone(backend.readiness.status), fontWeight: 700, width: '12px' },
        }, backend.readiness.status === 'ready' ? '✓' : backend.readiness.status === 'missing' ? '✗' : backend.readiness.status === 'error' ? '!' : '?')

      const readinessBadge = Tag !== undefined
        ? h(Tag, { tone: 'neutral' }, statusLabel(backend.readiness.status, tBound))
        : h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, statusLabel(backend.readiness.status, tBound))

      const authBadge = backend.auth === undefined
        ? null
        : Tag !== undefined
          ? h(Tag, { tone: 'neutral' }, authLabel(backend.auth.state, tBound) ?? backend.auth.state)
          : h('span', {
            style: { color: tone(backend.auth.state === 'unauthenticated' ? 'unauthenticated' : 'ready'), fontSize: '12px' },
          }, authLabel(backend.auth.state, tBound) ?? backend.auth.state)

      return h(
        'div',
        { key: backend.id, className: 'acp-status-backend', style: { display: 'grid', gap: '4px', padding: '6px 0' } },
        h(
          'div',
          { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px', fontSize: '13px', lineHeight: '18px' } },
          leadMarker,
          h('strong', { style: { fontWeight: 600 } }, backend.label),
          readinessBadge,
          authBadge,
        ),
        h('div', {
          style: { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', lineHeight: '18px', overflowWrap: 'anywhere' },
        }, backend.readiness.resolvedPath === undefined ? backend.command : `${backend.command} → ${backend.readiness.resolvedPath}`),
        quotaPanel === null
          ? null
          : h('div', { className: 'acp-status-quota-card', 'data-acp-status-quota': backend.id }, quotaPanel),
        line === undefined ? null : h('div', {
          style: { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', lineHeight: '18px', overflowWrap: 'anywhere' },
        }, line),
      )
    })

    const checkBtn = Button !== undefined
      ? h(Button, {
        size: 'sm',
        variant: 'outline',
        disabled: busy,
        onClick: () => { void store.check() },
      }, busy ? (tBound?.('acpStatusChecking') ?? 'Checking…') : (tBound?.('acpStatusCheck') ?? 'Check'))
      : h(
        'button',
        {
          type: 'button',
          disabled: busy,
          onClick: () => { void store.check() },
          style: {
            flex: 'none', border: '0.5px solid var(--dsw-alias-border-l2)', borderRadius: '6px', background: 'transparent',
            color: 'inherit', cursor: busy ? 'default' : 'pointer', fontSize: '12px', padding: '4px 8px',
          },
        },
        busy ? (tBound?.('acpStatusChecking') ?? 'Checking…') : (tBound?.('acpStatusCheck') ?? 'Check'),
      )

    const refreshBtn = Button !== undefined
      ? h(Button, {
        size: 'sm',
        variant: 'ghost',
        disabled: busy,
        onClick: () => { void store.refresh() },
      }, tBound?.('acpStatusRefresh') ?? 'Refresh executables')
      : h('button', {
        type: 'button',
        disabled: busy,
        onClick: () => { void store.refresh() },
        style: { border: 0, background: 'transparent', color: 'inherit', cursor: busy ? 'default' : 'pointer', padding: 0, textDecoration: 'underline' },
      }, tBound?.('acpStatusRefresh') ?? 'Refresh executables')

    return h(
      'div',
      {
        style: { display: 'grid', gap: '8px', width: '100%', minWidth: 0, padding: '14px 0', color: 'var(--dsw-alias-label-primary)' },
        'data-acp-status': locale,
      },
      h(
        'div',
        { style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '12px' } },
        h(
          'div',
          { style: { display: 'grid', gap: '2px' } },
          h('div', { style: { fontSize: '14px', lineHeight: '20px', fontWeight: 600 } }, summaryText),
          h('div', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', lineHeight: '18px' } }, description),
        ),
        checkBtn,
      ),
      state.error === undefined ? null : h('div', {
        style: { color: 'var(--dsw-alias-state-error-primary, #b91c1c)', fontSize: '12px', lineHeight: '17px', overflowWrap: 'anywhere' },
      }, state.error),
      rows.length === 0 ? null : h('div', { style: { display: 'grid', gap: '4px' } }, ...rows),
      h(
        'div',
        { style: { display: 'flex', gap: '12px', fontSize: '12px' } },
        refreshBtn,
      ),
    )
  }
}

/**
 * Register the Settings → General group card. The slot is optional:
 * a Host without `settings.general.group` simply does not render the card and
 * `/acp-status` remains the text surface.
 */
export function registerStatusControls(
  ctx: StatusContext,
  React: ReactFace,
  locale: string,
  onSnapshot?: (snapshot: BackendStatusSnapshot) => void,
  primitives?: DshUiPrimitives,
): void {
  const store = new StatusStore(ctx.remote[statusNamespace], onSnapshot)
  ctx.effect?.(() => () => store.dispose(), 'acp-bridge: status store')
  void store.load()
  const tGroup = ctx.locale?.bind?.(locale)
  ctx.slots.inject('settings.general.group', () => ctx.slots.register({
    name: 'settings.general.group',
    id: 'acp-backend-status',
    order: 55,
    label: () => tGroup?.('acpStatusTitle') ?? 'ACP backends',
    locale,
    inject: () => ({ status: store }),
  }, StatusRow(React, store, locale, primitives)))
}
