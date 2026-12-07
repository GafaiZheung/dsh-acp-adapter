/**
 * Pure, browser-safe local file-link parsing, worktree path remapping, and
 * DSH Markdown / resource address formatting helpers.
 *
 * Shared by Host (Antigravity dialect assistant-text normalizer) and Client
 * (`host-compat/file-link-bridge.ts` for ACP chat messages and right-sidebar
 * Markdown document previews).
 *
 * Zero Node dependencies.
 */

export interface ParsedLocalLink {
  readonly kind: 'file-uri' | 'local-path'
  readonly isAbsolute: boolean
  /** Decoded local filesystem path (normalized with `/` on Windows drive/UNC URIs). */
  readonly path: string
  /** Optional 1-based start line parsed from `#L10`, `#L10-L20`, `#L10-20`, `#L10,L20-L25`, `:10`, `:10:5`, or `:10-20`. */
  readonly line?: number
  /** Optional 1-based end line when a range was present. */
  readonly endLine?: number
  /**
   * DSH-compatible suffix to re-attach after path rewriting (`#L10`, `#L10-L20`,
   * `:10`, non-line `#anchor`, or `''`).
   */
  readonly suffix: string
}

export interface ParsedSessionFileAddress {
  readonly sessionId: string
  readonly path: string
}

export interface ParsedAgentsWorktreePath {
  readonly repositoryRoot: string
  readonly worktreeName: string
  readonly worktreeRoot: string
  readonly relativePath: string
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u
const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[/\\]/u
const ABSOLUTE_LOCAL_RE = /^(?:[/\\]|[A-Za-z]:[/\\])/u
const URL_SCHEME_RE = /^[A-Za-z][A-Za-z\d+.-]*:/u
const FILE_URI_PREFIX_RE = /^file:\/\//i
const HASH_LINE_LIST_RE = /^L\d+(?:-L?\d+)?(?:,L?\d+(?:-L?\d+)?)*$/u
const HASH_LINE_FIRST_RE = /^L(\d+)(?:-L?(\d+))?$/u
const HASH_LINE_NEXT_RE = /^L?(\d+)(?:-L?(\d+))?$/u
const COLON_LINE_RE = /:(\d+)(?::\d+|-(\d+))?$/u
const LINKED_WORKTREE_PATH_RE = /^(.+?)\/\.agents\/worktrees\/([^/]+)(?:\/(.*))?$/u
const WORKTREE_POOL_SEGMENTS = ['.agents/worktrees/', '.git/'] as const
const FILE_ADDRESS_PREFIX = 'dsh-resource://file/'

/** Whether a decoded path is absolute in POSIX, Windows drive, or UNC form. */
export function isAbsoluteLocalPath(path: string): boolean {
  return ABSOLUTE_LOCAL_RE.test(path)
}

/** Normalize separators to `/` and drop trailing slashes (preserving `/` and `C:/`). */
export function normalizePosixLike(path: string): string {
  const replaced = path.replace(/\\/gu, '/')
  if (replaced === '/' || /^[A-Za-z]:\/$/u.test(replaced)) return replaced
  return replaced.replace(/\/+$/u, '')
}

/**
 * Parse a `file://` URI into a decoded local filesystem path and DSH-compatible
 * line suffix. Returns `undefined` for non-`file://` URLs, query-bearing URIs,
 * malformed percent escapes, or control characters.
 */
export function parseFileUri(raw: string): ParsedLocalLink | undefined {
  const trimmed = raw.trim()
  if (!FILE_URI_PREFIX_RE.test(trimmed)) return undefined

  const hashIndex = trimmed.indexOf('#')
  const beforeHash = hashIndex < 0 ? trimmed : trimmed.slice(0, hashIndex)
  const rawFragment = hashIndex < 0 ? undefined : trimmed.slice(hashIndex + 1)
  if (beforeHash.includes('?')) return undefined

  const rest = beforeHash.slice('file://'.length)
  let rawPath: string
  if (rest.startsWith('/')) {
    // `file:///Users/a/b.md` or `file:///C:/a/b.md`
    rawPath = rest
  } else {
    const slashIndex = rest.indexOf('/')
    if (slashIndex < 0) return undefined
    const host = rest.slice(0, slashIndex)
    const tail = rest.slice(slashIndex)
    if (host.toLowerCase() === 'localhost') {
      rawPath = tail
    } else if (/^[A-Za-z]:$/u.test(host)) {
      // Tolerate malformed Windows `file://C:/path/to/file.md`
      rawPath = `${host}${tail}`
    } else if (host !== '') {
      // UNC share: `file://server/share/path` -> `//server/share/path`
      rawPath = `//${host}${tail}`
    } else {
      return undefined
    }
  }

  let decoded: string
  try {
    decoded = decodeURIComponent(rawPath)
  } catch {
    return undefined
  }
  if (decoded === '' || CONTROL_CHAR_RE.test(decoded)) return undefined

  // Normalize Windows `file:///C:/path` -> `C:/path` and backslashes -> `/`
  if (/^\/[A-Za-z]:[/\\]/u.test(decoded)) {
    decoded = decoded.slice(1)
  }
  decoded = decoded.replace(/\\/gu, '/')

  const lineInfo = extractLineInfo(decoded, rawFragment)
  if (lineInfo.path === '') return undefined

  return {
    kind: 'file-uri',
    isAbsolute: isAbsoluteLocalPath(lineInfo.path),
    path: lineInfo.path,
    ...(lineInfo.line === undefined ? {} : { line: lineInfo.line }),
    ...(lineInfo.endLine === undefined ? {} : { endLine: lineInfo.endLine }),
    suffix: lineInfo.suffix,
  }
}

/**
 * Parse a Markdown link destination that refers to a local file — either a
 * `file://` URI or a direct filesystem/workspace-relative path.
 *
 * Returns `undefined` for web/external URLs (`http:`, `https:`, `mailto:`, …),
 * pure fragment links (`#heading`), query-bearing URLs, or malformed escapes.
 */
export function parseLocalLinkDestination(raw: string): ParsedLocalLink | undefined {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.startsWith('#')) return undefined
  if (FILE_URI_PREFIX_RE.test(trimmed)) return parseFileUri(trimmed)

