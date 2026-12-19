/**
 * DSH Plugin Settings page (`plugins.bundle.config`) for `dsh-acp-adapter`.
 *
 * Binds `ctx.configForms.get('acp-bridge')`, stages validated edits with
 * overridden badges and per-field reset, and commits atomically via
 * `scope.mutate(ops, expectedRevision)`.
 */
import en from '../../locale/en.json'
import type { DshUiPrimitives } from './host-compat/ui-primitives'
import type { TranslateSeat } from './index'

export const ACP_SETTINGS_NS = 'acp-bridge'
export const PLUGIN_BUNDLE_CONFIG_SLOT = 'plugins.bundle.config'

const MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000
const MAX_PROMPT_TIMEOUT_MS = 2_147_483_647
const DEFAULTS: Readonly<Record<string, unknown>> = {
  maxConcurrentSessions: 4,
  catalogCacheTtlMs: 24 * 60 * 60 * 1000,
  includeBuiltins: true,
  registerPresets: true,
  registerBackendCommands: true,
  experimentalAcpV2: true,
  sidebarIconPlacement: 'trailing',
  shellPathProbe: false,
  debug: false,
}
const EN = en as unknown as Record<string, string>

export interface BuiltinBackendEntry {
  readonly id: string
  readonly label: string
  readonly defaultCommand: string
}

export const BUILTIN_SETTINGS_BACKENDS: readonly BuiltinBackendEntry[] = [
  { id: 'codex', label: 'Codex CLI', defaultCommand: 'codex-acp' },
  { id: 'claude-code', label: 'Claude Code', defaultCommand: 'claude-agent-acp' },
  { id: 'antigravity', label: 'Antigravity', defaultCommand: 'agy' },
  { id: 'opencode', label: 'OpenCode', defaultCommand: 'opencode' },
]

export type SettingsPathOp =
  | { readonly op: 'set'; readonly path: readonly string[]; readonly value: unknown }
  | { readonly op: 'unset'; readonly path: readonly string[] }

export interface ConfigFormSnapshot<T = Record<string, unknown>> {
  readonly status: 'loading' | 'ready' | 'unavailable'
  readonly value: T | undefined
  readonly base?: unknown
  readonly user?: unknown
  readonly revision: number | undefined
  readonly writable: boolean
}

export interface ConfigFormScope<T = Record<string, unknown>> {
  getSnapshot(): ConfigFormSnapshot<T>
  subscribe(listener: () => void): () => void
  mutate(ops: readonly SettingsPathOp[], expectedRevision?: number): Promise<boolean>
}

export interface ConfigFormsServiceLike {
  get<T = Record<string, unknown>>(namespace: string): ConfigFormScope<T>
  whileServed?(namespaces: readonly string[], register: (served: ReadonlySet<string>) => () => void): () => void
}

export interface PluginSettingsContext {
  configForms: ConfigFormsServiceLike
  slots: {
    inject(name: string, register: () => unknown): unknown
    register(options: Record<string, unknown>, component: (props: Record<string, unknown>) => unknown): () => void
  }
  effect?(body: () => () => void, label?: string): unknown
}

interface ReactLike {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
  useSyncExternalStore<T>(subscribe: (notify: () => void) => () => void, getSnapshot: () => T): T
}

export interface FieldState {
  readonly text: string
  readonly overridden: boolean
  readonly invalid: boolean
}

export interface BackendRowState {
  readonly id: string
  readonly label: string
  readonly defaultCommand: string
  readonly builtin: boolean
  readonly enabled: boolean
  readonly enabledOverridden: boolean
  readonly command: FieldState
  readonly idleTimeoutMs: FieldState
  readonly promptTimeoutMs: FieldState
}

