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
  const hadOwn = Object.prototype.hasOwnProperty.call(projections, 'faceOf')
  const originalDesc = hadOwn ? Object.getOwnPropertyDescriptor(projections, 'faceOf') : undefined
  const original = hadOwn ? originalDesc?.value : projections.faceOf
  if (typeof original !== 'function') return () => {}

  let disposed = false
  const withAcp = (key: 'contextPressure' | 'contextBreakdown', read: () => unknown): Observable<unknown> => {
    const native = original.call(projections, key)
    return {
      getSnapshot: () => {
        if (disposed) return native.getSnapshot()
        try {
          return state.getSnapshot().route === undefined ? native.getSnapshot() : read()
        } catch {
          return native.getSnapshot()
        }
      },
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
  const faceOf = function (this: ProjectionsFace, key: string) {
    if (disposed) return original.call(this, key)
    return key === 'contextPressure' ? pressure : key === 'contextBreakdown' ? breakdown : original.call(this, key)
  }
  Object.defineProperty(projections, 'faceOf', {
    value: faceOf,
    configurable: true,
    writable: true,
    enumerable: hadOwn ? (originalDesc?.enumerable ?? true) : false,
  })
  return () => {
    disposed = true
    const currentOwn = Object.getOwnPropertyDescriptor(projections, 'faceOf')
    if (currentOwn?.value !== faceOf) return
    if (hadOwn && originalDesc !== undefined) {
      Object.defineProperty(projections, 'faceOf', originalDesc)
    } else {
      delete (projections as unknown as Record<string, unknown>)['faceOf']
    }
  }
}
