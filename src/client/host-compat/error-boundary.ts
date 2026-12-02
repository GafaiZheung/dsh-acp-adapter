/**
 * Fault-tolerant React ErrorBoundary wrapper for DSH native `tool.call.toolview` adapters.
 *
 * Never bundles React; uses the host `React.Component` when available and safely
 * passes through minimal test React mocks (which often omit `Component`).
 */

export interface ReactBoundaryRuntime {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
  Component?: new (props: Record<string, unknown>) => {
    props: Record<string, unknown>
    state: Record<string, unknown>
    render(): unknown
  }
}

interface BoundaryClass {
  new (props: Record<string, unknown>): {
    props: Record<string, unknown>
    state: Record<string, unknown>
    render(): unknown
  }
  getDerivedStateFromError?(error: unknown): Record<string, unknown>
  getDerivedStateFromProps?(nextProps: Record<string, unknown>, prevState: Record<string, unknown>): Record<string, unknown> | null
}

const boundaryCache = new WeakMap<object, BoundaryClass>()

export function createErrorBoundaryClass(React: ReactBoundaryRuntime): BoundaryClass | undefined {
  const Base = React.Component
  if (typeof Base !== 'function') return undefined
  const cached = boundaryCache.get(Base)
  if (cached !== undefined) return cached

  class AcpToolErrorBoundary extends (Base as unknown as {
    new (props: Record<string, unknown>): {
      props: Record<string, unknown>
      state: Record<string, unknown>
    }
  }) {
    constructor(props: Record<string, unknown>) {
      super(props)
      this.state = { error: undefined, resetKey: props['resetKey'] }
    }

    static getDerivedStateFromProps(
      nextProps: Record<string, unknown>,
      prevState: Record<string, unknown>,
    ): Record<string, unknown> | null {
      if (nextProps['resetKey'] !== prevState['resetKey']) {
        return { error: undefined, resetKey: nextProps['resetKey'] }
      }
      return null
    }

    static getDerivedStateFromError(error: unknown): Record<string, unknown> {
      return { error }
    }

    render(): unknown {
      const { error } = this.state as { error?: unknown }
      if (error !== undefined) {
        const renderFallback = this.props['renderFallback'] as ((err: unknown) => unknown) | undefined
        return renderFallback === undefined ? null : renderFallback(error)
      }
      return this.props['children']
    }
  }

  boundaryCache.set(Base, AcpToolErrorBoundary)
  return AcpToolErrorBoundary
}

function isReactComponentType(value: unknown): boolean {
  return typeof value === 'function'
    || (typeof value === 'object' && value !== null && '$$typeof' in value)
}

/** Render a host native component safely inside an ErrorBoundary when supported. */
export function renderWithErrorBoundary(
  React: ReactBoundaryRuntime,
  Component: unknown,
  props: Record<string, unknown>,
  fallback: (error: unknown) => unknown,
  resetKey?: unknown,
): unknown {
  const Boundary = isReactComponentType(Component) ? createErrorBoundaryClass(React) : undefined
  if (Boundary !== undefined) {
    return React.createElement(
      Boundary,
      { resetKey, renderFallback: fallback },
      React.createElement(Component, props),
    )
  }
  try {
    return React.createElement(Component, props)
  } catch (error) {
    return fallback(error)
  }
}