export interface AcpSettingsState {
  readonly available: boolean
  readonly writable: boolean
  readonly dirty: boolean
  readonly invalid: boolean
  readonly saving: boolean
  readonly failed: boolean
  readonly maxConcurrentSessions: FieldState
  readonly catalogCacheTtlMs: FieldState
  readonly includeBuiltins: boolean
  readonly includeBuiltinsOverridden: boolean
  readonly registerPresets: boolean
  readonly registerPresetsOverridden: boolean
  readonly registerBackendCommands: boolean
  readonly registerBackendCommandsOverridden: boolean
  readonly experimentalAcpV2: boolean
  readonly experimentalAcpV2Overridden: boolean
  readonly sidebarIconPlacement: 'leading' | 'trailing'
  readonly sidebarIconPlacementOverridden: boolean
  readonly shellPathProbe: boolean
  readonly shellPathProbeOverridden: boolean
  readonly debug: boolean
  readonly debugOverridden: boolean
  readonly backends: readonly BackendRowState[]
}

type DraftEntry = { readonly kind: 'text'; readonly text: string } | { readonly kind: 'reset' }
type ParsedField = { readonly kind: 'set' | 'unset'; readonly value?: unknown }

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

function getPath(root: unknown, path: readonly string[]): unknown {
  let cur: unknown = root
  for (const k of path) {
    if (!isRec(cur) || !Object.hasOwn(cur, k)) return undefined
    cur = cur[k]
  }
  return cur
}

function hasPath(root: unknown, path: readonly string[]): boolean {
  let cur: unknown = root
  for (const k of path) {
    if (!isRec(cur) || !Object.hasOwn(cur, k)) return false
    cur = cur[k]
  }
  return true
}

function parseIntRange(text: string, min: number, max: number): ParsedField | undefined {
  const s = text.trim()
  if (s === '') return { kind: 'unset' }
  if (!/^-?\d+$/.test(s)) return undefined
  const n = Number(s)
  return Number.isSafeInteger(n) && n >= min && n <= max && !Object.is(n, -0) ? { kind: 'set', value: n } : undefined
}

function parseField(path: readonly string[], text: string): ParsedField | undefined {
  const k = path.length === 1 ? path[0] : (path.length === 3 && path[0] === 'backends' ? `b.${path[2]}` : '')
  if (k === 'maxConcurrentSessions' || k === 'b.idleTimeoutMs') return parseIntRange(text, 1, Number.MAX_SAFE_INTEGER)
  if (k === 'b.promptTimeoutMs') return parseIntRange(text, 0, MAX_PROMPT_TIMEOUT_MS)
  if (k === 'catalogCacheTtlMs') return parseIntRange(text, 0, MAX_TTL_MS)
  if (k === 'sidebarIconPlacement') return text === 'leading' || text === 'trailing' ? { kind: 'set', value: text } : undefined
  if (k === 'b.command') { const s = text.trim(); return s === '' ? { kind: 'unset' } : { kind: 'set', value: s } }
  if (k === 'includeBuiltins' || k === 'registerPresets' || k === 'registerBackendCommands' || k === 'experimentalAcpV2' || k === 'shellPathProbe' || k === 'debug' || k === 'b.enabled') {
    return text === 'true' ? { kind: 'set', value: true } : text === 'false' ? { kind: 'set', value: false } : undefined
  }
  return undefined
}

/** Staged settings controller backed by `ctx.configForms.get('acp-bridge')`. */
export class AcpSettingsController {
  private readonly drafts = new Map<string, { readonly path: readonly string[]; readonly draft: DraftEntry }>()
  private readonly listeners = new Set<() => void>()
  private readonly offScope: () => void
  private saving = false
  private failed = false
  private disposed = false
  private snapshot: AcpSettingsState

  constructor(private readonly scope: ConfigFormScope<Record<string, unknown>>) {
    this.snapshot = this.compute()
    this.offScope = scope.subscribe(() => { if (!this.disposed) this.publish() })
  }

