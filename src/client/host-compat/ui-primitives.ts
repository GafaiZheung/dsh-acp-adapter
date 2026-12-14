/**
 * Safe runtime bridge to DSH's baseline `@deepseek-ai/dsh-client-ui-primitives`.
 *
 * DSH exposes `@deepseek-ai/dsh-client-ui-primitives` directly in the host
 * `__ModuleLoader__` static module table alongside `react`. Resolving it
 * through the client factory's `requireFn` lets our UI components render with
 * DSH's native `Button`, `Menu`, `StateDot`, `Tooltip`, and icons without
 * bundling duplicate copies, while remaining safely optional in minimal unit
 * test harnesses that only mock `react`.
 */

export type DshStateDotState = 'done' | 'ongoing' | 'warning' | 'error' | 'idle'

export type DshMenuEntry =
  | { readonly type: 'separator'; readonly id: string }
  | { readonly type: 'label'; readonly id: string; readonly text: string }
  | {
    readonly id: string
    readonly label: unknown
    readonly icon?: unknown
    readonly disabled?: boolean
    readonly danger?: boolean
    readonly shortcut?: string
  }

export type DshTagTone = 'neutral' | 'info' | 'success' | 'warning' | 'error'

export interface DshMenuProps {
  readonly open: boolean
  readonly onClose: () => void
  readonly anchor: unknown
  readonly items?: readonly DshMenuEntry[]
  readonly onSelect?: (id: string) => void
  readonly children?: unknown
  readonly portal?: boolean
  readonly autoFocus?: boolean
  readonly dense?: boolean
  readonly align?: 'start' | 'center' | 'end'
  readonly side?: 'top' | 'bottom' | 'left' | 'right'
  readonly className?: string
  readonly listClassName?: string
}

export interface DshTagProps {
  readonly tone?: DshTagTone
  readonly className?: string
  readonly children?: unknown
}

export interface DshUiPrimitives {
  readonly Button?: unknown
  readonly Input?: unknown
  readonly Pill?: unknown
  readonly Menu?: unknown
  readonly SettingsForm?: unknown
  readonly SettingsValueField?: unknown
  readonly StateDot?: unknown
  readonly Switch?: unknown
  readonly Tag?: unknown
  readonly Tooltip?: unknown
  readonly IconChecklistOutlineRegular?: unknown
  readonly IconChevronDownOutlineRegular?: unknown
  readonly IconChevronUpOutlineRegular?: unknown
  readonly IconCopyOutlineRegular?: unknown
  readonly IconInfoOutlineRegular?: unknown
  readonly IconNewChatOutlineRegular?: unknown
  readonly IconPauseOutlineRegular?: unknown
  readonly IconPlayOutlineRegular?: unknown
  readonly IconRefreshOutlineRegular?: unknown
  readonly IconWarningOutlineRegular?: unknown
}

const PRIMITIVES_MODULE_ID = '@deepseek-ai/dsh-client-ui-primitives'

/** Best-effort resolution of DSH's shared UI primitives from the host loader. */
export function resolveHostUiPrimitives(requireFn: (id: string) => unknown): DshUiPrimitives | undefined {
  try {
    const loaded = requireFn(PRIMITIVES_MODULE_ID)
    if (loaded !== null && typeof loaded === 'object') {
      return loaded as DshUiPrimitives
    }
  } catch {
    // Minimal test environments only supply `react`; components fall back cleanly.
  }
  return undefined
}
