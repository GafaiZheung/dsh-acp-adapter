import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildLegacyFileLinkCandidates,
  installFileLinkBridge,
} from '../../src/client/host-compat/file-link-bridge'

interface FakeAnchor {
  href: string
  inChatFlow: boolean
  getAttribute(name: string): string | null
  closest(selector: string): FakeAnchor | Record<string, never> | null
}

function createFakeAnchor(href: string, inChatFlow = true): FakeAnchor {
  const anchor: FakeAnchor = {
    href,
    inChatFlow,
    getAttribute(name) {
      return name === 'href' ? href : null
    },
    closest(selector) {
      if (selector === 'a[href]') return anchor
      if (selector === '[data-chat-flow]') return inChatFlow ? {} : null
      return null
    },
  }
  return anchor
}

function createClickEvent(target: unknown, overrides: Partial<MouseEvent> = {}) {
  let prevented = false
  let stopped = false
  return {
    event: {
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      defaultPrevented: false,
      target,
      preventDefault() { prevented = true },
      stopPropagation() { stopped = true },
      ...overrides,
    } as unknown as MouseEvent,
    get prevented() { return prevented },
    get stopped() { return stopped },
  }
}

function setupFakeDocument() {
  const listeners = new Map<string, Set<(event: MouseEvent) => void>>()
  const fakeDocument = {
    addEventListener(type: string, fn: (event: MouseEvent) => void) {
      let set = listeners.get(type)
      if (set === undefined) {
        set = new Set()
        listeners.set(type, set)
      }
      set.add(fn)
    },
    removeEventListener(type: string, fn: (event: MouseEvent) => void) {
      listeners.get(type)?.delete(fn)
    },
  }
  vi.stubGlobal('document', fakeDocument)
  return {
    dispatchClick(event: MouseEvent) {
      for (const fn of [...(listeners.get('click') ?? [])]) fn(event)
    },
    clickListenerCount() {
      return listeners.get('click')?.size ?? 0
    },
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('legacy file:// client link bridge', () => {
  it('orders worktree candidates ahead of drifted main-repo paths', () => {
    expect(buildLegacyFileLinkCandidates(
      '/Users/dev/repo/docs/D10/api-contract.md',
      '/Users/dev/repo',
      '/Users/dev/repo/.agents/worktrees/dsh-1',
    )).toEqual([
      '/Users/dev/repo/.agents/worktrees/dsh-1/docs/D10/api-contract.md',
      '/Users/dev/repo/docs/D10/api-contract.md',
    ])

    expect(buildLegacyFileLinkCandidates(
      '/Users/dev/repo/.agents/worktrees/dsh-1/docs/README.md',
      '/Users/dev/repo',
      '/Users/dev/repo/.agents/worktrees/dsh-1',
    )).toEqual([
      '/Users/dev/repo/.agents/worktrees/dsh-1/docs/README.md',
    ])
  })

  it('opens worktree file:// links in DSH sidebarRight with line navigation', () => {
    const dom = setupFakeDocument()
    const openResource = vi.fn()
    const dispose = installFileLinkBridge({
      sessions: {
        list: {
          getSnapshot: () => ({
            byId: {
              sess_agy: {
                cwd: '/Users/dev/repo',
                projectionValues: { acp: { backend: 'antigravity', label: 'Antigravity', icon: 'antigravity' } },
              },
            },
          }),
        },
        binding: () => ({
          session: {
            projections: {
              faceOf: name => name === 'workingDirectory'
                ? { getSnapshot: () => '/Users/dev/repo/.agents/worktrees/dsh-1' }
                : undefined,
            },
          },
        }),
      },
      sidebarRight: {
        mounted: { getSnapshot: () => 'sess_agy' },
        openResource,
      },
    })

    const click = createClickEvent(
      createFakeAnchor('file:///Users/dev/repo/.agents/worktrees/dsh-1/docs/D10/api-contract.md#L15-28'),
    )
    dom.dispatchClick(click.event)

    expect(click.prevented).toBe(true)
    expect(click.stopped).toBe(true)
    expect(openResource).toHaveBeenCalledWith(
      'dsh-resource://file/session/sess_agy/.agents/worktrees/dsh-1/docs/D10/api-contract.md',
      { params: { line: 15 } },
    )

    dispose()
    expect(dom.clickListenerCount()).toBe(0)
  })

  it('remaps main-repo drifted file:// links to the worktree copy when workspaceFiles.stat confirms it exists', async () => {
    const dom = setupFakeDocument()
    const openResource = vi.fn()
    const stat = vi.fn(async (_sessionId: string, path: string) => ({
      ok: path === '/Users/dev/repo/.agents/worktrees/dsh-1/docs/v2/V2EX-pick-sa-detail.md',
    }))

    const dispose = installFileLinkBridge({
      sessions: {
        list: {
          getSnapshot: () => ({
            byId: {
              sess_agy: {
                cwd: '/Users/dev/repo',
                projectionValues: { acp: { backend: 'antigravity' } },
              },
            },
          }),
        },
        binding: () => ({
          session: {
            projections: {
              faceOf: name => name === 'workingDirectory'
                ? { getSnapshot: () => '/Users/dev/repo/.agents/worktrees/dsh-1' }
                : undefined,
            },
          },
        }),
      },
      sidebarRight: {
        mounted: { getSnapshot: () => 'sess_agy' },
        openResource,
      },
      get: name => name === 'remote' ? { workspaceFiles: { stat } } : undefined,
    })

    const click = createClickEvent(
      createFakeAnchor('file:///Users/dev/repo/docs/v2/V2EX-pick-sa-detail.md'),
    )
    dom.dispatchClick(click.event)
    await vi.waitFor(() => {
      expect(openResource).toHaveBeenCalledTimes(1)
    })

    expect(stat).toHaveBeenCalledWith(
      'sess_agy',
      '/Users/dev/repo/.agents/worktrees/dsh-1/docs/v2/V2EX-pick-sa-detail.md',
      expect.any(AbortSignal),
    )
    expect(openResource).toHaveBeenCalledWith(
      'dsh-resource://file/session/sess_agy/.agents/worktrees/dsh-1/docs/v2/V2EX-pick-sa-detail.md',
    )
    dispose()
  })

  it('ignores non-ACP sessions, web URLs, clicks outside chat flow, and modified clicks', () => {
    const dom = setupFakeDocument()
    const openResource = vi.fn()
    let mountedId = 'sess_native'
    const disposers: Array<() => void> = []

    installFileLinkBridge({
      sessions: {
        list: {
          getSnapshot: () => ({
            byId: {
              sess_native: { cwd: '/Users/dev/repo', projectionValues: {} },
              sess_acp: { cwd: '/Users/dev/repo', projectionValues: { acp: { backend: 'antigravity' } } },
            },
          }),
        },
      },
      sidebarRight: {
        mounted: { getSnapshot: () => mountedId },
        openResource,
      },
      effect(body) {
        disposers.push(body())
      },
    })

    // Non-ACP session
    const nativeClick = createClickEvent(createFakeAnchor('file:///Users/dev/repo/README.md'))
    dom.dispatchClick(nativeClick.event)
    expect(nativeClick.prevented).toBe(false)
    expect(openResource).not.toHaveBeenCalled()

    mountedId = 'sess_acp'

    // Web URL
    const webClick = createClickEvent(createFakeAnchor('https://example.com/README.md'))
    dom.dispatchClick(webClick.event)
    expect(webClick.prevented).toBe(false)

    // Outside chat flow
    const outsideClick = createClickEvent(createFakeAnchor('file:///Users/dev/repo/README.md', false))
    dom.dispatchClick(outsideClick.event)
    expect(outsideClick.prevented).toBe(false)

    // Cmd-click
    const metaClick = createClickEvent(createFakeAnchor('file:///Users/dev/repo/README.md'), { metaKey: true })
    dom.dispatchClick(metaClick.event)
    expect(metaClick.prevented).toBe(false)

    expect(openResource).not.toHaveBeenCalled()
    for (const d of disposers) d()
    expect(dom.clickListenerCount()).toBe(0)
  })
})