  getSnapshot = (): AcpSettingsState => this.snapshot
  subscribe = (fn: () => void): (() => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn) } }
  dispose(): void { this.disposed = true; this.offScope(); this.listeners.clear() }

  edit = (path: readonly string[], text: string): void => {
    const snap = this.scope.getSnapshot()
    if (this.disposed || this.saving || snap.status !== 'ready' || !snap.writable) return
    const key = path.join('.')
    const parsed = parseField(path, text)
    const cur = this.accepted(snap, path)
    if (parsed !== undefined && (
      (parsed.kind === 'set' && Object.is(parsed.value, cur))
      || (parsed.kind === 'unset' && cur === undefined && !hasPath(snap.user, path))
    )) this.drafts.delete(key)
    else this.drafts.set(key, { path, draft: { kind: 'text', text } })
    this.failed = false
    this.publish()
  }

  resetField = (path: readonly string[]): void => {
    const snap = this.scope.getSnapshot()
    if (this.disposed || this.saving || snap.status !== 'ready' || !snap.writable) return
    const key = path.join('.')
    if (!hasPath(snap.user, path)) this.drafts.delete(key)
    else this.drafts.set(key, { path, draft: { kind: 'reset' } })
    this.failed = false
    this.publish()
  }

  discard = (): void => {
    if (this.disposed || this.saving) return
    this.drafts.clear()
    this.failed = false
    this.publish()
  }

  save = (): void => { void this.commit() }

  async commit(): Promise<boolean> {
    const cur = this.snapshot
    const snap = this.scope.getSnapshot()
    if (this.disposed || !cur.available || !cur.writable || !cur.dirty || cur.invalid || this.saving) return false
    const ops = this.pendingOps(snap)
    if (ops === undefined || ops.length === 0) return false
    this.saving = true
    this.failed = false
    this.publish()
    try {
      const ok = await this.scope.mutate(ops, snap.revision)
      if (this.disposed) return ok
      this.saving = false
      if (ok) { this.drafts.clear(); this.failed = false } else this.failed = true
      this.publish()
      return ok
    } catch {
      if (this.disposed) return false
      this.saving = false
      this.failed = true
      this.publish()
      return false
    }
  }

  private accepted(snap: ConfigFormSnapshot<Record<string, unknown>>, path: readonly string[]): unknown {
    const raw = getPath(snap.value, path)
    if (path.length === 1) {
      const k = path[0]!
      if (k === 'sidebarIconPlacement') return raw === 'leading' ? 'leading' : 'trailing'
      if (k === 'maxConcurrentSessions' || k === 'catalogCacheTtlMs') return typeof raw === 'number' ? raw : DEFAULTS[k]
      if (k === 'includeBuiltins' || k === 'registerPresets' || k === 'registerBackendCommands' || k === 'experimentalAcpV2') return raw !== false
      if (k === 'shellPathProbe' || k === 'debug') return raw === true
    }
    if (path.length === 3 && path[0] === 'backends') {
      if (path[2] === 'enabled') return raw !== false
      if (path[2] === 'command') return typeof raw === 'string' ? raw : undefined
      if (path[2] === 'idleTimeoutMs' || path[2] === 'promptTimeoutMs') return typeof raw === 'number' ? raw : undefined
    }
    return raw
  }

  private baseOf(snap: ConfigFormSnapshot<Record<string, unknown>>, path: readonly string[]): unknown {
    const raw = getPath(snap.base, path)
    if (raw !== undefined) return raw
    if (path.length === 1) return DEFAULTS[path[0]!]
    if (path.length === 3 && path[0] === 'backends' && path[2] === 'enabled') return true
    return undefined
  }

  private pendingOps(snap: ConfigFormSnapshot<Record<string, unknown>>): SettingsPathOp[] | undefined {
    const ops: SettingsPathOp[] = []
    for (const { path, draft } of this.drafts.values()) {
      if (draft.kind === 'reset') {
        if (hasPath(snap.user, path)) ops.push({ op: 'unset', path })
        continue
      }
      const parsed = parseField(path, draft.text)
      if (parsed === undefined) return undefined
      if (parsed.kind === 'unset') {
        if (hasPath(snap.user, path) || getPath(snap.value, path) !== undefined) ops.push({ op: 'unset', path })
      } else if (!Object.is(parsed.value, this.accepted(snap, path))) {
        ops.push({ op: 'set', path, value: parsed.value })
      }
    }
    return ops
  }

  private field(snap: ConfigFormSnapshot<Record<string, unknown>>, path: readonly string[], fmt: (v: unknown) => string): FieldState {
    const entry = this.drafts.get(path.join('.'))
    const over = hasPath(snap.user, path)
    if (entry === undefined) return { text: fmt(this.accepted(snap, path)), overridden: over, invalid: false }
    if (entry.draft.kind === 'reset') return { text: fmt(this.baseOf(snap, path)), overridden: false, invalid: false }
    return { text: entry.draft.text, overridden: over, invalid: parseField(path, entry.draft.text) === undefined }
  }

  private toggle(snap: ConfigFormSnapshot<Record<string, unknown>>, path: readonly string[]): [boolean, boolean] {
    const entry = this.drafts.get(path.join('.'))
    const over = hasPath(snap.user, path)
    if (entry === undefined) return [this.accepted(snap, path) === true, over]
    if (entry.draft.kind === 'reset') return [this.baseOf(snap, path) === true, false]
    return [entry.draft.text === 'true', over]
  }

  private compute(): AcpSettingsState {
    const snap = this.scope.getSnapshot()
    const available = snap.status === 'ready'
    const num = (v: unknown): string => (typeof v === 'number' ? String(v) : '')
    const str = (v: unknown): string => (typeof v === 'string' ? v : '')

    const maxConcurrentSessions = this.field(snap, ['maxConcurrentSessions'], num)
    const catalogCacheTtlMs = this.field(snap, ['catalogCacheTtlMs'], num)
    const [includeBuiltins, includeBuiltinsOverridden] = this.toggle(snap, ['includeBuiltins'])
    const [registerPresets, registerPresetsOverridden] = this.toggle(snap, ['registerPresets'])
    const [registerBackendCommands, registerBackendCommandsOverridden] = this.toggle(snap, ['registerBackendCommands'])
    const [experimentalAcpV2, experimentalAcpV2Overridden] = this.toggle(snap, ['experimentalAcpV2'])
    const [shellPathProbe, shellPathProbeOverridden] = this.toggle(snap, ['shellPathProbe'])
    const [debug, debugOverridden] = this.toggle(snap, ['debug'])
    const placeEntry = this.drafts.get('sidebarIconPlacement')
    const placeOver = hasPath(snap.user, ['sidebarIconPlacement'])
    const rawPlace = placeEntry === undefined
      ? this.accepted(snap, ['sidebarIconPlacement'])
      : placeEntry.draft.kind === 'reset'
        ? this.baseOf(snap, ['sidebarIconPlacement'])
        : placeEntry.draft.text
    const sidebarIconPlacement: 'leading' | 'trailing' = rawPlace === 'leading' ? 'leading' : 'trailing'
    const sidebarIconPlacementOverridden = placeEntry?.draft.kind === 'reset' ? false : placeOver

    const rawBackends = isRec(snap.value?.backends) ? snap.value.backends : {}
    const builtinIds = new Set(BUILTIN_SETTINGS_BACKENDS.map(b => b.id))
    const specs: Array<BuiltinBackendEntry & { builtin: boolean }> = [
      ...BUILTIN_SETTINGS_BACKENDS.map(b => ({ ...b, builtin: true })),
      ...Object.keys(rawBackends).filter(id => !builtinIds.has(id)).sort().map(id => {
        const e = isRec(rawBackends[id]) ? rawBackends[id] : undefined
        return {
          id,
          label: typeof e?.label === 'string' && e.label.trim() !== '' ? e.label.trim() : id,
          defaultCommand: typeof e?.command === 'string' ? e.command : '',
          builtin: false,
        }
      }),
    ]
    const backends: BackendRowState[] = specs.map(spec => {
      const [enabled, enabledOverridden] = this.toggle(snap, ['backends', spec.id, 'enabled'])
      return {
        ...spec,
        enabled,
        enabledOverridden,
        command: this.field(snap, ['backends', spec.id, 'command'], str),
        idleTimeoutMs: this.field(snap, ['backends', spec.id, 'idleTimeoutMs'], num),
        promptTimeoutMs: this.field(snap, ['backends', spec.id, 'promptTimeoutMs'], num),
      }
    })

    const invalid = maxConcurrentSessions.invalid || catalogCacheTtlMs.invalid
      || backends.some(b => b.command.invalid || b.idleTimeoutMs.invalid || b.promptTimeoutMs.invalid)
    const ops = available && !invalid ? this.pendingOps(snap) : undefined
    return {
      available,
      writable: available && snap.writable,
      dirty: available && (invalid || (ops !== undefined && ops.length > 0)),
      invalid,
      saving: this.saving,
      failed: this.failed,
      maxConcurrentSessions,
      catalogCacheTtlMs,
      includeBuiltins,
      includeBuiltinsOverridden,
      registerPresets,
      registerPresetsOverridden,
      registerBackendCommands,
      registerBackendCommandsOverridden,
      experimentalAcpV2,
      experimentalAcpV2Overridden,
      sidebarIconPlacement,
      sidebarIconPlacementOverridden,
      shellPathProbe,
      shellPathProbeOverridden,
      debug,
      debugOverridden,
      backends,
    }
  }

  private publish(): void {
    this.snapshot = this.compute()
    for (const fn of [...this.listeners]) fn()
  }
}

