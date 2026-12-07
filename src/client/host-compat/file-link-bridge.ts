/**
 * Host compatibility bridge for `file://` document links in ACP sessions —
 * covering both persisted chat messages (`[data-chat-flow]`) and DSH's right-
 * sidebar Markdown Document Preview (`[data-document-markdown]`).
 *
 * New Antigravity chat turns normalize `file://` and worktree links on the Host
 * so DSH's `MarkdownText` renders native clickable file buttons in chat.
 * However, Markdown files generated on disk by Antigravity (e.g. design review
 * reports in Antigravity's brain directory or linked worktrees) still author
 * `file://` links, and DSH's native `MarkdownBody` renders them as `<a href="file://...">`
 * without a `MarkdownDelegateProvider` click handler (so Electron's
 * `will-navigate` gate silently drops them). Historical chat messages saved
 * before Host normalization hit the same gate.
 *
 * This bridge intercepts unmodified primary clicks on `file://` anchors inside
 * `[data-chat-flow]` and `[data-document-markdown]` strictly for ACP sessions,
 * resolves linked-worktree / stale-worktree / directory `README.md` paths, and
 * opens the target document (with line navigation) in DSH's right sidebar
 * without altering DSH's native Markdown renderer or non-ACP sessions.
 *
 * Strictly capability-probed: missing DSH services or non-ACP sessions are
 * left untouched.
 */
import {
  isAbsoluteLocalPath,
  normalizePosixLike,
  parseAgentsWorktreePath,
  parseFileUri,
  parseSessionFileAddress,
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
    openResourceIn?(sessionId: string, address: string, options?: { readonly params?: { readonly line?: number } }): void
  }
  readonly remote?: {
    readonly workspaceFiles?: WorkspaceFilesStatLike
  }
  get?(name: string): unknown
  effect?(body: () => () => void, label?: string): unknown
}

export interface LegacyFileLinkCandidateOptions {
  readonly line?: number
  readonly previewPath?: string
}

