/**
 * Host compatibility adapter for DSH session `contextPressure` / `contextBreakdown` projections.
 */
import type { Observable } from './model-directory-bridge'

export interface ContextPressure {
  pressureTokens: number
  contextWindow: number
}

export interface ProjectionsFace {
  faceOf(key: string): Observable<unknown>
}

export function installAcpContextProjections(
  projections: ProjectionsFace,
  state: {
    getSnapshot(): { readonly route?: unknown }
    subscribe(notify: () => void): () => void
    getContextPressure(): ContextPressure | undefined
  },
): () => void {
  if (typeof projections?.faceOf !== 'function') return () => {}
  const original = projections.faceOf
  const withAcp = (key: 'contextPressure' | 'contextBreakdown', read: () => unknown): Observable<unknown> => {
    const native = original.call(projections, key)
    return {
      getSnapshot: () => (state.getSnapshot().route === undefined ? native.getSnapshot() : read()),
      subscribe: notify => {
        const stopNative = native.subscribe(notify)
        const stopAcp = state.subscribe(notify)
        return () => {
          stopNative()
          stopAcp()
        }
      },
    }
  }
  const pressure = withAcp('contextPressure', state.getContextPressure)
  const breakdown = withAcp('contextBreakdown', () => undefined)
  const faceOf = (key: string) =>
    key === 'contextPressure' ? pressure : key === 'contextBreakdown' ? breakdown : original.call(projections, key)
  projections.faceOf = faceOf
  return () => {
    if (projections.faceOf === faceOf) projections.faceOf = original
  }
}