function tr(t: TranslateSeat | undefined, key: string, params?: Record<string, string | number>): string {
  if (typeof t === 'function') {
    const out = t(key, params)
    if (out !== key) return out
  }
  const tpl = EN[key] ?? key
  return params === undefined ? tpl : tpl.replace(/\{(\w+)\}/g, (_m, k: string) => String(params[k] ?? `{${k}}`))
}

const TOGGLE_ROWS = [
  { key: 'includeBuiltins', id: 'include-builtins', label: 'acpSettingsIncludeBuiltinsLabel', hint: 'acpSettingsIncludeBuiltinsHint' },
  { key: 'registerPresets', id: 'register-presets', label: 'acpSettingsRegisterPresetsLabel', hint: 'acpSettingsRegisterPresetsHint' },
  { key: 'registerBackendCommands', id: 'register-backend-commands', label: 'acpSettingsRegisterBackendCommandsLabel', hint: 'acpSettingsRegisterBackendCommandsHint' },
  { key: 'experimentalAcpV2', id: 'experimental-v2', label: 'acpSettingsExperimentalV2Label', hint: 'acpSettingsExperimentalV2Hint' },
  { key: 'shellPathProbe', id: 'shell-path-probe', label: 'acpSettingsShellPathProbeLabel', hint: 'acpSettingsShellPathProbeHint' },
  { key: 'debug', id: 'debug', label: 'acpSettingsDebugLabel', hint: 'acpSettingsDebugHint' },
] as const