interface ElementLike {
  getAttribute?(name: string): string | null
  closest?(selector: string): ElementLike | null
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

/** Build ordered candidate paths for a clicked `file://` URI. */
export function buildLegacyFileLinkCandidates(
  parsedPath: string,
  headerCwd: string | undefined,
  workingDir: string | undefined,
  options?: LegacyFileLinkCandidateOptions,
): readonly string[] {
  const candidates: string[] = []
  const pushUnique = (value: string | undefined): void => {
    if (value !== undefined && value !== '' && !candidates.includes(value)) candidates.push(value)
  }

  const normHeader = headerCwd !== undefined && headerCwd.trim() !== '' ? normalizePosixLike(headerCwd) : undefined
  const normWorking = workingDir !== undefined && workingDir.trim() !== '' ? normalizePosixLike(workingDir) : undefined
  const workingWt = normWorking === undefined ? undefined : parseAgentsWorktreePath(normWorking)
  const headerWt = normHeader === undefined ? undefined : parseAgentsWorktreePath(normHeader)
  const previewWt = options?.previewPath === undefined ? undefined : parseAgentsWorktreePath(options.previewPath)

  const activeWorktreeRoot = (normWorking !== undefined && normHeader !== undefined && normWorking !== normHeader)
    ? normWorking
    : workingWt?.worktreeRoot ?? headerWt?.worktreeRoot ?? previewWt?.worktreeRoot

  const repoRoots: string[] = []
  const pushRepo = (root: string | undefined): void => {
    if (root !== undefined && root !== '' && !repoRoots.includes(root)) repoRoots.push(root)
  }
  if (normHeader !== undefined && normHeader !== activeWorktreeRoot) pushRepo(normHeader)
  if (activeWorktreeRoot !== undefined) {
    pushRepo(parseAgentsWorktreePath(activeWorktreeRoot)?.repositoryRoot)
  }

  // 1. Remap main-repo drifted paths into the active linked worktree first.
  if (activeWorktreeRoot !== undefined) {
    for (const repoRoot of repoRoots) {
      pushUnique(remapPathToWorktreeCandidate(parsedPath, repoRoot, activeWorktreeRoot))
    }
  }

  // 2. Always check the exact link target before any stale-worktree fallback.
  pushUnique(parsedPath)

  // 3. If the link targets a different (possibly removed) worktree of the same
  // repository, append current worktree and main-repo fallbacks.
  const parsedWt = parseAgentsWorktreePath(parsedPath)
  if (
    parsedWt !== undefined
    && parsedWt.relativePath !== ''
    && parsedWt.worktreeRoot !== activeWorktreeRoot
  ) {
    const sameRepo = parsedWt.repositoryRoot === normHeader
      || parsedWt.repositoryRoot === normWorking
      || repoRoots.includes(parsedWt.repositoryRoot)
    if (sameRepo) {
      if (activeWorktreeRoot !== undefined) {
        pushUnique(joinUnderRoot(activeWorktreeRoot, parsedWt.relativePath))
      }
      pushUnique(joinUnderRoot(parsedWt.repositoryRoot, parsedWt.relativePath))
    }
  }

  // 4. Handle pseudo-root paths (`file:///docs/README.md`) when not rooted in cwd/worktree/repo.
  if (
    parsedPath.startsWith('/')
    && !isPathUnderRoot(parsedPath, workingDir)
    && !isPathUnderRoot(parsedPath, headerCwd)
    && !isPathUnderRoot(parsedPath, activeWorktreeRoot)
    && !repoRoots.some(root => isPathUnderRoot(parsedPath, root))
  ) {
    const rel = parsedPath.slice(1)
    if (rel !== '' && !rel.startsWith('..')) {
      if (activeWorktreeRoot !== undefined) pushUnique(joinUnderRoot(activeWorktreeRoot, rel))
      if (workingDir !== undefined) pushUnique(joinUnderRoot(workingDir, rel))
      if (headerCwd !== undefined && headerCwd !== workingDir) pushUnique(joinUnderRoot(headerCwd, rel))
    }
  }

  // 5. Directory URIs (`file:///.../design/`) cannot be previewed directly by
  // workspaceFiles; prefer `<dir>/README.md` before falling back to the raw path.
  if (parsedPath.endsWith('/') && options?.line === undefined) {
    const withReadmes: string[] = []
    for (const dirCandidate of candidates) {
      const normDir = normalizePosixLike(dirCandidate)
      if (normDir !== '' && normDir !== '/') {
        const readme = `${normDir}/README.md`
        if (!withReadmes.includes(readme)) withReadmes.push(readme)
      }
      if (!withReadmes.includes(dirCandidate)) withReadmes.push(dirCandidate)
    }
    return withReadmes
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
 * Install the delegated click listener on `document` for `file://` links in
 * ACP chat messages and right-sidebar Markdown document previews. Returns a
 * disposer (and registers with `ctx.effect` when available).
 */
export function installFileLinkBridge(ctx: FileLinkBridgeContext): () => void {
  if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
    return () => {}
  }
  const openResource = ctx.sidebarRight?.openResource
  const openResourceIn = ctx.sidebarRight?.openResourceIn
  const mounted = ctx.sidebarRight?.mounted
  if (typeof openResource !== 'function' && typeof openResourceIn !== 'function') {
    return () => {}
  }

  const handleClick = (event: MouseEvent): void => {
    if (event.defaultPrevented) return
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    const target = event.target as ElementLike | null
    const anchor = target?.closest?.('a[href]')
    if (anchor === null || anchor === undefined) return
    const inChat = anchor.closest?.('[data-chat-flow]') !== null
    const inDocumentPreview = !inChat && anchor.closest?.('[data-document-markdown]') !== null
    if (!inChat && !inDocumentPreview) return

    const href = anchor.getAttribute?.('href')
    if (href === null || href === undefined) return
    const parsed = parseFileUri(href)
    if (parsed === undefined) return

    let previewPath: string | undefined
    let sessionId: string | undefined
    if (inDocumentPreview) {
      const previewUrl = anchor.closest?.('[data-textpreview-url]')?.getAttribute?.('data-textpreview-url')
      const parsedAddress = typeof previewUrl === 'string' ? parseSessionFileAddress(previewUrl) : undefined
      if (parsedAddress !== undefined) {
        sessionId = parsedAddress.sessionId
        previewPath = parsedAddress.path
      } else {
        const sidebarOwner = anchor.closest?.('[data-sidebar-right-session]')?.getAttribute?.('data-sidebar-right-session')
        if (typeof sidebarOwner === 'string' && sidebarOwner !== '') {
          sessionId = sidebarOwner
        }
      }
    }
    sessionId ??= mounted?.getSnapshot?.()
    if (typeof sessionId !== 'string' || sessionId === '') return
    const summary = ctx.sessions?.list?.getSnapshot?.()?.byId?.[sessionId]
    if (!isAcpSession(ctx, sessionId, summary)) return

    event.preventDefault()
    event.stopPropagation()

    const headerCwd = summary?.cwd
    const workingDir = readWorkingDirectory(ctx, sessionId)
    const resolvedPreviewPath = previewPath === undefined
      ? undefined
      : isAbsoluteLocalPath(previewPath)
        ? previewPath
        : headerCwd !== undefined && headerCwd !== ''
          ? joinUnderRoot(headerCwd, previewPath)
          : undefined
    const candidates = buildLegacyFileLinkCandidates(parsed.path, headerCwd, workingDir, {
      ...(parsed.line === undefined ? {} : { line: parsed.line }),
      ...(resolvedPreviewPath === undefined ? {} : { previewPath: resolvedPreviewPath }),
    })
    const open = (chosenPath: string): void => {
      try {
        const address = sessionFileAddressFor(sessionId, headerCwd, chosenPath)
        const mountedId = mounted?.getSnapshot?.()
        const useScoped = typeof openResourceIn === 'function'
          && (typeof openResource !== 'function' || mountedId !== sessionId)
        if (useScoped) {
          if (parsed.line === undefined) openResourceIn.call(ctx.sidebarRight, sessionId, address)
          else openResourceIn.call(ctx.sidebarRight, sessionId, address, { params: { line: parsed.line } })
          return
        }
        if (typeof openResource === 'function') {
          if (parsed.line === undefined) openResource.call(ctx.sidebarRight, address)
          else openResource.call(ctx.sidebarRight, address, { params: { line: parsed.line } })
        }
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
    ctx.effect(register, 'acp-bridge: file:// link bridge')
    return () => {}
  }
  return register()
}
