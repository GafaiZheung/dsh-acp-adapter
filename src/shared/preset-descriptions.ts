/**
 * Shared concise preset description copy and locale helpers used by both Host
 * (`src/backend-guidance.ts` / `src/presets.ts`) and Client (`src/client/host-compat/preset-i18n-bridge.ts`).
 *
 * Keeps preset descriptions concise (matching DSH's own built-in presets) and
 * backed by the single-source-of-truth `locale/en.json` and `locale/zh.json`
 * dictionaries so Host registration and live Client locale switches never drift.
 */
import en from '../../locale/en.json'
import zh from '../../locale/zh.json'

export type PresetLocale = 'en' | 'zh'
export type PresetReadiness = 'unknown' | 'ready' | 'missing' | 'error'

const PRESET_DICTS: Readonly<Record<PresetLocale, Readonly<Record<string, string>>>> = {
  en: en as unknown as Record<string, string>,
  zh: zh as unknown as Record<string, string>,
}

const BUILTIN_DESCRIPTION_KEY: Readonly<Record<string, string>> = {
  codex: 'acpPresetCodexDescription',
  'claude-code': 'acpPresetClaudeCodeDescription',
  claude: 'acpPresetClaudeCodeDescription',
  antigravity: 'acpPresetAntigravityDescription',
  agy: 'acpPresetAntigravityDescription',
  opencode: 'acpPresetOpencodeDescription',
}

/** Built-in preset ids mapped to canonical built-in backend ids. */
const BUILTIN_PRESET_BACKEND: Readonly<Record<string, string>> = {
  'acp-codex': 'codex',
  'acp-claude-code': 'claude-code',
  'acp-antigravity': 'antigravity',
  'acp-opencode': 'opencode',
}

/** Normalize any BCP-47/POSIX locale tag (e.g. `zh-CN`, `zh_Hans`, `en_US.UTF-8`) to `zh` or `en`. */
export function normalizePresetLocale(locale: string | undefined): PresetLocale {
  if (typeof locale !== 'string') return 'en'
  const normalized = locale.trim().toLowerCase()
  return normalized === 'zh' || normalized.startsWith('zh-') || normalized.startsWith('zh_') ? 'zh' : 'en'
}

/** Resolve the i18n dictionary key for a backend preset's description. */
export function presetDescriptionKey(backendId: string, readiness?: PresetReadiness): string {
  if (readiness === 'missing') return 'acpPresetMissingDescription'
  if (readiness === 'error') return 'acpPresetErrorDescription'
  return BUILTIN_DESCRIPTION_KEY[backendId] ?? 'acpPresetCustomDescription'
}

/** Format one concise, localized preset description sentence. */
export function formatPresetDescription(
  backend: { readonly id: string; readonly label?: string },
  readiness?: PresetReadiness,
  locale?: string,
): string {
  const lang = normalizePresetLocale(locale)
  const dict = PRESET_DICTS[lang]
  const key = presetDescriptionKey(backend.id, readiness)
  const template = dict[key] ?? PRESET_DICTS.en[key] ?? ''
  const label = backend.label?.trim() || backend.id
  return template.replace(/\{label\}/g, label)
}

/** Map a built-in ACP preset id (`acp-codex`, …) to its backend id. */
export function builtinBackendIdForPreset(presetId: string): string | undefined {
  return BUILTIN_PRESET_BACKEND[presetId]
}

/** Detect whether a Host-emitted preset description indicates missing/error readiness in any shipped locale. */
export function classifyPresetDescriptionReadiness(description: string | undefined): PresetReadiness {
  if (description === undefined) return 'ready'
  const trimmed = description.trim()
  if (trimmed === PRESET_DICTS.en.acpPresetMissingDescription || trimmed === PRESET_DICTS.zh.acpPresetMissingDescription) {
    return 'missing'
  }
  if (trimmed === PRESET_DICTS.en.acpPresetErrorDescription || trimmed === PRESET_DICTS.zh.acpPresetErrorDescription) {
    return 'error'
  }
  return 'ready'
}

/** Check whether a preset description matches our bridge's custom-backend template in any shipped locale. */
export function isBridgePresetDescription(description: string | undefined, label: string): boolean {
  if (description === undefined) return false
  const trimmed = description.trim()
  for (const lang of ['en', 'zh'] as const) {
    const dict = PRESET_DICTS[lang]
    if (trimmed === dict.acpPresetMissingDescription || trimmed === dict.acpPresetErrorDescription) return true
    const custom = (dict.acpPresetCustomDescription ?? '').replace(/\{label\}/g, label)
    if (custom !== '' && trimmed === custom) return true
    for (const key of Object.values(BUILTIN_DESCRIPTION_KEY)) {
      if (trimmed === dict[key]) return true
    }
  }
  return false
}