function createPluginSettingsComponent(React: ReactLike, ctrl: AcpSettingsController, prim?: DshUiPrimitives) {
  const h = React.createElement
  return function AcpPluginSettings(props: Record<string, unknown>): unknown {
    const t = typeof props.t === 'function' ? (props.t as TranslateSeat) : undefined
    const s = React.useSyncExternalStore(ctrl.subscribe, ctrl.getSnapshot)
    const disabled = !s.writable || s.saving
    const overText = tr(t, 'acpSettingsOverridden')
    const resetText = tr(t, 'acpSettingsReset')

    const resetBtn = (over: boolean, onReset: () => void, withTag = true) => !over ? null : [
      withTag ? (prim?.Tag !== undefined ? h(prim.Tag, { key: 'tag', tone: 'neutral' }, overText) : h('span', { key: 'tag', className: 'acp-settings-badge' }, overText)) : null,
      prim?.Button !== undefined
        ? h(prim.Button, { key: 'rst', size: 'sm', variant: 'ghost', disabled, onClick: onReset }, resetText)
        : h('button', { key: 'rst', type: 'button', className: 'acp-settings-reset', disabled, onClick: onReset }, resetText),
    ]

    const toggleEl = (id: string, checked: boolean, label: string, onChange: (v: boolean) => void) =>
      prim?.Switch !== undefined
        ? h(prim.Switch, { checked, disabled, label, onChange })
        : h('input', { id, type: 'checkbox', checked, disabled, 'aria-label': label, onChange: (e: { target?: { checked?: boolean } }) => onChange(Boolean(e.target?.checked)) })

    const numField = (id: string, path: readonly string[], field: FieldState, labelKey: string, hintKey: string, invalidKey: string, placeholder: string) =>
      h('div', { key: id, className: 'acp-settings-limit' },
        prim?.SettingsValueField !== undefined
          ? h(prim.SettingsValueField, {
            id, label: tr(t, labelKey), hint: tr(t, hintKey),
            overriddenLabel: overText, resetLabel: resetText, invalidLabel: tr(t, invalidKey),
            numeric: true, disabled, ...field,
            onEdit: (v: string) => ctrl.edit(path, v), onReset: () => ctrl.resetField(path),
          })
          : h('div', { className: 'acp-settings-field' },
            h('div', { className: 'acp-settings-row-head' },
              h('label', { htmlFor: id, className: 'acp-settings-row-title' }, tr(t, labelKey)),
              resetBtn(field.overridden, () => ctrl.resetField(path)),
            ),
            h('input', {
              id, type: 'text', inputMode: 'numeric', className: 'acp-settings-input',
              value: field.text, placeholder, disabled, 'aria-invalid': field.invalid || undefined,
              onChange: (e: { target?: { value?: string } }) => ctrl.edit(path, e.target?.value ?? ''),
            }),
            h('p', { className: field.invalid ? 'acp-settings-error' : 'acp-settings-row-hint', ...(field.invalid ? { role: 'alert' } : {}) }, tr(t, field.invalid ? invalidKey : hintKey)),
          ),
      )

    const switchRow = (id: string, path: readonly string[], label: string, hint: string, checked: boolean, over: boolean) =>
      h('div', { key: id, className: 'acp-settings-row' },
        h('div', { className: 'acp-settings-row-text' },
          h('div', { className: 'acp-settings-row-head' },
            h('label', { className: 'acp-settings-row-title', htmlFor: id }, label),
            resetBtn(over, () => ctrl.resetField(path)),
          ),
          h('p', { className: 'acp-settings-row-hint' }, hint),
        ),
        h('div', { className: 'acp-settings-row-control' }, toggleEl(id, checked, label, v => ctrl.edit(path, v ? 'true' : 'false'))),
      )

    const placementRow = h('div', { key: 'sidebarIconPlacement', className: 'acp-settings-row' },
      h('div', { className: 'acp-settings-row-text' },
        h('div', { className: 'acp-settings-row-head' },
          h('label', { className: 'acp-settings-row-title', htmlFor: 'plugin-config-acp-icon' }, tr(t, 'acpSettingsSidebarIconLabel')),
          resetBtn(s.sidebarIconPlacementOverridden, () => ctrl.resetField(['sidebarIconPlacement'])),
        ),
        h('p', { className: 'acp-settings-row-hint' }, tr(t, 'acpSettingsSidebarIconHint')),
      ),
      h('div', { className: 'acp-settings-row-control' },
        h('select', {
          id: 'plugin-config-acp-icon', className: 'acp-settings-select', value: s.sidebarIconPlacement, disabled,
          onChange: (e: { target?: { value?: string } }) => ctrl.edit(['sidebarIconPlacement'], e.target?.value ?? 'trailing'),
        },
          h('option', { value: 'trailing' }, tr(t, 'acpSettingsSidebarIconTrailing')),
          h('option', { value: 'leading' }, tr(t, 'acpSettingsSidebarIconLeading')),
        ),
      ),
    )

    const limits = h('section', { className: 'acp-settings-section' },
      h('h4', { className: 'acp-settings-heading' }, tr(t, 'acpSettingsLimitsTitle')),
      h('div', { className: 'acp-settings-limits' },
        numField('plugin-config-acp-max-concurrent', ['maxConcurrentSessions'], s.maxConcurrentSessions, 'acpSettingsMaxConcurrentLabel', 'acpSettingsMaxConcurrentHint', 'acpSettingsMaxConcurrentInvalid', '4'),
        numField('plugin-config-acp-catalog-ttl', ['catalogCacheTtlMs'], s.catalogCacheTtlMs, 'acpSettingsCatalogTtlLabel', 'acpSettingsCatalogTtlHint', 'acpSettingsCatalogTtlInvalid', '86400000'),
      ),
    )

    const general = h('section', { className: 'acp-settings-section' },
      h('h4', { className: 'acp-settings-heading' }, tr(t, 'acpSettingsGeneralTitle')),
      h('div', { className: 'acp-settings-list' },
        ...TOGGLE_ROWS.slice(0, 2).map(r => switchRow(`plugin-config-acp-${r.id}`, [r.key], tr(t, r.label), tr(t, r.hint), s[r.key], s[`${r.key}Overridden`])),
        placementRow,
        ...TOGGLE_ROWS.slice(2).map(r => switchRow(`plugin-config-acp-${r.id}`, [r.key], tr(t, r.label), tr(t, r.hint), s[r.key], s[`${r.key}Overridden`])),
      ),
    )

    const backends = h('section', { className: 'acp-settings-section' },
      h('h4', { className: 'acp-settings-heading' }, tr(t, 'acpSettingsBackendsTitle')),
      h('p', { className: 'acp-settings-row-hint' }, tr(t, 'acpSettingsBackendsHint')),
      h('div', { className: 'acp-settings-backends' }, ...s.backends.map(b => {
        const cmdId = `plugin-config-acp-b-${b.id}-cmd`
        const idleId = `plugin-config-acp-b-${b.id}-idle`
        const promptId = `plugin-config-acp-b-${b.id}-prompt`
        return h('div', { key: b.id, className: 'acp-settings-backend', 'data-acp-settings-backend': b.id },
          h('div', { className: 'acp-settings-backend-head' },
            h('div', { className: 'acp-settings-row-head' },
              h('strong', { className: 'acp-settings-row-title' }, b.label),
              h('code', { className: 'acp-settings-code' }, b.id),
              resetBtn(b.enabledOverridden, () => ctrl.resetField(['backends', b.id, 'enabled'])),
            ),
            toggleEl(`plugin-config-acp-b-${b.id}-en`, b.enabled, tr(t, 'acpSettingsBackendEnabledLabel', { label: b.label }), v => ctrl.edit(['backends', b.id, 'enabled'], v ? 'true' : 'false')),
          ),
          b.enabled ? h('div', { className: 'acp-settings-backend-fields' },
            h('div', { className: 'acp-settings-field' },
              h('div', { className: 'acp-settings-row-head' },
                h('label', { htmlFor: cmdId, className: 'acp-settings-field-label' }, tr(t, 'acpSettingsBackendCommandLabel')),
                resetBtn(b.command.overridden, () => ctrl.resetField(['backends', b.id, 'command']), false),
              ),
              h('input', {
                id: cmdId, type: 'text', className: 'acp-settings-input', value: b.command.text, disabled,
                placeholder: b.defaultCommand === '' ? undefined : tr(t, 'acpSettingsBackendCommandPlaceholder', { command: b.defaultCommand }),
                onChange: (e: { target?: { value?: string } }) => ctrl.edit(['backends', b.id, 'command'], e.target?.value ?? ''),
              }),
            ),
            h('div', { className: 'acp-settings-field' },
              h('div', { className: 'acp-settings-row-head' },
                h('label', { htmlFor: idleId, className: 'acp-settings-field-label' }, tr(t, 'acpSettingsBackendIdleLabel')),
                resetBtn(b.idleTimeoutMs.overridden, () => ctrl.resetField(['backends', b.id, 'idleTimeoutMs']), false),
              ),
              h('input', {
                id: idleId, type: 'text', inputMode: 'numeric', className: 'acp-settings-input', value: b.idleTimeoutMs.text,
                placeholder: '600000', disabled, 'aria-invalid': b.idleTimeoutMs.invalid || undefined,
                onChange: (e: { target?: { value?: string } }) => ctrl.edit(['backends', b.id, 'idleTimeoutMs'], e.target?.value ?? ''),
              }),
              b.idleTimeoutMs.invalid ? h('p', { className: 'acp-settings-error', role: 'alert' }, tr(t, 'acpSettingsBackendIdleInvalid')) : null,
            ),
            h('div', { className: 'acp-settings-field' },
              h('div', { className: 'acp-settings-row-head' },
                h('label', { htmlFor: promptId, className: 'acp-settings-field-label' }, tr(t, 'acpSettingsBackendPromptTimeoutLabel')),
                resetBtn(b.promptTimeoutMs.overridden, () => ctrl.resetField(['backends', b.id, 'promptTimeoutMs']), false),
              ),
              h('input', {
                id: promptId, type: 'text', inputMode: 'numeric', className: 'acp-settings-input', value: b.promptTimeoutMs.text,
                placeholder: '600000', disabled, 'aria-invalid': b.promptTimeoutMs.invalid || undefined,
                onChange: (e: { target?: { value?: string } }) => ctrl.edit(['backends', b.id, 'promptTimeoutMs'], e.target?.value ?? ''),
              }),
              b.promptTimeoutMs.invalid ? h('p', { className: 'acp-settings-error', role: 'alert' }, tr(t, 'acpSettingsBackendPromptTimeoutInvalid')) : null,
            ),
          ) : null,
        )
      })),
    )

    const labels = {
      unavailable: tr(t, 'acpSettingsUnavailable'),
      readOnly: tr(t, 'acpSettingsReadOnly'),
      saveFailed: tr(t, 'acpSettingsSaveFailed'),
      save: tr(t, 'acpSettingsSave'),
      saving: tr(t, 'acpSettingsSaving'),
    }
    if (prim?.SettingsForm !== undefined) {
      return h(prim.SettingsForm, { labels, state: s, onSave: ctrl.save, onDiscard: ctrl.discard }, limits, general, backends)
    }
    if (!s.available) return h('p', { role: 'status', className: 'acp-settings-row-hint' }, labels.unavailable)
    return h('div', { className: 'acp-settings-fallback', 'data-acp-plugin-settings': ACP_SETTINGS_NS },
      !s.writable ? h('p', { role: 'status', className: 'acp-settings-row-hint' }, labels.readOnly) : null,
      s.failed ? h('p', { role: 'alert', className: 'acp-settings-error' }, labels.saveFailed) : null,
      limits, general, backends,
      s.dirty ? h('div', { className: 'acp-settings-actions' },
        h('button', { type: 'button', disabled: s.saving, onClick: ctrl.discard }, tr(t, 'acpSettingsDiscard')),
        h('button', { type: 'button', disabled: disabled || s.invalid, onClick: ctrl.save }, s.saving ? labels.saving : labels.save),
      ) : null,
    )
  }
}