  const hashIndex = trimmed.indexOf('#')
  const beforeHash = hashIndex < 0 ? trimmed : trimmed.slice(0, hashIndex)
  const rawFragment = hashIndex < 0 ? undefined : trimmed.slice(hashIndex + 1)
  if (beforeHash === '' || beforeHash.includes('?')) return undefined

  // Reject any URL scheme (`https:`, `mailto:`, `dsh-resource:`, `conversation:`, …)
  // while keeping Windows drive paths (`C:/...`, `C:\...`) and `path:line` suffixes.
  if (!WINDOWS_DRIVE_PATH_RE.test(beforeHash) && URL_SCHEME_RE.test(beforeHash)) {
    // Allow `relative/file.md:10` where the `:` precedes a trailing line number,
    // not a URI scheme (e.g. `README.md:12` has `.` in scheme-like prefix!).
    const colonMatch = COLON_LINE_RE.exec(beforeHash)
    if (colonMatch === null || colonMatch.index !== beforeHash.indexOf(':')) {
      return undefined
    }
  }

  let decoded: string
  try {
    decoded = decodeURIComponent(beforeHash)
  } catch {
    return undefined
  }
  if (decoded === '' || CONTROL_CHAR_RE.test(decoded)) return undefined

  const lineInfo = extractLineInfo(decoded, rawFragment)
  if (lineInfo.path === '') return undefined

  return {
    kind: 'local-path',
    isAbsolute: isAbsoluteLocalPath(lineInfo.path),
    path: lineInfo.path,
    ...(lineInfo.line === undefined ? {} : { line: lineInfo.line }),
    ...(lineInfo.endLine === undefined ? {} : { endLine: lineInfo.endLine }),
    suffix: lineInfo.suffix,
  }
}

