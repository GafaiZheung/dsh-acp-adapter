import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildLegacyFileLinkCandidates,
  installFileLinkBridge,
} from '../../src/client/host-compat/file-link-bridge'

interface FakeElement {
  getAttribute?(name: string): string | null
  closest?(selector: string): FakeElement | Record<string, never> | null
}

interface FakeAnchor extends FakeElement {
  href: string
  inChatFlow: boolean
  getAttribute(name: string): string | null
  closest(selector: string): FakeElement | Record<string, never> | null
}

interface FakeAnchorOptions {
  readonly inChatFlow?: boolean
  readonly inDocumentPreview?: boolean
  readonly previewUrl?: string
  readonly sidebarSessionId?: string
}

function createFakeAnchor(href: string, inChatFlowOrOptions: boolean | FakeAnchorOptions = true): FakeAnchor {
  const options: FakeAnchorOptions = typeof inChatFlowOrOptions === 'boolean'
    ? { inChatFlow: inChatFlowOrOptions }
    : inChatFlowOrOptions
  const inChatFlow = options.inChatFlow ?? false
  const inDocumentPreview = options.inDocumentPreview ?? false
  const previewNode: FakeElement | null = options.previewUrl === undefined
    ? null
    : { getAttribute: name => name === 'data-textpreview-url' ? options.previewUrl! : null }
  const sidebarNode: FakeElement | null = options.sidebarSessionId === undefined
    ? null
    : { getAttribute: name => name === 'data-sidebar-right-session' ? options.sidebarSessionId! : null }

  const anchor: FakeAnchor = {
    href,
    inChatFlow,
    getAttribute(name) {
      return name === 'href' ? href : null
    },
    closest(selector) {
      if (selector === 'a[href]') return anchor
      if (selector === '[data-chat-flow]') return inChatFlow ? {} : null
      if (selector === '[data-document-markdown]') return inDocumentPreview ? {} : null
      if (selector === '[data-textpreview-url]') return previewNode
      if (selector === '[data-sidebar-right-session]') return sidebarNode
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

    // Direct worktree cwd still remaps parent-repo drifted paths.
    expect(buildLegacyFileLinkCandidates(
      '/Users/dev/repo/docs/api-contract.md',
      '/Users/dev/repo/.agents/worktrees/dsh-1',
      '/Users/dev/repo/.agents/worktrees/dsh-1',
    )).toEqual([
      '/Users/dev/repo/.agents/worktrees/dsh-1/docs/api-contract.md',
      '/Users/dev/repo/docs/api-contract.md',
    ])

    // Stale worktree link keeps the original worktree first, then falls back to active worktree / main repo.
    expect(buildLegacyFileLinkCandidates(
      '/Users/dev/repo/.agents/worktrees/dsh-old/design/README.md',
      '/Users/dev/repo',
      '/Users/dev/repo/.agents/worktrees/dsh-new',
    )).toEqual([
      '/Users/dev/repo/.agents/worktrees/dsh-old/design/README.md',
      '/Users/dev/repo/.agents/worktrees/dsh-new/design/README.md',
      '/Users/dev/repo/design/README.md',
    ])

    // Trailing-slash directory links prefer README.md when no line number is requested.
    expect(buildLegacyFileLinkCandidates(
      '/Users/dev/repo/.agents/worktrees/dsh-1/design/lingxing-request-engine/',
      '/Users/dev/repo',
      '/Users/dev/repo/.agents/worktrees/dsh-1',
    )).toEqual([
      '/Users/dev/repo/.agents/worktrees/dsh-1/design/lingxing-request-engine/README.md',
      '/Users/dev/repo/.agents/worktrees/dsh-1/design/lingxing-request-engine/',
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

  it('opens file:// links inside right-sidebar Markdown previews for ACP sessions (multi-range lines, CJK paths, stale worktree fallback, and floating pane routing)', async () => {
    const dom = setupFakeDocument()
    const openResource = vi.fn()
    const openResourceIn = vi.fn()
    let mountedId = 'sess_agy'
    const stat = vi.fn(async (_sessionId: string, path: string) => ({
      ok: path === '/Users/dev/repo/.agents/worktrees/dsh-new/design/README.md',
    }))

    const dispose = installFileLinkBridge({
      sessions: {
        list: {
          getSnapshot: () => ({
            byId: {
              sess_native: { cwd: '/Users/dev/repo', projectionValues: {} },
              sess_agy: { cwd: '/Users/dev/repo', projectionValues: { acp: { backend: 'antigravity' } } },
            },
          }),
        },
        binding: id => id === 'sess_agy'
          ? {
            session: {
              projections: {
                faceOf: name => name === 'workingDirectory'
                  ? { getSnapshot: () => '/Users/dev/repo/.agents/worktrees/dsh-new' }
                  : undefined,
              },
            },
          }
          : undefined,
      },
      sidebarRight: {
        mounted: { getSnapshot: () => mountedId },
        openResource,
        openResourceIn,
      },
      get: name => name === 'remote' ? { workspaceFiles: { stat } } : undefined,
    })

    const brainPreviewUrl = 'dsh-resource://file/session/sess_agy//Users/dev/.gemini/antigravity-cli/brain/id/design_review_report.md'

    // 1. Multi-range line fragment in active worktree opens synchronously at first line.
    const multiRangeClick = createClickEvent(createFakeAnchor(
      'file:///Users/dev/repo/.agents/worktrees/dsh-new/backend/app/domain/v1/models/purchase_receiving.py#L198,L254-L255,L379-L381,L426-L430',
      { inDocumentPreview: true, previewUrl: brainPreviewUrl },
    ))
    dom.dispatchClick(multiRangeClick.event)
    expect(multiRangeClick.prevented).toBe(true)
    expect(openResource).toHaveBeenCalledWith(
      'dsh-resource://file/session/sess_agy/.agents/worktrees/dsh-new/backend/app/domain/v1/models/purchase_receiving.py',
      { params: { line: 198 } },
    )

    // 2. Percent-encoded CJK filename opens cleanly with its line anchor.
    const cjkClick = createClickEvent(createFakeAnchor(
      'file:///Users/dev/repo/.agents/worktrees/dsh-new/docs/development/%E5%90%8E%E7%AB%AF%E5%BC%80%E5%8F%91%E8%A7%84%E8%8C%83.md#L33',
      { inDocumentPreview: true, previewUrl: brainPreviewUrl },
    ))
    dom.dispatchClick(cjkClick.event)
    expect(cjkClick.prevented).toBe(true)
    expect(openResource).toHaveBeenLastCalledWith(
      'dsh-resource://file/session/sess_agy/.agents/worktrees/dsh-new/docs/development/%E5%90%8E%E7%AB%AF%E5%BC%80%E5%8F%91%E8%A7%84%E8%8C%83.md',
      { params: { line: 33 } },
    )

    // 3. Stale worktree link falls back to the active worktree when stat confirms the old worktree is gone.
    const staleClick = createClickEvent(createFakeAnchor(
      'file:///Users/dev/repo/.agents/worktrees/dsh-old/design/README.md#L53-L58,L85-L120',
      { inDocumentPreview: true, previewUrl: brainPreviewUrl },
    ))
    dom.dispatchClick(staleClick.event)
    await vi.waitFor(() => {
      expect(openResource).toHaveBeenCalledTimes(3)
    })
    expect(openResource).toHaveBeenLastCalledWith(
      'dsh-resource://file/session/sess_agy/.agents/worktrees/dsh-new/design/README.md',
      { params: { line: 53 } },
    )

    // 4. Floating preview tab belonging to sess_agy routes via openResourceIn when another session is mounted.
    mountedId = 'sess_native'
    const floatingClick = createClickEvent(createFakeAnchor(
      'file:///Users/dev/repo/.agents/worktrees/dsh-new/docs/api-contract.md#L12',
      { inDocumentPreview: true, previewUrl: brainPreviewUrl },
    ))
    dom.dispatchClick(floatingClick.event)
    expect(floatingClick.prevented).toBe(true)
    expect(openResourceIn).toHaveBeenCalledWith(
      'sess_agy',
      'dsh-resource://file/session/sess_agy/.agents/worktrees/dsh-new/docs/api-contract.md',
      { params: { line: 12 } },
    )

    // 5. Native (non-ACP) session document preview is left completely untouched.
    const nativePreviewClick = createClickEvent(createFakeAnchor(
      'file:///Users/dev/repo/README.md',
      { inDocumentPreview: true, previewUrl: 'dsh-resource://file/session/sess_native/README.md' },
    ))
    dom.dispatchClick(nativePreviewClick.event)
    expect(nativePreviewClick.prevented).toBe(false)
    expect(openResource).toHaveBeenCalledTimes(3)
    expect(openResourceIn).toHaveBeenCalledTimes(1)

    dispose()
  })
})
