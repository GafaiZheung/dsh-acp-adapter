/**
 * Re-exports companion-field matching from the shared zero-Node question model.
 */
import { BUILTIN_COMPANION_RULES, isCodexOtherChoice, resolveChoiceNotes } from '../shared/question-model'
import type { CompanionFieldRule } from '../shared/question-model'

export { isCodexOtherChoice }

/** Link backend-specific companion fields to the native choice input. */
export function choiceNotes(
  properties: Record<string, unknown>,
  required: readonly unknown[] = [],
  rules: readonly CompanionFieldRule[] = BUILTIN_COMPANION_RULES,
): Map<string, { id: string; customChoiceValue?: string }> {
  return resolveChoiceNotes(properties, required, rules)
}
