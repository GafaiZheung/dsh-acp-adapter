/**
 * Git linked-worktree inspection & DSH Forge worktree record helpers.
 *
 * Pure filesystem inspection (no subprocess spawns, zero dependency on
 * `@deepseek-ai/dsh-experimental-*`) so the bridge adapts seamlessly whether
 * or not the DSH Forge / Worktree bundle is installed.
 */
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'

/** Plugin record emitted by `@deepseek-ai/dsh-experimental-client-ui-forge`. */
export const FORGE_WORKTREE_RECORD_TYPE = 'plugin:client-ui-forge/worktree'

/** Plugin record emitted by `@deepseek-ai/dsh-experimental-worktree`. */
export const WORKTREE_CREATED_RECORD_TYPE = 'plugin:worktree/created'

export type ForgeWorktreeAction = 'request' | 'cancel' | 'created' | 'restoring' | 'restored'

export interface ForgeWorktreeRecord {
  readonly action: ForgeWorktreeAction
  readonly from?: string | null
}

/** Resolved Git metadata when `cwd` resides inside a linked Git worktree. */
export interface LinkedWorktreeInfo {
  /** Directory containing the `.git` file for this linked worktree. */
  readonly worktreeRoot: string
  /** Per-worktree git admin directory (e.g. `<repo>/.git/worktrees/<name>`). */
  readonly gitDir: string
  /** Shared Git common directory (e.g. `<repo>/.git`). */
  readonly commonDir: string
  /** Parent repository checkout directory when `commonDir` is `<repo>/.git`. */
  readonly repositoryRoot?: string
}

const MAX_ASCEND_DEPTH = 32
const GITDIR_PREFIX = 'gitdir:'

/** Whether `target` equals `root` or lies strictly inside `root`. */
export function isWithinDirectory(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/**
 * Inspect whether `cwd` resides inside a linked Git worktree (where `.git` is
 * a file pointing to `<commonDir>/worktrees/<name>`). Returns `undefined` for
 * non-Git directories, main checkouts (where `.git` is a directory), or
 * unreadable paths.
 */
export function inspectLinkedWorktree(cwd: string): LinkedWorktreeInfo | undefined {
  if (typeof cwd !== 'string' || cwd.trim() === '' || !isAbsolute(cwd)) return undefined
  let current = safeRealpath(cwd) ?? resolve(cwd)
  for (let depth = 0; depth < MAX_ASCEND_DEPTH; depth += 1) {
    const dotGit = resolve(current, '.git')
    const stat = safeLstat(dotGit)
    if (stat !== undefined) {
      if (stat.isDirectory()) return undefined
      if (!stat.isFile()) return undefined
      return parseDotGitFile(current, dotGit)
    }
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
  return undefined
}

/**
 * Compute ACP `additionalDirectories` needed for a linked Git worktree.
 *
 * Linked worktrees store refs, objects, and worktree metadata inside the shared
 * Git common directory (`<repo>/.git`), which sits outside the worktree `cwd`.
 * Passing `commonDir` as an additional directory when the backend advertises
 * `sessionCapabilities.additionalDirectories` allows sandboxed backends (such
 * as `codex-acp`) to run git operations cleanly inside the worktree.
 */
export function resolveWorktreeAdditionalDirectories(cwd: string): readonly string[] {
  const info = inspectLinkedWorktree(cwd)
  if (info === undefined) return []
  const canonicalCwd = safeRealpath(cwd) ?? resolve(cwd)
  if (isWithinDirectory(canonicalCwd, info.commonDir)) return []
  return [info.commonDir]
}

/** Validate a `plugin:client-ui-forge/worktree` event payload without importing Forge packages. */
export function parseForgeWorktreeRecord(data: unknown): ForgeWorktreeRecord | undefined {
  if (typeof data !== 'object' || data === null || !('action' in data)) return undefined
  const rawAction = (data as { action?: unknown }).action
  if (
    rawAction !== 'request'
    && rawAction !== 'cancel'
    && rawAction !== 'created'
    && rawAction !== 'restoring'
    && rawAction !== 'restored'
  ) {
    return undefined
  }
  if (rawAction === 'request') {
    const rawFrom = (data as { from?: unknown }).from
    const from = typeof rawFrom === 'string' || rawFrom === null ? rawFrom : null
    return { action: 'request', from }
  }
  return { action: rawAction }
}

function parseDotGitFile(worktreeRoot: string, dotGitPath: string): LinkedWorktreeInfo | undefined {
  let content: string
  try {
    content = readFileSync(dotGitPath, 'utf8')
  } catch {
    return undefined
  }
  const firstLine = content.split(/\r?\n/u, 1)[0]?.trim() ?? ''
  if (!firstLine.toLowerCase().startsWith(GITDIR_PREFIX)) return undefined
  const rawGitDir = firstLine.slice(GITDIR_PREFIX.length).trim()
  if (rawGitDir === '') return undefined

  const resolvedGitDir = resolve(worktreeRoot, rawGitDir)
  const gitDir = safeRealpath(resolvedGitDir) ?? resolvedGitDir
  if (!isDirectory(gitDir)) return undefined

  const commonDir = resolveCommonDir(gitDir)
  if (commonDir === undefined || !isDirectory(commonDir)) return undefined

  // Distinguish linked worktrees (`<commonDir>/worktrees/<name>`) from submodules
  // (`<commonDir>/modules/<name>`) or detached gitdirs that are not worktrees.
  const worktreesParent = dirname(gitDir)
  const isLinkedWorktree = basename(worktreesParent) === 'worktrees'
    && (safeRealpath(dirname(worktreesParent)) ?? dirname(worktreesParent)) === commonDir
  if (!isLinkedWorktree) return undefined

  let repositoryRoot: string | undefined
  if (basename(commonDir) === '.git') {
    const parent = dirname(commonDir)
    if (parent !== commonDir && isDirectory(parent)) {
      repositoryRoot = safeRealpath(parent) ?? parent
    }
  }

  return {
    worktreeRoot,
    gitDir,
    commonDir,
    ...(repositoryRoot === undefined ? {} : { repositoryRoot }),
  }
}

function resolveCommonDir(gitDir: string): string | undefined {
  const commonDirFile = resolve(gitDir, 'commondir')
  try {
    const raw = readFileSync(commonDirFile, 'utf8').trim()
    if (raw !== '') {
      const resolved = resolve(gitDir, raw)
      return safeRealpath(resolved) ?? resolved
    }
  } catch {
    /* fall back to gitdir parent inference */
  }
  const parent = dirname(gitDir)
  if (basename(parent) === 'worktrees') {
    const inferred = dirname(parent)
    return safeRealpath(inferred) ?? inferred
  }
  return undefined
}

function safeLstat(target: string) {
  try {
    return lstatSync(target)
  } catch {
    return undefined
  }
}

function isDirectory(target: string): boolean {
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

function safeRealpath(target: string): string | undefined {
  try {
    return realpathSync(target)
  } catch {
    return undefined
  }
}
