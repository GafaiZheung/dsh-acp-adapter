/**
 * Streaming Markdown document-reference normalizer for Antigravity (`agy`).
 *
 * Antigravity emits local file citations using `file://` Markdown links
 * (e.g. `[api-contract.md](file:///.../docs/D10/api-contract.md#L10-L20)`).
 * DSH's `MarkdownText` parser rejects `file://` URLs (`URL.canParse` returns
 * true) and renders them as inert `<a>` tags blocked by Electron navigation.
 * In linked Git worktrees, references may also drift to the parent repository
 * checkout or use workspace-relative / shortened paths that fail to open in
 * DSH's right-sidebar Document Preview.
 *
 * This normalizer transforms Antigravity assistant text incrementally into
 * DSH-native clickable file links while leaving fenced code blocks, web URLs,
 * and unrelated prose untouched.
 */
import { readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import {
  formatDshFileDestination,
  normalizePosixLike,
  parseAgentsWorktreePath,
  parseFileUri,
  parseLocalLinkDestination,
  remapPathToWorktreeCandidate,
} from '../../shared/file-links'
import type { ParsedLocalLink } from '../../shared/file-links'
import { inspectLinkedWorktree } from '../../worktree'
import type { LinkedWorktreeInfo } from '../../worktree'
import type { AssistantTextNormalizer, AssistantTextNormalizerContext } from '../types'

export interface AntigravityLinkNormalizerOptions extends AssistantTextNormalizerContext {
  /** Override linked-worktree inspection (for deterministic tests). */
  readonly worktree?: LinkedWorktreeInfo | null
  /** Override file-existence check (for deterministic tests). */
  readonly existsFile?: (path: string) => boolean
  /** Override bounded workspace file index (for deterministic tests). */
  readonly listFiles?: (root: string) => readonly string[]
}

interface FenceState {
  readonly char: '`' | '~'
  readonly length: number
}

interface ResolvedTarget {
  readonly path: string
  readonly suffix: string
  readonly changed: boolean
}

const MAX_HOLDBACK = 4096
const MAX_SCAN_FILES = 5000
const MAX_SCAN_DEPTH = 12

const IGNORED_SCAN_DIRS = new Set([
  '.git',
  '.agents',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.nuxt',
  'target',
  'vendor',
  '.venv',
  'venv',
  '__pycache__',
])

const OPEN_FENCE_RE = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/u
const REF_DEF_RE = /^( {0,3}\[[^\]\n]+\]:[ \t]*)(<[^>\n]+>|[^\s]+)([\t ]*(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\))?[\t ]*)$/u
const INLINE_FILE_TOKEN_RE = /^(?:\.{1,2}\/)?(?:[^/\s`"'<>|*?]+\/)*[^/\s`"'<>|*?]+(?:\.[A-Za-z0-9]{1,12}|(?:Makefile|Dockerfile|Jenkinsfile|Procfile|README|LICENSE))(?::\d+(?::\d+|-\d+)?|#L\d+(?:-L?\d+)?(?:,L?\d+(?:-L?\d+)?)*)?$/u

/** Create a stateful streaming text normalizer for one Antigravity text block. */
export function createAntigravityLinkNormalizer(
  options: AntigravityLinkNormalizerOptions,
): AssistantTextNormalizer {
  const rawCwd = options.cwd.trim()
  const existsFile = options.existsFile ?? defaultExistsFile
  const listFiles = options.listFiles ?? defaultListWorkspaceFiles
  const worktree = options.worktree === null
    ? undefined
    : options.worktree ?? (rawCwd === '' ? undefined : inspectLinkedWorktree(rawCwd))

  const repoRoots = buildRepositoryRoots(rawCwd, worktree)
  const worktreeRoot = worktree?.worktreeRoot
  const activeRoot = worktreeRoot ?? rawCwd
  let cachedWorkspaceFiles: readonly string[] | undefined

  const getWorkspaceFiles = (): readonly string[] => {
    if (cachedWorkspaceFiles === undefined) {
      cachedWorkspaceFiles = activeRoot === '' ? [] : listFiles(activeRoot)
    }
    return cachedWorkspaceFiles
  }

  const getObservedPaths = (): readonly string[] => options.observedPaths?.() ?? []

  const remapIfWorktree = (candidate: string): string | undefined => {
    if (worktreeRoot === undefined) return undefined
    for (const repoRoot of repoRoots) {
      const remapped = remapPathToWorktreeCandidate(candidate, repoRoot, worktreeRoot)
      if (remapped !== undefined && existsFile(remapped)) return remapped
    }
    // Also tolerate symlink-aliased paths (e.g. macOS `/var/...` vs `/private/var/...`).
    const real = safeRealpathAncestor(candidate)
    if (real !== undefined && real !== candidate) {
      for (const repoRoot of repoRoots) {
        const remapped = remapPathToWorktreeCandidate(real, repoRoot, worktreeRoot)
        if (remapped !== undefined && existsFile(remapped)) return remapped
      }
    }
    return undefined
  }

  const resolveBySuffix = (query: string, candidates: readonly string[]): string | undefined => {
    const cleanQuery = normalizePosixLike(query).replace(/^(?:\.\/)+/u, '').replace(/^\/+/u, '')
    if (cleanQuery === '' || cleanQuery.includes('..')) return undefined

    const matches = new Set<string>()
    for (const rawCandidate of candidates) {
      const candidate = remapIfWorktree(rawCandidate) ?? rawCandidate
      const normalized = normalizePosixLike(candidate)
      if (normalized === cleanQuery || normalized.endsWith(`/${cleanQuery}`)) {
        if (existsFile(candidate)) matches.add(candidate)
      }
    }
    if (matches.size === 1) return matches.values().next().value
    if (matches.size > 1 && activeRoot !== '') {
      const normRoot = normalizePosixLike(activeRoot)
      const inRoot = [...matches].filter(item => {
        const norm = normalizePosixLike(item)
        return norm === normRoot || norm.startsWith(`${normRoot}/`)
      })
      if (inRoot.length === 1) return inRoot[0]
    }
    return undefined
  }

  const resolveTargetPath = (
    parsed: ParsedLocalLink,
    rawDestination: string,
  ): ResolvedTarget => {
    const suffixChanged = rawDestination.includes('#') && !rawDestination.endsWith(parsed.suffix)
    const resolvePseudoRoot = (absPath: string): string | undefined => {
      if (!absPath.startsWith('/')) return undefined
      const rel = absPath.slice(1)
      if (rel === '' || rel.startsWith('..')) return undefined
      if (rawCwd !== '') {
        const fromCwd = resolve(rawCwd, rel)
        if (existsFile(fromCwd)) return fromCwd
      }
      if (worktreeRoot !== undefined && worktreeRoot !== rawCwd) {
        const fromWt = resolve(worktreeRoot, rel)
        if (existsFile(fromWt)) return fromWt
      }
      return undefined
    }
    const resolveStaleWorktreePath = (absPath: string): string | undefined => {
      const parsedWt = parseAgentsWorktreePath(absPath)
      if (parsedWt === undefined || parsedWt.relativePath === '') return undefined
      const normActive = activeRoot === '' ? '' : normalizePosixLike(activeRoot)
      const sameRepo = normActive === parsedWt.repositoryRoot
        || repoRoots.some(root => normalizePosixLike(root) === parsedWt.repositoryRoot)
      if (!sameRepo) return undefined
      if (activeRoot !== '') {
        const inActive = resolve(activeRoot, parsedWt.relativePath)
        if (existsFile(inActive)) return inActive
      }
      const inRepo = resolve(parsedWt.repositoryRoot, parsedWt.relativePath)
      if (existsFile(inRepo)) return inRepo
      return undefined
    }
    const resolveDirectoryReadme = (absPath: string): string | undefined => {
      if (parsed.line !== undefined || !absPath.endsWith('/')) return undefined
      const readmeCandidate = resolve(absPath, 'README.md')
      const remapped = remapIfWorktree(readmeCandidate)
      if (remapped !== undefined) return remapped
      if (existsFile(readmeCandidate)) return readmeCandidate
      return resolveStaleWorktreePath(readmeCandidate)
    }

    if (parsed.kind === 'file-uri') {
      const remapped = remapIfWorktree(parsed.path)
      if (remapped !== undefined) return { path: remapped, suffix: parsed.suffix, changed: true }
      if (existsFile(parsed.path)) return { path: parsed.path, suffix: parsed.suffix, changed: true }
      const dirReadme = resolveDirectoryReadme(parsed.path)
      if (dirReadme !== undefined) return { path: dirReadme, suffix: parsed.suffix, changed: true }
      const staleWt = resolveStaleWorktreePath(parsed.path)
      if (staleWt !== undefined) return { path: staleWt, suffix: parsed.suffix, changed: true }
      const pseudo = resolvePseudoRoot(parsed.path)
      if (pseudo !== undefined) return { path: pseudo, suffix: parsed.suffix, changed: true }
      const observed = resolveBySuffix(parsed.path, getObservedPaths())
      if (observed !== undefined) return { path: observed, suffix: parsed.suffix, changed: true }
      const scanned = resolveBySuffix(parsed.path, getWorkspaceFiles())
      if (scanned !== undefined) return { path: scanned, suffix: parsed.suffix, changed: true }
      return { path: parsed.path, suffix: parsed.suffix, changed: true }
    }

    if (parsed.isAbsolute) {
      const remapped = remapIfWorktree(parsed.path)
      if (remapped !== undefined) return { path: remapped, suffix: parsed.suffix, changed: true }
      if (existsFile(parsed.path)) return { path: parsed.path, suffix: parsed.suffix, changed: suffixChanged }
      const dirReadme = resolveDirectoryReadme(parsed.path)
      if (dirReadme !== undefined) return { path: dirReadme, suffix: parsed.suffix, changed: true }
      const staleWt = resolveStaleWorktreePath(parsed.path)
      if (staleWt !== undefined) return { path: staleWt, suffix: parsed.suffix, changed: true }
      const pseudo = resolvePseudoRoot(parsed.path)
      if (pseudo !== undefined) return { path: pseudo, suffix: parsed.suffix, changed: true }
      const observed = resolveBySuffix(parsed.path, getObservedPaths())
      if (observed !== undefined) return { path: observed, suffix: parsed.suffix, changed: true }
      return { path: parsed.path, suffix: parsed.suffix, changed: suffixChanged }
    }

    // Relative Markdown link destination (`docs/README.md`, `design/README.md`, `api-contract.md`)
    if (rawCwd !== '') {
      const direct = resolve(rawCwd, parsed.path)
      if (existsFile(direct)) {
        if (worktree !== undefined) {
          return { path: direct, suffix: parsed.suffix, changed: true }
        }
        return { path: parsed.path, suffix: parsed.suffix, changed: suffixChanged }
      }
    }
    if (worktreeRoot !== undefined && worktreeRoot !== rawCwd) {
      const fromWt = resolve(worktreeRoot, parsed.path)
      if (existsFile(fromWt)) return { path: fromWt, suffix: parsed.suffix, changed: true }
    }
    const observed = resolveBySuffix(parsed.path, getObservedPaths())
    if (observed !== undefined) return { path: observed, suffix: parsed.suffix, changed: true }
    const scanned = resolveBySuffix(parsed.path, getWorkspaceFiles())
    if (scanned !== undefined) return { path: scanned, suffix: parsed.suffix, changed: true }
    return { path: parsed.path, suffix: parsed.suffix, changed: suffixChanged }
  }

  const rewriteDestination = (rawDest: string, wasAngleBracketed: boolean): string | undefined => {
    const parsed = parseLocalLinkDestination(rawDest)
    if (parsed === undefined) return undefined
    const resolved = resolveTargetPath(parsed, rawDest)
    if (!resolved.changed) return undefined
    return formatDshFileDestination(resolved.path, resolved.suffix, wasAngleBracketed)
  }

  const maybeLinkifyInlineCode = (inner: string): string | undefined => {
    if (!INLINE_FILE_TOKEN_RE.test(inner)) return undefined
    const observed = getObservedPaths()
    if (observed.length === 0) return undefined
    const parsed = parseLocalLinkDestination(inner)
    if (parsed === undefined) return undefined

    const observedSet = new Set<string>()
    for (const rawCandidate of observed) {
      const candidate = remapIfWorktree(rawCandidate) ?? rawCandidate
      observedSet.add(normalizePosixLike(candidate))
    }

    let matched: string | undefined
    if (parsed.isAbsolute) {
      const candidate = remapIfWorktree(parsed.path) ?? parsed.path
      if (observedSet.has(normalizePosixLike(candidate)) && existsFile(candidate)) {
        matched = candidate
      }
    } else {
      if (rawCwd !== '') {
        const direct = resolve(rawCwd, parsed.path)
        const remapped = remapIfWorktree(direct) ?? direct
        if (observedSet.has(normalizePosixLike(remapped)) && existsFile(remapped)) {
          matched = remapped
        }
      }
      if (matched === undefined && worktreeRoot !== undefined && worktreeRoot !== rawCwd) {
        const fromWt = resolve(worktreeRoot, parsed.path)
        if (observedSet.has(normalizePosixLike(fromWt)) && existsFile(fromWt)) {
          matched = fromWt
        }
      }
      if (matched === undefined) {
        matched = resolveBySuffix(parsed.path, observed)
      }
    }

    if (matched === undefined) return undefined
    const dest = formatDshFileDestination(matched, parsed.suffix)
    return `[\`${inner}\`](${dest})`
  }

  const transformLine = (line: string): string => {
    const refMatch = REF_DEF_RE.exec(line)
    if (refMatch !== null) {
      const prefix = refMatch[1]!
      const rawToken = refMatch[2]!
      const trailing = refMatch[3] ?? ''
      const angle = rawToken.startsWith('<') && rawToken.endsWith('>')
      const inner = angle ? rawToken.slice(1, -1) : rawToken
      const rewritten = rewriteDestination(inner, angle)
      if (rewritten !== undefined) return `${prefix}${rewritten}${trailing}`
      return line
    }
    return transformInline(line)
  }

  const transformInline = (text: string): string => {
    let out = ''
    let i = 0
    while (i < text.length) {
      const ch = text[i]!

      if (ch === '\\' && i + 1 < text.length) {
        out += text.slice(i, i + 2)
        i += 2
        continue
      }

      if (ch === '`') {
        const span = scanInlineCodeSpan(text, i)
        if (span === undefined) {
          out += ch
          i += 1
          continue
        }
        if (span.ticks === 1) {
          const linkified = maybeLinkifyInlineCode(span.inner)
          if (linkified !== undefined) {
            out += linkified
            i = span.end
            continue
          }
        }
        out += text.slice(i, span.end)
        i = span.end
        continue
      }

      if (ch === '[' || (ch === '!' && text[i + 1] === '[')) {
        const link = scanInlineLink(text, i)
        if (link !== undefined) {
          const rewritten = rewriteDestination(link.destination, link.angleBracketed)
          if (rewritten !== undefined) {
            out += `${link.prefix}${link.labelPart}(${link.beforeDest}${rewritten}${link.afterDest})`
          } else {
            out += text.slice(i, link.end)
          }
          i = link.end
          continue
        }
        out += ch
        i += 1
        continue
      }

      if (ch === '<' && /^file:\/\//i.test(text.slice(i + 1))) {
        const close = text.indexOf('>', i + 1)
        if (close > i + 1) {
          const inner = text.slice(i + 1, close)
          if (!/[\s<>]/u.test(inner)) {
            const parsed = parseFileUri(inner)
            if (parsed !== undefined) {
              const resolved = resolveTargetPath(parsed, inner)
              const label = basename(normalizePosixLike(resolved.path)) || resolved.path
              const dest = formatDshFileDestination(resolved.path, resolved.suffix)
              out += `[${escapeLinkLabel(label)}](${dest})`
              i = close + 1
              continue
            }
          }
        }
      }

      out += ch
      i += 1
    }
    return out
  }

  let buffer = ''
  let fence: FenceState | null = null
  let atLineStart = true

  const processCompleteLine = (lineWithEnding: string): string => {
    const startedAtLineStart = atLineStart
    atLineStart = true
    const endingMatch = /\r?\n$/u.exec(lineWithEnding)
    const ending = endingMatch?.[0] ?? ''
    const content = ending === '' ? lineWithEnding : lineWithEnding.slice(0, -ending.length)

    if (fence !== null) {
      if (startedAtLineStart && isClosingFence(content, fence)) fence = null
      return lineWithEnding
    }

    if (startedAtLineStart) {
      const opened = parseOpeningFence(content)
      if (opened !== null) {
        fence = opened
        return lineWithEnding
      }
      return `${transformLine(content)}${ending}`
    }

    return `${transformInline(content)}${ending}`
  }

  return {
    push(chunk: string): string {
      if (chunk === '') return ''
      buffer += chunk
      let emitted = ''

      let newlineIdx = buffer.indexOf('\n')
      while (newlineIdx !== -1) {
        const lineWithEnding = buffer.slice(0, newlineIdx + 1)
        buffer = buffer.slice(newlineIdx + 1)
        emitted += processCompleteLine(lineWithEnding)
        newlineIdx = buffer.indexOf('\n')
      }

      if (buffer === '') return emitted

      if (fence !== null) {
        if (!atLineStart || !couldBeClosingFencePrefix(buffer, fence)) {
          emitted += buffer
          buffer = ''
          atLineStart = false
        }
        return emitted
      }

      const holdback = findPartialLineHoldback(buffer, atLineStart)
      if (holdback > 0) {
        const ready = buffer.slice(0, holdback)
        buffer = buffer.slice(holdback)
        emitted += transformInline(ready)
        atLineStart = false
      }

      if (buffer.length > MAX_HOLDBACK) {
        const overflow = buffer.length - MAX_HOLDBACK
        emitted += buffer.slice(0, overflow)
        buffer = buffer.slice(overflow)
        atLineStart = false
      }

      return emitted
    },

    flush(): string {
      if (buffer === '') return ''
      const tail = buffer
      const startedAtLineStart = atLineStart
      buffer = ''
      atLineStart = false
      if (fence !== null) return tail
      return startedAtLineStart ? transformLine(tail) : transformInline(tail)
    },
  }
}

interface InlineCodeSpan {
  readonly ticks: number
  readonly inner: string
  readonly end: number
}

interface InlineLinkMatch {
  readonly prefix: '' | '!'
  readonly labelPart: string
  readonly beforeDest: string
  readonly destination: string
  readonly angleBracketed: boolean
  readonly afterDest: string
  readonly end: number
}

function scanInlineCodeSpan(text: string, start: number): InlineCodeSpan | undefined {
  let ticks = 0
  while (start + ticks < text.length && text[start + ticks] === '`') ticks += 1
  if (ticks === 0) return undefined
  let pos = start + ticks
  while (pos < text.length) {
    if (text[pos] === '`') {
      let run = 0
      while (pos + run < text.length && text[pos + run] === '`') run += 1
      if (run === ticks) {
        return {
          ticks,
          inner: text.slice(start + ticks, pos),
          end: pos + run,
        }
      }
      pos += run
      continue
    }
    pos += 1
  }
  return undefined
}

function scanLinkLabelEnd(text: string, openBracket: number): number | undefined {
  let depth = 0
  let pos = openBracket
  while (pos < text.length) {
    const ch = text[pos]!
    if (ch === '\\' && pos + 1 < text.length) {
      pos += 2
      continue
    }
    if (ch === '`') {
      const span = scanInlineCodeSpan(text, pos)
      if (span === undefined) return undefined
      pos = span.end
      continue
    }
    if (ch === '[') {
      depth += 1
    } else if (ch === ']') {
      depth -= 1
      if (depth === 0) return pos
    }
    pos += 1
  }
  return undefined
}

function scanInlineLink(text: string, start: number): InlineLinkMatch | undefined {
  const isImage = text[start] === '!'
  const openBracket = isImage ? start + 1 : start
  if (text[openBracket] !== '[') return undefined

  const closeBracket = scanLinkLabelEnd(text, openBracket)
  if (closeBracket === undefined) return undefined
  if (text[closeBracket + 1] !== '(') return undefined

  const openParen = closeBracket + 1
  let pos = openParen + 1
  while (pos < text.length && (text[pos] === ' ' || text[pos] === '\t')) pos += 1
  const beforeDest = text.slice(openParen + 1, pos)
  if (pos >= text.length) return undefined

  let destination = ''
  let angleBracketed = false
  if (text[pos] === '<') {
    angleBracketed = true
    pos += 1
    const destStart = pos
    while (pos < text.length) {
      const ch = text[pos]!
      if (ch === '\\' && pos + 1 < text.length) {
        pos += 2
        continue
      }
      if (ch === '<' || ch === '\n' || ch === '\r') return undefined
      if (ch === '>') break
      pos += 1
    }
    if (pos >= text.length || text[pos] !== '>') return undefined
    destination = text.slice(destStart, pos)
    pos += 1
  } else {
    const destStart = pos
    let parenDepth = 0
    while (pos < text.length) {
      const ch = text[pos]!
      if (ch === '\\' && pos + 1 < text.length) {
        pos += 2
        continue
      }
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') break
      if (ch === '(') {
        parenDepth += 1
      } else if (ch === ')') {
        if (parenDepth === 0) break
        parenDepth -= 1
      }
      pos += 1
    }
    destination = text.slice(destStart, pos)
    if (destination === '') return undefined
  }

  const afterDestStart = pos
  while (pos < text.length && (text[pos] === ' ' || text[pos] === '\t')) pos += 1

  // Optional CommonMark link title: `"..."`, `'...'`, or `(...)`
  if (pos < text.length && text[pos] !== ')') {
    const quote = text[pos]!
    const closer = quote === '"' ? '"' : quote === '\'' ? '\'' : quote === '(' ? ')' : undefined
    if (closer === undefined || pos === afterDestStart) return undefined
    pos += 1
    while (pos < text.length) {
      const ch = text[pos]!
      if (ch === '\\' && pos + 1 < text.length) {
        pos += 2
        continue
      }
      if (ch === closer) {
        pos += 1
        break
      }
      pos += 1
    }
    while (pos < text.length && (text[pos] === ' ' || text[pos] === '\t')) pos += 1
  }

  if (pos >= text.length || text[pos] !== ')') return undefined

  return {
    prefix: isImage ? '!' : '',
    labelPart: text.slice(openBracket, closeBracket + 1),
    beforeDest,
    destination,
    angleBracketed,
    afterDest: text.slice(afterDestStart, pos),
    end: pos + 1,
  }
}

/**
 * Find the largest prefix length of a partial (newline-free) line that is
 * guaranteed free of incomplete Markdown constructs (`[...](...)`, `` `...` ``,
 * `<file://...>`, reference definitions, or opening code fences).
 */
function findPartialLineHoldback(partial: string, atLineStart: boolean): number {
  if (atLineStart) {
    if (/^ {0,3}(?:`{1,2}|~{1,2})$/u.test(partial)) return 0
    if (/^ {0,3}(?:`{3,}|~{3,})/u.test(partial)) return 0
    if (/^ {0,3}\[[^\]\n]*\]:/u.test(partial)) return 0
  }

  let i = 0
  while (i < partial.length) {
    const ch = partial[i]!

    if (ch === '\\') {
      if (i + 1 >= partial.length) return i
      i += 2
      continue
    }

    if (ch === '`') {
      const span = scanInlineCodeSpan(partial, i)
      if (span === undefined) return i
      i = span.end
      continue
    }

    if (ch === '!') {
      if (i + 1 >= partial.length) return i
      if (partial[i + 1] !== '[') {
        i += 1
        continue
      }
    }

    if (ch === '[' || (ch === '!' && partial[i + 1] === '[')) {
      const openBracket = ch === '!' ? i + 1 : i
      const closeBracket = scanLinkLabelEnd(partial, openBracket)
      if (closeBracket === undefined) return i
      // Label just closed at end of chunk: next char might be `(` or `:`.
      if (closeBracket + 1 >= partial.length) return i
      const next = partial[closeBracket + 1]
      if (next === '(') {
        const link = scanInlineLink(partial, i)
        if (link === undefined) {
          // Hold only if the destination/title could still close on this line.
          if (couldCompleteInlineLink(partial, closeBracket + 1)) return i
          i = closeBracket + 1
          continue
        }
        i = link.end
        continue
      }
      if (atLineStart && next === ':' && i <= 3 && partial.slice(0, i).trim() === '') {
        return 0
      }
      i = closeBracket + 1
      continue
    }

    if (ch === '<') {
      const rest = partial.slice(i + 1)
      if (isFileUriAutolinkPrefix(rest)) {
        const close = partial.indexOf('>', i + 1)
        if (close < 0) return i
        i = close + 1
        continue
      }
    }

    i += 1
  }
  return partial.length
}

function couldCompleteInlineLink(text: string, openParen: number): boolean {
  let pos = openParen + 1
  while (pos < text.length && (text[pos] === ' ' || text[pos] === '\t')) pos += 1
  if (pos >= text.length) return true
  if (text[pos] === '<') {
    pos += 1
    while (pos < text.length) {
      const ch = text[pos]!
      if (ch === '\\' && pos + 1 < text.length) { pos += 2; continue }
      if (ch === '<' || ch === '\n' || ch === '\r') return false
      if (ch === '>') return true
      pos += 1
    }
    return true
  }
  let parenDepth = 0
  while (pos < text.length) {
    const ch = text[pos]!
    if (ch === '\\' && pos + 1 < text.length) { pos += 2; continue }
    if (ch === '(') parenDepth += 1
    else if (ch === ')') {
      if (parenDepth === 0) return false
      parenDepth -= 1
    } else if (ch === ' ' || ch === '\t') {
      // Title might follow before `)`
      return true
    }
    pos += 1
  }
  return true
}

function isFileUriAutolinkPrefix(rest: string): boolean {
  if (rest === '') return true
  const lower = rest.toLowerCase()
  const prefix = 'file://'
  if (lower.length < prefix.length) return prefix.startsWith(lower)
  return lower.startsWith(prefix) && !/[\s<]/u.test(rest)
}

function parseOpeningFence(line: string): FenceState | null {
  const match = OPEN_FENCE_RE.exec(line)
  if (match === null) return null
  const ticks = match[1]!
  const info = match[2] ?? ''
  // CommonMark: backtick info strings cannot contain backticks.
  if (ticks[0] === '`' && info.includes('`')) return null
  return { char: ticks[0] as '`' | '~', length: ticks.length }
}

function isClosingFence(line: string, fence: FenceState): boolean {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u.exec(line)
  if (match === null) return false
  const run = match[1]!
  return run[0] === fence.char && run.length >= fence.length
}

function couldBeClosingFencePrefix(partial: string, fence: FenceState): boolean {
  const trimmed = partial.replace(/^ {0,3}/u, '')
  if (trimmed === '') return true
  for (let idx = 0; idx < trimmed.length; idx += 1) {
    const ch = trimmed[idx]!
    if (ch === fence.char) continue
    if (ch === ' ' || ch === '\t') {
      // Trailing spaces are only valid after at least `fence.length` fence chars.
      return idx >= fence.length && /^[ \t]*$/u.test(trimmed.slice(idx))
    }
    return false
  }
  return true
}

function escapeLinkLabel(label: string): string {
  return label.replace(/[[\]\\]/gu, ch => `\\${ch}`)
}

function buildRepositoryRoots(rawCwd: string, worktree: LinkedWorktreeInfo | undefined): readonly string[] {
  const roots = new Set<string>()
  if (worktree?.repositoryRoot !== undefined) {
    roots.add(worktree.repositoryRoot)
    // Also retain the non-realpath prefix if `rawCwd` lives under a symlinked root
    // (e.g. macOS `/var/...` vs `/private/var/...` or `/tmp/...` vs `/private/tmp/...`).
    if (rawCwd !== '' && worktree.worktreeRoot !== rawCwd) {
      const normRaw = normalizePosixLike(rawCwd)
      const normWt = normalizePosixLike(worktree.worktreeRoot)
      const normRepo = normalizePosixLike(worktree.repositoryRoot)
      if (normWt.startsWith(`${normRepo}/`)) {
        const suffix = normWt.slice(normRepo.length)
        if (normRaw.endsWith(suffix)) {
          const aliasRepo = normRaw.slice(0, normRaw.length - suffix.length)
          if (aliasRepo !== '') roots.add(aliasRepo)
        }
      }
    }
  }
  return [...roots]
}

function defaultExistsFile(target: string): boolean {
  try {
    return statSync(target).isFile()
  } catch {
    return false
  }
}

function safeRealpathAncestor(target: string): string | undefined {
  let current = target
  const tail: string[] = []
  for (let depth = 0; depth < 16; depth += 1) {
    try {
      const real = realpathSync(current)
      return tail.length === 0 ? real : resolve(real, ...tail.reverse())
    } catch {
      const parent = dirname(current)
      if (parent === current) return undefined
      tail.push(basename(current))
      current = parent
    }
  }
  return undefined
}

function defaultListWorkspaceFiles(root: string): readonly string[] {
  const results: string[] = []
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }]

  while (queue.length > 0 && results.length < MAX_SCAN_FILES) {
    const next = queue.shift()!
    let entries
    try {
      entries = readdirSync(next.dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (results.length >= MAX_SCAN_FILES) break
      const fullPath = resolve(next.dir, entry.name)
      if (entry.isFile()) {
        results.push(fullPath)
      } else if (entry.isDirectory()) {
        if (next.depth >= MAX_SCAN_DEPTH || IGNORED_SCAN_DIRS.has(entry.name)) continue
        queue.push({ dir: fullPath, depth: next.depth + 1 })
      }
    }
  }

  return results
}
