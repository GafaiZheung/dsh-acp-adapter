/**
 * Host compatibility bridge for legacy persisted `file://` document links in
 * ACP (Antigravity) chat messages.
 *
 * New Antigravity turns have their `file://` and worktree links normalized on
 * the Host so DSH's `MarkdownText` renders native clickable file buttons.
 * Historical messages already saved in DSH session logs before this fix still
 * contain `<a href="file://...">` elements whose clicks are silently dropped by
 * Electron's `will-navigate` gate. This bridge intercepts clicks on those links
 * inside `[data-chat-flow]` for ACP sessions, resolves worktree paths when a
 * link drifted to the parent repository, and opens the document in DSH's right
 * sidebar (`ctx.sidebarRight.openResource`).
 *
 * Strictly capability-probed: missing DSH services or non-ACP sessions are
 * left untouched.
 */
import {
  normalizePosixLike,
  parseFileUri,
  remapPathToWorktreeCandidate,
  sessionFileAddressFor,
} from '../../shared/file-links'

interface SnapshotLike<T> {
  getSnapshot(): T
}

interface SessionSummaryLike {
  readonly cwd?: string
  readonly projectionValues?: { readonly acp?: unknown }
}

interface SessionListSnapshotLike {
  readonly byId?: Record<string, SessionSummaryLike | undefined>
}

interface SessionBindingLike {
  readonly session?: {
    readonly projections?: {
      faceOf?(name: string): SnapshotLike<unknown> | undefined
    }
  }
}

interface WorkspaceFilesStatLike {
  stat?(
    sessionId: string,
    path: string,
    signal?: AbortSignal,
  ): Promise<{ readonly ok: boolean }>
}

export interface FileLinkBridgeContext {
  readonly sessions?: {
    readonly list?: SnapshotLike<SessionListSnapshotLike>
    binding?(sessionId: string): SessionBindingLike | undefined
  }
  readonly sidebarRight?: {
    readonly mounted?: SnapshotLike<string | undefined>
    openResource?(address: string, options?: { readonly params?: { readonly line?: number } }): void
  }
  readonly remote?: {
    readonly workspaceFiles?: WorkspaceFilesStatLike
  }
  get?(name: string): unknown
  effect?(body: () => () => void, label?: string): unknown
}

const STAT_TIMEOUT_MS = 1_500

function readWorkingDirectory(ctx: FileLinkBridgeContext, sessionId: string): string | undefined {
  try {
    const face = ctx.sessions?.binding?.(sessionId)?.session?.projections?.faceOf?.('workingDirectory')
    const value = face?.getSnapshot()
    return typeof value === 'string' && value.trim() !== '' ? value : undefined
  } catch {
    return undefined
  }
}

function isAcpSession(
  ctx: FileLinkBridgeContext,
  sessionId: string,
  summary: SessionSummaryLike | undefined,
): boolean {
  if (summary?.projectionValues?.acp !== undefined && summary.projectionValues.acp !== null) {
    return true
  }
  try {
    const face = ctx.sessions?.binding?.(sessionId)?.session?.projections?.faceOf?.('acp')
    const value = face?.getSnapshot()
    return value !== undefined && value !== null
  } catch {
    return false
  }
}

function isPathUnderRoot(path: string, root: string | undefined): boolean {
  if (root === undefined || root.trim() === '') return false
  const normRoot = normalizePosixLike(root)
  const normPath = normalizePosixLike(path)
  return normPath === normRoot || normPath.startsWith(`${normRoot}/`)
}

function joinUnderRoot(root: string, relativePath: string): string {
  const base = normalizePosixLike(root)
  const cleanRel = relativePath.replace(/^\/+/u, '')
  return base === '/' ? `/${cleanRel}` : `${base}/${cleanRel}`
}

