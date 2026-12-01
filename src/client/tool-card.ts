/**
 * Client-side renderer for `acp_tool` calls & results.
 * Delegates to the kind-aware native `tool.call.toolview` registry with ErrorBoundary protection.
 */
import type { ClientContextLike } from './index'
import type { ReactBoundaryRuntime } from './host-compat/error-boundary'
import { createKindAwareToolCard } from './tool-views/registry'

export function createToolCard(
  React: ReactBoundaryRuntime & {
    useSyncExternalStore<T>(subscribe: (notify: () => void) => () => void, snapshot: () => T): T
  },
  ctx: ClientContextLike,
) {
  return createKindAwareToolCard(React, ctx)
}
