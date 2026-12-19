/**
 * Backend registry and dialect matcher.
 *
 * Centralizes built-in descriptors, alias lookup, and dialect selection so the
 * ACP client, Bridge, and Composer never hardcode vendor checks.
 */
import { BUILTIN_DESCRIPTORS, BUILTIN_DESCRIPTOR_MAP, BUILTIN_DIALECTS } from './builtins/index'
import type { BackendDescriptor, BackendDialect, DialectMatchContext } from './types'
import { extractPlanStepsFromTool } from '../shared/plan-model'
import { BUILTIN_COMPANION_RULES } from '../shared/question-model'
import type { CompanionFieldRule } from '../shared/question-model'

const GENERIC_DIALECT: BackendDialect = {
  id: 'generic',
  matches: () => true,
  quirks: {
    recycleAfterCancel: false,
    stderrNoisePatterns: [/UNDICI-EHPA|--trace-warnings/u],
  },
  extractPlanFromToolCall(input) {
    return extractPlanStepsFromTool(input)
  },
}

const DIALECT_BY_ID: Readonly<Record<string, BackendDialect>> = Object.freeze(
  Object.fromEntries([
    ...BUILTIN_DIALECTS.map(dialect => [dialect.id, dialect] as const),
    [GENERIC_DIALECT.id, GENERIC_DIALECT] as const,
  ]),
)

const ALIAS_MAP: Readonly<Record<string, BackendDescriptor>> = Object.freeze(
  Object.fromEntries(
    BUILTIN_DESCRIPTORS.flatMap(descriptor => [
      [descriptor.id, descriptor] as const,
      ...(descriptor.aliases ?? []).map(alias => [alias, descriptor] as const),
    ]),
  ),
)

/** Find a built-in backend descriptor by id or known alias (`agy` → `antigravity`, `claude` → `claude-code`). */
export function findBuiltinDescriptor(id: string): BackendDescriptor | undefined {
  return BUILTIN_DESCRIPTOR_MAP[id] ?? ALIAS_MAP[id]
}

/** Resolve the best dialect by explicit override, negotiated `agentInfo`, or `backendId`. */
export function resolveBackendDialect(
  context: DialectMatchContext & { readonly explicitDialect?: string },
): BackendDialect {
  if (context.explicitDialect !== undefined && context.explicitDialect !== 'auto') {
    const explicit = DIALECT_BY_ID[context.explicitDialect]
    if (explicit !== undefined) return explicit
  }
  // Prefer matching on negotiated `agentInfo` first so custom backend ids running
  // a known adapter (e.g., `codex-work` running `@agentclientprotocol/codex-acp`)
  // automatically inherit the right dialect.
  if (context.agentInfo !== undefined) {
    for (const dialect of BUILTIN_DIALECTS) {
      if (dialect.matches({ backendId: '', agentInfo: context.agentInfo })) return dialect
    }
  }
  for (const dialect of BUILTIN_DIALECTS) {
    if (dialect.matches(context)) return dialect
  }
  return GENERIC_DIALECT
}

/** Whether the resolved dialect recommends recycling the CLI after a cancelled prompt. */
export function shouldRecycleAfterCancel(
  dialect: BackendDialect,
  version: string | undefined,
): boolean {
  const policy = dialect.quirks?.recycleAfterCancel
  if (typeof policy === 'function') return policy(version)
  return policy === true
}

/** Filter benign stderr lines (e.g. Node experimental proxy warnings) according to dialect quirks. */
export function filterStderrNoise(stderr: string | undefined, dialect?: BackendDialect): string {
  if (stderr === undefined || stderr === '') return ''
  const patterns = dialect?.quirks?.stderrNoisePatterns ?? GENERIC_DIALECT.quirks?.stderrNoisePatterns ?? []
  if (patterns.length === 0) return stderr
  return stderr
    .split(/\r?\n/u)
    .filter(line => !patterns.some(pattern => pattern.test(line)))
    .join('\n')
}

/** All companion question field folding rules (ordered with dialect's rule first if present). */
export function companionRulesFor(dialect?: BackendDialect): readonly CompanionFieldRule[] {
  const preferred = dialect?.companionFieldRule
  if (preferred === undefined) return BUILTIN_COMPANION_RULES
  return [preferred, ...BUILTIN_COMPANION_RULES.filter(rule => rule.id !== preferred.id)]
}

export { BUILTIN_DESCRIPTORS, BUILTIN_DESCRIPTOR_MAP, BUILTIN_DIALECTS, GENERIC_DIALECT }