/** Build ordered candidate paths for a clicked legacy `file://` URI. */
export function buildLegacyFileLinkCandidates(
  parsedPath: string,
  headerCwd: string | undefined,
  workingDir: string | undefined,
): readonly string[] {
  const candidates: string[] = []
  const pushUnique = (value: string | undefined): void => {
    if (value !== undefined && value !== '' && !candidates.includes(value)) candidates.push(value)
  }

  if (workingDir !== undefined && headerCwd !== undefined && workingDir !== headerCwd) {
    pushUnique(remapPathToWorktreeCandidate(parsedPath, headerCwd, workingDir))
  }
  pushUnique(parsedPath)

  // Handle pseudo-root paths (`file:///docs/README.md`) when not rooted in cwd/worktree.
  if (parsedPath.startsWith('/') && !isPathUnderRoot(parsedPath, workingDir) && !isPathUnderRoot(parsedPath, headerCwd)) {
    const rel = parsedPath.slice(1)
    if (rel !== '' && !rel.startsWith('..')) {
      if (workingDir !== undefined) pushUnique(joinUnderRoot(workingDir, rel))
      if (headerCwd !== undefined && headerCwd !== workingDir) pushUnique(joinUnderRoot(headerCwd, rel))
    }
  }

  return candidates
}

async function selectExistingCandidate(
  statFn: NonNullable<WorkspaceFilesStatLike['stat']>,
  sessionId: string,
  candidates: readonly string[],
  fallbackPath: string,
): Promise<string> {
  const controller = typeof AbortController === 'function' ? new AbortController() : undefined
  const timer = controller === undefined
    ? undefined
    : setTimeout(() => { controller.abort() }, STAT_TIMEOUT_MS)
  try {
    for (const candidate of candidates) {
      try {
        const result = await statFn(sessionId, candidate, controller?.signal)
        if (result?.ok === true) return candidate
      } catch {
        /* try next candidate */
      }
    }
    return fallbackPath
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Install the delegated click listener on `document` for legacy `file://` links
 * in ACP chat messages. Returns a disposer (and registers with `ctx.effect`
 * when available).
 */
export function installFileLinkBridge(ctx: FileLinkBridgeContext): () => void {
  if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
    return () => {}
  }
  const openResource = ctx.sidebarRight?.openResource
  const mounted = ctx.sidebarRight?.mounted
  if (typeof openResource !== 'function' || typeof mounted?.getSnapshot !== 'function') {
    return () => {}
  }

  const handleClick = (event: MouseEvent): void => {
    if (event.defaultPrevented) return
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    const target = event.target as { closest?(selector: string): Element | null } | null
    const anchor = target?.closest?.('a[href]')
    if (anchor === null || anchor === undefined) return
    if (anchor.closest('[data-chat-flow]') === null) return

    const href = anchor.getAttribute('href')
    if (href === null) return
    const parsed = parseFileUri(href)
    if (parsed === undefined) return

    const sessionId = mounted.getSnapshot()
    if (typeof sessionId !== 'string' || sessionId === '') return
    const summary = ctx.sessions?.list?.getSnapshot?.()?.byId?.[sessionId]
    if (!isAcpSession(ctx, sessionId, summary)) return

    event.preventDefault()
    event.stopPropagation()

    const headerCwd = summary?.cwd
    const workingDir = readWorkingDirectory(ctx, sessionId)
    const candidates = buildLegacyFileLinkCandidates(parsed.path, headerCwd, workingDir)
    const open = (chosenPath: string): void => {
      try {
        const address = sessionFileAddressFor(sessionId, headerCwd, chosenPath)
        if (parsed.line === undefined) openResource.call(ctx.sidebarRight, address)
        else openResource.call(ctx.sidebarRight, address, { params: { line: parsed.line } })
      } catch {
        /* isolate host sidebar errors from user clicks */
      }
    }

    const remote = (typeof ctx.get === 'function' ? ctx.get('remote') : ctx.remote) as
      | { readonly workspaceFiles?: WorkspaceFilesStatLike }
      | undefined
    const workspaceFiles = remote?.workspaceFiles
    const statFn = workspaceFiles?.stat
    if (candidates.length <= 1 || typeof statFn !== 'function') {
      open(candidates[0] ?? parsed.path)
      return
    }

    const boundStat = statFn.bind(workspaceFiles)
    void selectExistingCandidate(boundStat, sessionId, candidates, parsed.path).then(open)
  }

  const register = (): (() => void) => {
    document.addEventListener('click', handleClick, true)
    return () => {
      document.removeEventListener('click', handleClick, true)
    }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(register, 'acp-bridge: legacy file:// link bridge')
    return () => {}
  }
  return register()
}
