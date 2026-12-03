/**
 * Safe client-side i18n compatibility bridge for ACP agent preset descriptions.
 *
 * DSH's `AgentPresetRegistry` stores one string `description` per custom/plugin
 * preset and `dsh-client-ui-agent-preset` only runs built-in dictionary lookups
 * for DSH's 4 shipped ids (`standard`, `ptc`, `minimal`, `cordis`). While the
 * Host already localizes ACP preset descriptions using DSH's `locale` setting,
 * the browser's active `ctx.locale` can still differ when `locale.preference`
 * is unset ("follow browser") or immediately after a live language switch.
 *
 * Wrapping `remote.agentPresets.list` behind capability probes translates ACP
 * preset descriptions on the fly using `ctx.locale.bind(namespace)` while
 * leaving all non-ACP presets completely untouched.
 */
import {
  builtinBackendIdForPreset,
  classifyPresetDescriptionReadiness,
  isBridgePresetDescription,
  presetDescriptionKey,
} from '../../shared/preset-descriptions'

interface PresetRowLike {
  readonly id: string
  readonly isDefault?: boolean
  readonly name?: string
  readonly description?: string
  readonly broken?: string
  readonly [key: string]: unknown
}

type AgentPresetsListResult =
  | { readonly ok: true; readonly value: { readonly presets: readonly PresetRowLike[] } }
  | { readonly ok: false; readonly error: unknown }

interface AgentPresetsRemoteLike {
  list(...args: unknown[]): Promise<AgentPresetsListResult>
}

export interface PresetI18nBridgeContext {
  locale: {
    bind?(namespace: string): (key: string, params?: Record<string, string | number>) => string
  }
  remote?: {
    agentPresets?: AgentPresetsRemoteLike
  }
  effect?(body: () => () => void, label?: string): unknown
}

const CORDIS_ORIGINAL = Symbol.for('cordis.original')

function unwrapCordisProxy<T extends object>(value: T): T {
  const original = (value as Record<symbol, unknown>)[CORDIS_ORIGINAL]
  return original !== null && typeof original === 'object' ? (original as T) : value
}

function localizePresetRow(
  row: PresetRowLike,
  translate: (key: string, params?: Record<string, string | number>) => string,
): PresetRowLike {
  const builtinId = builtinBackendIdForPreset(row.id)
  const label = (typeof row.name === 'string' && row.name.trim() !== '') ? row.name.trim() : row.id
  let backendId: string | undefined
  if (builtinId !== undefined) {
    backendId = builtinId
  } else if (row.id.startsWith('acp-') && isBridgePresetDescription(row.description, label)) {
    backendId = row.id.slice('acp-'.length)
  } else {
    return row
  }

  const readiness = classifyPresetDescriptionReadiness(row.description)
  const key = presetDescriptionKey(backendId, readiness)
  const translated = translate(key, { label })
  if (translated === key || translated === row.description) return row
  return { ...row, description: translated }
}

/**
 * Wrap `ctx.remote.agentPresets.list` so ACP preset descriptions follow DSH's
 * active browser locale. Restores the exact original property on disposal.
 */
export function installPresetI18nBridge(ctx: PresetI18nBridgeContext, localeNamespace: string): () => void {
  const remoteFace = ctx.remote?.agentPresets
  if (remoteFace === null || remoteFace === undefined || typeof remoteFace !== 'object') return () => {}
  if (typeof ctx.locale.bind !== 'function') return () => {}

  const target = unwrapCordisProxy(remoteFace)
  const originalList = target.list
  if (typeof originalList !== 'function') return () => {}

  const hadOwn = Object.prototype.hasOwnProperty.call(target, 'list')
  const ownDesc = hadOwn ? Object.getOwnPropertyDescriptor(target, 'list') : undefined
  const translate = ctx.locale.bind(localeNamespace)

  const wrappedList = async function (this: unknown, ...args: unknown[]): Promise<AgentPresetsListResult> {
    const result = await Reflect.apply(originalList, this, args)
    if (result === null || result === undefined || typeof result !== 'object' || !result.ok) return result
    const presets = result.value?.presets
    if (!Array.isArray(presets)) return result
    let changed = false
    const localized = presets.map(row => {
      const next = localizePresetRow(row, translate)
      if (next !== row) changed = true
      return next
    })
    return changed ? { ...result, value: { ...result.value, presets: localized } } : result
  }

  try {
    Object.defineProperty(target, 'list', {
      value: wrappedList,
      configurable: true,
      writable: true,
      enumerable: ownDesc?.enumerable ?? true,
    })
  } catch {
    return () => {}
  }

  const restore = (): void => {
    if (target.list !== wrappedList) return
    try {
      if (hadOwn && ownDesc !== undefined) {
        Object.defineProperty(target, 'list', ownDesc)
      } else {
        Reflect.deleteProperty(target, 'list')
      }
    } catch {
      // Best-effort restore on teardown.
    }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => restore, 'acp-bridge: preset i18n bridge')
  }
  return restore
}