/**
 * Format a local filesystem path + optional suffix as a CommonMark link
 * destination that DSH's `MarkdownText` parses into a clickable file button.
 *
 * Escapes literal `%`, `#`, and `?` inside the path so DSH's `decodeURIComponent`
 * and fragment/query checks round-trip the exact filename, and wraps paths
 * containing spaces or parentheses in `<...>` angle brackets.
 */
export function formatDshFileDestination(
  path: string,
  suffix = '',
  preferAngleBrackets = false,
): string {
  const normalized = path.replace(/\\/gu, '/')
  const encodedPath = normalized
    .replace(/%/gu, '%25')
    .replace(/#/gu, '%23')
    .replace(/\?/gu, '%3F')
  const combined = `${encodedPath}${suffix}`

  // If the path contains angle brackets or control whitespace (rare), percent-encode
  // them so the bare form stays valid CommonMark without breaking `<...>`.
  if (/[<>\r\n]/u.test(combined)) {
    return combined
      .replace(/</gu, '%3C')
      .replace(/>/gu, '%3E')
      .replace(/\s/gu, ch => encodeURIComponent(ch))
      .replace(/\(/gu, '%28')
      .replace(/\)/gu, '%29')
  }

  const needsAngles = preferAngleBrackets || /[\s()]/u.test(combined)
  return needsAngles ? `<${combined}>` : combined
}

/**
 * When a session runs inside a linked Git worktree (`worktreeRoot`) whose parent
 * repository is `repositoryRoot`, compute the corresponding worktree path for a
 * link that drifted to `repositoryRoot`.
 *
 * Returns `undefined` if `path` is already inside `worktreeRoot`, outside
 * `repositoryRoot`, or points inside `.git/` or another worktree under
 * `.agents/worktrees/`.
 */
export function remapPathToWorktreeCandidate(
  path: string,
  repositoryRoot: string | undefined,
  worktreeRoot: string | undefined,
): string | undefined {
  if (repositoryRoot === undefined || worktreeRoot === undefined) return undefined
  const repo = normalizePosixLike(repositoryRoot)
  const worktree = normalizePosixLike(worktreeRoot)
  const target = normalizePosixLike(path)
  if (repo === '' || worktree === '' || repo === worktree) return undefined
  if (target === worktree || target.startsWith(`${worktree}/`)) return undefined
  if (!target.startsWith(`${repo}/`)) return undefined
  const rel = target.slice(repo.length + 1)
  if (rel === '') return undefined
  for (const excluded of WORKTREE_POOL_SEGMENTS) {
    if (rel === excluded.slice(0, -1) || rel.startsWith(excluded)) return undefined
  }
  return `${worktree}/${rel}`
}

/**
 * Split a DSH-managed linked worktree path (`<repo>/.agents/worktrees/<name>[/<rel>]`)
 * into its parent repository root, worktree root, and optional relative path.
 */
export function parseAgentsWorktreePath(path: string): ParsedAgentsWorktreePath | undefined {
  const normalized = normalizePosixLike(path)
  const match = LINKED_WORKTREE_PATH_RE.exec(normalized)
  if (match === null) return undefined
  const repositoryRoot = match[1]!
  const worktreeName = match[2]!
  const relativePath = match[3] ?? ''
  return {
    repositoryRoot,
    worktreeName,
    worktreeRoot: `${repositoryRoot}/.agents/worktrees/${worktreeName}`,
    relativePath,
  }
}

/**
 * Build DSH's `dsh-resource://file/session/<sessionId>/<path>` address, matching
 * `@deepseek-ai/dsh-util-workspace-path`'s `fileAddressFor` grammar.
 */
export function sessionFileAddressFor(
  sessionId: string,
  cwd: string | undefined,
  path: string,
): string {
  const normalized = path.replace(/\\/gu, '/')
  let target: string
  if (!isAbsoluteLocalPath(normalized)) {
    target = normalized
  } else {
    const root = cwd === undefined ? '' : cwd.replace(/\\/gu, '/').replace(/\/+$/u, '')
    if (root !== '' && normalized === root) target = ''
    else if (root !== '' && normalized.startsWith(`${root}/`)) target = normalized.slice(root.length + 1)
    else target = normalized
  }
  const clean = target.replace(/^(?:\.\/)+/u, '')
  const encodeSegment = (segment: string): string => encodeURIComponent(segment).replace(/%3A/giu, ':')
  const encodedPath = clean.split('/').map(encodeSegment).join('/')
  return `${FILE_ADDRESS_PREFIX}session/${encodeSegment(sessionId)}/${encodedPath}`
}

/**
 * Decode a DSH `dsh-resource://file/session/<sessionId>/<path>` address,
 * matching `@deepseek-ai/dsh-util-workspace-path`'s `parseFileAddress` grammar.
 */
export function parseSessionFileAddress(address: string): ParsedSessionFileAddress | undefined {
  if (!address.startsWith(FILE_ADDRESS_PREFIX)) return undefined
  const end = address.search(/[?#]/u)
  const body = address.slice(FILE_ADDRESS_PREFIX.length, end === -1 ? undefined : end)
  const parts = body.split('/')
  if (parts[0] !== 'session') return undefined
  const encodedId = parts[1]
  const segments = parts.slice(2)
  if (encodedId === undefined || encodedId === '' || segments.length === 0) return undefined
  try {
    return {
      sessionId: decodeURIComponent(encodedId),
      path: segments.map(segment => decodeURIComponent(segment)).join('/'),
    }
  } catch {
    return undefined
  }
}

function parseHashLineFragment(
  rawFragment: string,
): { readonly line: number; readonly endLine?: number; readonly suffix: string } | undefined {
  if (!HASH_LINE_LIST_RE.test(rawFragment)) return undefined
  const segments = rawFragment.split(',')
  let firstStart: number | undefined
  let firstEnd: number | undefined

  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!
    const match = i === 0 ? HASH_LINE_FIRST_RE.exec(segment) : HASH_LINE_NEXT_RE.exec(segment)
    if (match === null) return undefined
    const start = Number(match[1])
    const end = match[2] === undefined ? undefined : Number(match[2])
    if (!Number.isSafeInteger(start) || start < 1) return undefined
    if (end !== undefined && (!Number.isSafeInteger(end) || end < start)) return undefined
    if (i === 0) {
      firstStart = start
      firstEnd = end
    }
  }

  if (firstStart === undefined) return undefined
  const suffix = firstEnd === undefined ? `#L${String(firstStart)}` : `#L${String(firstStart)}-L${String(firstEnd)}`
  return {
    line: firstStart,
    ...(firstEnd === undefined ? {} : { endLine: firstEnd }),
    suffix,
  }
}

function extractLineInfo(
  decodedPath: string,
  rawFragment: string | undefined,
): { path: string; line?: number; endLine?: number; suffix: string } {
  if (rawFragment !== undefined) {
    const parsedHash = parseHashLineFragment(rawFragment)
    if (parsedHash !== undefined) {
      return {
        path: decodedPath,
        line: parsedHash.line,
        ...(parsedHash.endLine === undefined ? {} : { endLine: parsedHash.endLine }),
        suffix: parsedHash.suffix,
      }
    }
    return {
      path: decodedPath,
      suffix: rawFragment === '' ? '' : `#${rawFragment}`,
    }
  }

  const colonMatch = COLON_LINE_RE.exec(decodedPath)
  if (colonMatch !== null) {
    const stripped = decodedPath.slice(0, -colonMatch[0].length)
    const start = Number(colonMatch[1])
    const end = colonMatch[2] === undefined ? undefined : Number(colonMatch[2])
    if (stripped !== '' && Number.isSafeInteger(start) && start >= 1 && (end === undefined || (Number.isSafeInteger(end) && end >= start))) {
      return {
        path: stripped,
        line: start,
        ...(end === undefined ? {} : { endLine: end }),
        suffix: colonMatch[0],
      }
    }
  }

  return { path: decodedPath, suffix: '' }
}