/** Register the ACP Bridge configuration card into DSH's `plugins.bundle.config` slot. */
export function registerPluginSettings(
  ctx: PluginSettingsContext,
  React: ReactLike,
  bundleKey: string,
  localeNamespace: string,
  primitives?: DshUiPrimitives,
  onSidebarIconPlacement?: (placement: 'leading' | 'trailing') => void,
): AcpSettingsController | undefined {
  if (ctx.configForms === undefined || typeof ctx.configForms.get !== 'function') return undefined
  const scope = ctx.configForms.get<Record<string, unknown>>(ACP_SETTINGS_NS)
  const controller = new AcpSettingsController(scope)
  const syncPlacement = (): void => {
    const snap = scope.getSnapshot()
    if (snap.status !== 'ready') return
    const p = snap.value?.sidebarIconPlacement
    if (p === 'leading' || p === 'trailing') onSidebarIconPlacement?.(p)
  }
  const offPlacement = scope.subscribe(syncPlacement)
  syncPlacement()

  const component = createPluginSettingsComponent(React, controller, primitives)
  const mountSlot = (): (() => void) => {
    const handle = ctx.slots.inject(PLUGIN_BUNDLE_CONFIG_SLOT, () => ctx.slots.register({
      name: PLUGIN_BUNDLE_CONFIG_SLOT, key: bundleKey, locale: localeNamespace,
    }, component))
    return typeof handle === 'function' ? (handle as () => void) : () => {}
  }
  const disposeSlot = typeof ctx.configForms.whileServed === 'function'
    ? ctx.configForms.whileServed([ACP_SETTINGS_NS], mountSlot)
    : mountSlot()

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => { disposeSlot(); offPlacement(); controller.dispose() }, 'acp-bridge: plugin settings page')
  }
  return controller
}
