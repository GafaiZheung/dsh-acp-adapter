#!/usr/bin/env node
/**
 * Zero-dependency installation, packaging, release preflight, and diagnostic CLI for `dsh-acp-adapter`.
 *
 * Commands:
 *   node scripts/setup.mjs prepare
 *   node scripts/setup.mjs verify-bundle
 *   node scripts/setup.mjs market-index [--out <file>] [--merge <file>] [--timestamp <sec>] [--check]
 *   node scripts/setup.mjs release-check [--tag <vX.Y.Z>] [--allow-prerelease]
 *   node scripts/setup.mjs doctor [--backend <id>] [--json]
 *   node scripts/setup.mjs install [--profile <name>] [--mode link|pack]
 *   node scripts/setup.mjs pack [--out <dir>]
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')

const BUILTINS = [
  {
    id: 'codex',
    label: 'Codex CLI',
    command: 'codex-acp',
    install: 'npm install -g @agentclientprotocol/codex-acp',
    login: 'codex login',
    candidates: { darwin: [], linux: [], win32: [] },
  },
  {
    id: 'claude-code',
    label: 'Claude Code',
    command: 'claude-agent-acp',
    install: 'npm install -g @agentclientprotocol/claude-agent-acp',
    login: 'claude auth login',
    candidates: { darwin: [], linux: [], win32: [] },
  },
  {
    id: 'antigravity',
    label: 'Antigravity',
    command: 'agy',
    install: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    login: 'agy acp --login',
    candidates: {
      darwin: ['~/.local/bin/agy', '/usr/local/bin/agy', '/opt/homebrew/bin/agy'],
      linux: ['~/.local/bin/agy', '/usr/local/bin/agy'],
      win32: [],
    },
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    command: 'opencode',
    install: 'curl -fsSL https://opencode.ai/v2/install | bash',
    login: 'opencode auth login',
    candidates: {
      darwin: [
        '~/.opencode/bin/opencode',
        '~/.local/bin/opencode',
        '/opt/homebrew/bin/opencode',
        '/usr/local/bin/opencode',
        '/Applications/OpenCode.app/Contents/Resources/opencode-cli',
      ],
      linux: ['~/.opencode/bin/opencode', '~/.local/bin/opencode', '/usr/local/bin/opencode'],
      win32: [],
    },
  },
]

function parseFlag(args, name) {
  const idx = args.indexOf(name)
  return idx >= 0 ? args[idx + 1] : undefined
}

function checkNodeVersion() {
  const major = Number(process.versions.node.split('.')[0])
  if (!Number.isFinite(major) || major < 22) {
    throw new Error(`Node.js >= 22 is required (current: ${process.version})`)
  }
}

function expandHome(target, home) {
  if (target === '~') return home
  if (target.startsWith('~/') || target.startsWith('~\\')) return join(home, target.slice(2))
  return target
}

function isExecutable(filePath) {
  try {
    const st = statSync(filePath)
    if (!st.isFile()) return false
    accessSync(filePath, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

function newestSubdirs(root, suffix) {
  try {
    return readdirSync(root)
      .filter(name => !name.startsWith('.'))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .slice(0, 3)
      .map(name => join(root, name, suffix))
  } catch {
    return []
  }
}

function wellKnownDirs() {
  const home = homedir()
  if (process.platform === 'darwin') {
    return [
      '/opt/homebrew/bin',
      '/usr/local/bin',
      join(home, '.local', 'bin'),
      join(home, 'Library', 'pnpm'),
      join(home, '.volta', 'bin'),
      join(home, '.asdf', 'shims'),
      join(home, '.mise', 'shims'),
      join(home, '.npm-global', 'bin'),
      join(home, '.cargo', 'bin'),
      join(home, '.bun', 'bin'),
      ...newestSubdirs(join(home, '.nvm', 'versions', 'node'), 'bin'),
      ...newestSubdirs(join(home, 'Library', 'Application Support', 'fnm', 'node-versions'), join('installation', 'bin')),
      ...newestSubdirs(join(home, '.fnm', 'node-versions'), join('installation', 'bin')),
    ]
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA ?? join(home, 'AppData', 'Roaming')
    const localAppData = process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local')
    return [
      join(appData, 'npm'),
      join(localAppData, 'pnpm'),
      join(home, '.volta', 'bin'),
      join(home, '.local', 'bin'),
    ]
  }
  return [
    '/usr/local/bin',
    join(home, '.local', 'bin'),
    join(home, '.local', 'share', 'pnpm'),
    join(home, '.volta', 'bin'),
    join(home, '.asdf', 'shims'),
    join(home, '.mise', 'shims'),
    join(home, '.npm-global', 'bin'),
    join(home, '.cargo', 'bin'),
    join(home, '.bun', 'bin'),
    ...newestSubdirs(join(home, '.nvm', 'versions', 'node'), 'bin'),
    ...newestSubdirs(join(home, '.local', 'share', 'fnm', 'node-versions'), join('installation', 'bin')),
  ]
}

function resolveCli(backend) {
  const home = homedir()
  const pathDirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  const names = process.platform === 'win32'
    ? [`${backend.command}.cmd`, `${backend.command}.exe`, `${backend.command}.bat`, backend.command]
    : [backend.command]
  for (const dir of pathDirs) {
    if (!isAbsolute(dir)) continue
    for (const name of names) {
      const candidate = join(dir, name)
      if (isExecutable(candidate)) return { resolvedPath: candidate, source: 'PATH' }
    }
  }
  const extra = backend.candidates[process.platform] ?? []
  for (const rawCandidate of extra) {
    const candidate = expandHome(rawCandidate, home)
    if (isExecutable(candidate)) return { resolvedPath: candidate, source: 'well-known' }
  }
  for (const dir of wellKnownDirs()) {
    for (const name of names) {
      const candidate = join(dir, name)
      if (isExecutable(candidate)) return { resolvedPath: candidate, source: 'well-known' }
    }
  }
  return undefined
}

function readVersion(executablePath) {
  try {
    const res = spawnSync(executablePath, ['--version'], { encoding: 'utf8', timeout: 3000 })
    const out = (res.stdout || res.stderr || '').trim().split(/\r?\n/u)[0]
    return res.status === 0 && out ? out : undefined
  } catch {
    return undefined
  }
}

function runBuild(repoDir = REPO) {
  const esbuildBin = join(repoDir, 'node_modules', '.bin', process.platform === 'win32' ? 'esbuild.cmd' : 'esbuild')
  if (!existsSync(esbuildBin)) {
    throw new Error('esbuild is missing in node_modules; run `pnpm install` first')
  }
  execFileSync(esbuildBin, [
    'src/index.ts', '--bundle', '--platform=node', '--format=esm', '--target=node22', '--outfile=index.js', '--external:@deepseek-ai/*',
  ], { cwd: repoDir, stdio: 'inherit' })
  execFileSync(esbuildBin, [
    'src/client/index.ts', '--bundle', '--platform=browser', '--format=iife', '--target=es2022', '--minify', '--outfile=client.js',
  ], { cwd: repoDir, stdio: 'inherit' })
}

export function verifyBundle({ buildIfMissing = false, repoDir = REPO } = {}) {
  const hostPath = join(repoDir, 'index.js')
  const clientPath = join(repoDir, 'client.js')
  const patchPath = join(repoDir, 'cordis.patch.yml')
  if ((!existsSync(hostPath) || !existsSync(clientPath)) && buildIfMissing) {
    runBuild(repoDir)
  }
  const missing = [hostPath, clientPath, patchPath, join(repoDir, 'locale/en.json'), join(repoDir, 'locale/zh.json')]
    .filter(file => !existsSync(file))
  if (missing.length > 0) {
    throw new Error(`Missing required build/package artifacts: ${missing.join(', ')}`)
  }
  const hostCode = readFileSync(hostPath, 'utf8')
  const clientCode = readFileSync(clientPath, 'utf8')
  const patchText = readFileSync(patchPath, 'utf8')
  if (hostCode.includes('@agentclientprotocol/sdk')) {
    throw new Error('index.js must not import @agentclientprotocol/sdk at runtime')
  }
  const pkgJson = JSON.parse(readFileSync(join(repoDir, 'package.json'), 'utf8'))
  if (typeof pkgJson.name !== 'string' || pkgJson.name.trim() === '') {
    throw new Error('package.json must declare a non-empty package name')
  }
  const patchNameMatch = patchText.match(/^\s*name:\s*['"]?([^'"\r\n]+)['"]?\s*$/m)
  if (!patchNameMatch || patchNameMatch[1]?.trim() !== pkgJson.name) {
    throw new Error(`cordis.patch.yml bundle name (${patchNameMatch?.[1] ?? 'missing'}) must match package.json name (${pkgJson.name})`)
  }
  if (!clientCode.includes(JSON.stringify(pkgJson.name))) {
    throw new Error(`client.js PLUGIN_ID must match package.json name (${pkgJson.name})`)
  }
  const peerNames = new Set(Object.keys(pkgJson.peerDependencies ?? {}))
  const bareImports = [...hostCode.matchAll(/(?:^|\n)import\s+(?:[^'"]*from\s+)?['"]([^'"]+)['"]/g)].map(m => m[1] ?? '')
  for (const spec of bareImports) {
    if (!spec.startsWith('@deepseek-ai/') && !spec.startsWith('node:')) {
      throw new Error(`Unexpected external import in index.js: ${spec}`)
    }
    if (spec.startsWith('@deepseek-ai/')) {
      const pkgName = spec.split('/').slice(0, 2).join('/')
      if (!peerNames.has(pkgName)) {
        throw new Error(`Runtime import "${spec}" in index.js must be declared in package.json peerDependencies`)
      }
    }
  }
  if (!clientCode.includes('__ModuleLoader__') || !clientCode.includes('"react"')) {
    throw new Error('client.js does not register cleanly via __ModuleLoader__ with host react')
  }
  if (clientCode.includes('react-dom') || clientCode.includes('ReactCurrentDispatcher') || clientCode.includes('__SECRET_INTERNALS_DO_NOT_USE')) {
    throw new Error('client.js must not bundle React or ReactDOM')
  }
  if (Buffer.byteLength(clientCode, 'utf8') >= 200_000) {
    throw new Error(`client.js exceeds 200 KB budget (${Buffer.byteLength(clientCode, 'utf8')} bytes)`)
  }
  return {
    hostBytes: Buffer.byteLength(hostCode, 'utf8'),
    clientBytes: Buffer.byteLength(clientCode, 'utf8'),
  }
}

function runDoctor(args) {
  checkNodeVersion()
  const targetBackend = parseFlag(args, '--backend')
  const jsonMode = args.includes('--json')
  const hostBuilt = existsSync(join(REPO, 'index.js'))
  const clientBuilt = existsSync(join(REPO, 'client.js'))
  let bundleInfo
  let bundleError
  if (hostBuilt && clientBuilt) {
    try {
      bundleInfo = verifyBundle()
    } catch (error) {
      bundleError = error instanceof Error ? error.message : String(error)
    }
  }
  const selected = targetBackend ? BUILTINS.filter(b => b.id === targetBackend) : BUILTINS
  const backends = selected.map(backend => {
    const resolved = resolveCli(backend)
    const version = resolved ? readVersion(resolved.resolvedPath) : undefined
    return {
      id: backend.id,
      label: backend.label,
      command: backend.command,
      status: resolved ? 'ready' : 'missing',
      ...(resolved ? { resolvedPath: resolved.resolvedPath, source: resolved.source } : {}),
      ...(version ? { version } : {}),
      install: backend.install,
      login: backend.login,
    }
  })

  const dshCandidates = [
    process.env.DSH_BIN,
    '/usr/local/bin/dsh',
    join(homedir(), 'Library', 'pnpm', 'bin', 'dsh'),
    join(homedir(), '.local', 'bin', 'dsh'),
  ].filter(Boolean)
  const dshBin = dshCandidates.find(p => isExecutable(p))
  const dshVersion = dshBin ? readVersion(dshBin) : undefined

  const report = {
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    dsh: dshBin ? { bin: dshBin, version: dshVersion } : null,
    bundles: { hostBuilt, clientBuilt, ...bundleInfo, ...(bundleError ? { error: bundleError } : {}) },
    backends,
  }
  if (jsonMode) {
    console.log(JSON.stringify(report, null, 2))
    return
  }
  console.log(`Node: ${report.node} (${report.platform})`)
  console.log(`DSH:  ${dshBin ? `${dshBin}${dshVersion ? ` (${dshVersion})` : ''}` : 'not found on default paths'}`)
  console.log(`Bundles: ${hostBuilt && clientBuilt && !bundleError ? `ok (host=${bundleInfo.hostBytes}B, client=${bundleInfo.clientBytes}B)` : bundleError ?? 'not built yet (run build)'}`)
  console.log('\nBackends:')
  for (const b of backends) {
    if (b.status === 'ready') {
      console.log(`  ✅ ${b.label} (${b.id}): ${b.resolvedPath} [${b.source}]${b.version ? ` — ${b.version}` : ''}`)
    } else {
      console.log(`  ❌ ${b.label} (${b.id}): "${b.command}" not found`)
      console.log(`     Install: ${b.install}`)
      console.log(`     Login:   ${b.login}`)
    }
  }
}

function findDshBin() {
  const candidates = [
    process.env.DSH_BIN,
    '/usr/local/bin/dsh',
    join(homedir(), 'Library', 'pnpm', 'bin', 'dsh'),
    join(homedir(), '.local', 'bin', 'dsh'),
  ].filter(Boolean)
  const found = candidates.find(p => isExecutable(p))
  if (!found) throw new Error('Cannot locate `dsh` binary; set DSH_BIN=/path/to/dsh')
  return found
}

function runPack(args) {
  checkNodeVersion()
  runBuild()
  const stats = verifyBundle()
  const outDir = resolve(REPO, parseFlag(args, '--out') ?? '.')
  mkdirSync(outDir, { recursive: true })
  const tgzName = execFileSync('npm', ['pack', '--pack-destination', outDir], { cwd: REPO, encoding: 'utf8' }).trim().split(/\r?\n/u).pop()
  const tgzPath = join(outDir, tgzName)
  console.log(`Packed ${tgzPath} (host=${stats.hostBytes}B, client=${stats.clientBytes}B)`)
  return tgzPath
}

function runInstall(args) {
  checkNodeVersion()
  const profile = parseFlag(args, '--profile') ?? 'desktop'
  const mode = parseFlag(args, '--mode') ?? 'link'
  if (mode !== 'link' && mode !== 'pack') {
    throw new Error(`Unsupported --mode "${mode}"; expected "link" or "pack"`)
  }
  runDoctor(['--json'])
  const target = mode === 'pack' ? runPack(['--out', join(REPO, '.dist')]) : (runBuild(), verifyBundle(), REPO)
  const dsh = findDshBin()
  console.log(`Installing ${target} into DSH profile "${profile}"...`)
  execFileSync(dsh, ['plugin', '--profile', profile, 'add', target], { stdio: 'inherit' })
  console.log('Done. Verify inside DSH with `/acp-status` or Settings → General → ACP backends.')
}

const NPM_PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/u
const SEMVER_EXACT_RE = /^((?:0|[1-9]\d*))\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/u
const LANGUAGE_ID_RE = /^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/u
const DATA_ICON_RE = /^data:(?:image\/svg\+xml|image\/png|image\/jpeg|image\/webp);base64,([A-Za-z0-9+/]*={0,2})$/u
const BASE64_QUAD_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u
const MAX_INLINE_ICON_BYTES = 32 * 1024
const MAX_PUBLISH_TIMESTAMP = 1e11

export function parseSemver(version) {
  if (typeof version !== 'string') return null
  const match = SEMVER_EXACT_RE.exec(version)
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
    build: match[5] ? match[5].split('.') : [],
  }
}

/** Descending SemVer 2.0.0 comparator (matches `semver.rcompare`). */
export function compareSemverDesc(left, right) {
  const a = parseSemver(left)
  const b = parseSemver(right)
  if (!a || !b) throw new Error(`Invalid SemVer comparison: "${left}" vs "${right}"`)
  if (a.major !== b.major) return b.major - a.major
  if (a.minor !== b.minor) return b.minor - a.minor
  if (a.patch !== b.patch) return b.patch - a.patch
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0
  if (a.prerelease.length === 0) return -1
  if (b.prerelease.length === 0) return 1
  const len = Math.max(a.prerelease.length, b.prerelease.length)
  for (let i = 0; i < len; i += 1) {
    const ai = a.prerelease[i]
    const bi = b.prerelease[i]
    if (ai === undefined) return 1
    if (bi === undefined) return -1
    if (ai === bi) continue
    const aNum = /^\d+$/u.test(ai)
    const bNum = /^\d+$/u.test(bi)
    if (aNum && bNum) return Number(bi) - Number(ai)
    if (aNum) return 1
    if (bNum) return -1
    return ai < bi ? 1 : -1
  }
  return 0
}

function assertLocalizedText(value, path) {
  if (typeof value === 'string') {
    if (value.trim() === '') throw new Error(`${path} must be a non-empty string`)
    return
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${path} must be a string or language object`)
  }
  if (!Object.hasOwn(value, 'en')) throw new Error(`${path} must contain "en"`)
  for (const [lang, text] of Object.entries(value)) {
    if (!LANGUAGE_ID_RE.test(lang)) throw new Error(`${path}.${lang} must be a lowercase BCP 47 language id`)
    if (typeof text !== 'string' || text.trim() === '') throw new Error(`${path}.${lang} must be a non-empty string`)
  }
}

/** Validate a DSH Plugin Market Index Format 1 document (`@deepseek-ai/dsh-plugin-market-index`). */
export function validateMarketIndex(doc) {
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
    throw new Error('Market index root must be an object')
  }
  if (doc.format !== 1) throw new Error('$.format must be 1')
  assertLocalizedText(doc.title, '$.title')
  if (doc.description !== undefined) assertLocalizedText(doc.description, '$.description')
  const meta = doc.metadata ?? {}
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) {
    throw new Error('$.metadata must be an object')
  }
  const categories = meta.categories ?? {}
  const labels = meta.labels ?? {}
  for (const [id, decl] of Object.entries(categories)) {
    if (!id) throw new Error('$.metadata.categories must not contain an empty id')
    assertLocalizedText(decl?.title, `$.metadata.categories.${id}.title`)
  }
  for (const [id, decl] of Object.entries(labels)) {
    if (!id) throw new Error('$.metadata.labels must not contain an empty id')
    assertLocalizedText(decl?.title, `$.metadata.labels.${id}.title`)
  }
  if (!Array.isArray(doc.plugins)) throw new Error('$.plugins must be an array')
  const seenNames = new Set()
  doc.plugins.forEach((plugin, idx) => {
    const p = `$.plugins[${idx}]`
    if (typeof plugin?.name !== 'string' || plugin.name.length > 214 || !NPM_PACKAGE_NAME_RE.test(plugin.name)) {
      throw new Error(`${p}.name must be a valid npm package name`)
    }
    if (seenNames.has(plugin.name)) throw new Error(`${p}.name duplicates ${plugin.name}`)
    seenNames.add(plugin.name)
    if (plugin.title !== undefined) assertLocalizedText(plugin.title, `${p}.title`)
    if (plugin.description !== undefined) assertLocalizedText(plugin.description, `${p}.description`)
    if (plugin.icon !== undefined) {
      if (typeof plugin.icon !== 'string' || plugin.icon.trim() === '') throw new Error(`${p}.icon must be a non-empty string`)
      if (plugin.icon.startsWith('data:')) {
        const m = DATA_ICON_RE.exec(plugin.icon)
        const payload = m?.[1]
        if (!payload || !BASE64_QUAD_RE.test(payload)) {
          throw new Error(`${p}.icon must be a base64 SVG, PNG, JPEG, or WebP data URL`)
        }
        const bytes = (payload.length / 4) * 3 - (payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0)
        if (bytes > MAX_INLINE_ICON_BYTES) {
          throw new Error(`${p}.icon exceeds 32 KiB inline icon limit (${bytes} bytes)`)
        }
      } else {
        const u = new URL(plugin.icon)
        if (u.protocol !== 'https:') throw new Error(`${p}.icon URL must use https:`)
      }
    }
    if (plugin.homepage !== undefined) {
      const u = new URL(plugin.homepage)
      if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error(`${p}.homepage must use http(s):`)
    }
    if (plugin.repository !== undefined) {
      const repoUrl = plugin.repository?.url
      if (typeof repoUrl !== 'string') throw new Error(`${p}.repository.url must be a string`)
      const u = new URL(repoUrl)
      if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password || repoUrl.includes('?') || repoUrl.includes('#')) {
        throw new Error(`${p}.repository.url must be a clean http(s) URL without credentials, query, or fragment`)
      }
    }
    const pm = plugin.metadata ?? {}
    if (pm.category !== undefined && pm.category !== null && !Object.hasOwn(categories, pm.category)) {
      throw new Error(`${p}.metadata.category references undeclared category "${pm.category}"`)
    }
    if (pm.labels !== undefined && pm.labels !== null) {
      if (!Array.isArray(pm.labels)) throw new Error(`${p}.metadata.labels must be an array`)
      if (new Set(pm.labels).size !== pm.labels.length) throw new Error(`${p}.metadata.labels must not repeat labels`)
      for (const labelId of pm.labels) {
        if (!Object.hasOwn(labels, labelId)) throw new Error(`${p}.metadata.labels references undeclared label "${labelId}"`)
      }
    }
    if (!Array.isArray(plugin.versions) || plugin.versions.length === 0) {
      throw new Error(`${p}.versions must be a non-empty array`)
    }
    const seenVersions = new Set()
    plugin.versions.forEach((ver, vIdx) => {
      const vp = `${p}.versions[${vIdx}]`
      if (!parseSemver(ver?.version)) throw new Error(`${vp}.version must be an exact SemVer version`)
      if (seenVersions.has(ver.version)) throw new Error(`${vp}.version duplicates ${ver.version}`)
      seenVersions.add(ver.version)
      if (vIdx > 0 && compareSemverDesc(plugin.versions[vIdx - 1].version, ver.version) >= 0) {
        throw new Error(`${p}.versions must be sorted in strictly descending SemVer order`)
      }
      if (
        typeof ver.publishTimestamp !== 'number'
        || !Number.isInteger(ver.publishTimestamp)
        || ver.publishTimestamp < 0
        || ver.publishTimestamp >= MAX_PUBLISH_TIMESTAMP
      ) {
        throw new Error(`${vp}.publishTimestamp must be an integer Unix timestamp in [0, 1e11)`)
      }
      if (ver.source?.type !== 'npm' && ver.source?.type !== 'git') {
        throw new Error(`${vp}.source.type must be "npm" or "git"`)
      }
      if (ver.source.type === 'git' && !/^[0-9a-f]{40}$/u.test(ver.source.commit ?? '')) {
        throw new Error(`${vp}.source.commit must be a lowercase 40-hex commit SHA`)
      }
      if (ver.engines?.dsh !== undefined) {
        if (typeof ver.engines.dsh !== 'string' || ver.engines.dsh.trim() === '' || ver.engines.dsh.startsWith('workspace:')) {
          throw new Error(`${vp}.engines.dsh must be a valid non-workspace SemVer range`)
        }
      }
    })
  })
  return doc
}

function defaultPublishTimestamp(repoDir) {
  try {
    const out = execFileSync('git', ['log', '-1', '--format=%ct'], { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    const parsed = Number(out)
    if (Number.isInteger(parsed) && parsed > 0 && parsed < MAX_PUBLISH_TIMESTAMP) return parsed
  } catch {
    // Fallback to wall-clock seconds outside a git checkout.
  }
  return Math.floor(Date.now() / 1000)
}

function canonicalRepositoryWebUrl(rawRepo) {
  const raw = typeof rawRepo === 'string' ? rawRepo : rawRepo?.url
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  const cleaned = raw.trim().replace(/^git\+/iu, '').replace(/\.git$/iu, '').replace(/[?#].*$/u, '')
  const url = new URL(cleaned)
  return url.href.endsWith('/') ? url.href.slice(0, -1) : url.href
}

export function buildMarketIndex({
  repoDir = REPO,
  mergeFiles = [],
  publishTimestamp,
} = {}) {
  const pkg = JSON.parse(readFileSync(join(repoDir, 'package.json'), 'utf8'))
  const en = JSON.parse(readFileSync(join(repoDir, 'locale/en.json'), 'utf8'))
  const zh = JSON.parse(readFileSync(join(repoDir, 'locale/zh.json'), 'utf8'))
  const iconBytes = readFileSync(join(repoDir, 'icon.svg'))
  const iconDataUrl = `data:image/svg+xml;base64,${iconBytes.toString('base64')}`

  const versionMap = new Map()
  for (const file of mergeFiles) {
    if (!file || !existsSync(file)) continue
    try {
      const existing = JSON.parse(readFileSync(file, 'utf8'))
      const matched = Array.isArray(existing?.plugins)
        ? existing.plugins.find(entry => entry?.name === pkg.name)
        : undefined
      if (Array.isArray(matched?.versions)) {
        for (const v of matched.versions) {
          if (parseSemver(v?.version) && Number.isInteger(v?.publishTimestamp) && v.publishTimestamp >= 0) {
            versionMap.set(v.version, {
              version: v.version,
              publishTimestamp: v.publishTimestamp,
              source: v.source?.type === 'git' ? v.source : { type: 'npm' },
              engines: typeof v.engines === 'object' && v.engines !== null ? v.engines : {},
            })
          }
        }
      }
    } catch {
      // Ignore unreadable merge candidate; final document is strictly validated below.
    }
  }

  const prevCurrent = versionMap.get(pkg.version)
  const resolvedTimestamp = publishTimestamp !== undefined
    ? Number(publishTimestamp)
    : (prevCurrent?.publishTimestamp ?? defaultPublishTimestamp(repoDir))

  versionMap.set(pkg.version, {
    version: pkg.version,
    publishTimestamp: resolvedTimestamp,
    source: { type: 'npm' },
    engines: pkg.engines?.dsh ? { dsh: pkg.engines.dsh } : {},
  })

  const sortedVersions = [...versionMap.values()].sort((a, b) => compareSemverDesc(a.version, b.version))
  const repoWebUrl = canonicalRepositoryWebUrl(pkg.repository)

  const doc = {
    format: 1,
    title: {
      en: 'ACP Bridge Plugin Index',
      zh: 'ACP 桥接插件索引',
    },
    description: {
      en: `Official DSH plugin index for ${pkg.name}.`,
      zh: `${pkg.name} 官方 DSH 插件索引。`,
    },
    metadata: {
      categories: {
        agents: {
          title: {
            en: 'External Agents',
            zh: '外部智能体',
          },
        },
      },
      labels: {
        acp: {
          title: {
            en: 'ACP',
            zh: 'ACP',
          },
        },
      },
      sortKeys: {},
    },
    plugins: [
      {
        name: pkg.name,
        title: {
          en: en.meta?.title ?? en.title ?? 'ACP Bridge',
          zh: zh.meta?.title ?? zh.title ?? 'ACP 桥接',
        },
        description: {
          en: en.meta?.description ?? en.description ?? pkg.description,
          zh: zh.meta?.description ?? zh.description ?? pkg.description,
        },
        icon: iconDataUrl,
        ...(typeof pkg.author === 'string' && pkg.author.trim() !== '' ? { author: pkg.author } : {}),
        ...(typeof pkg.homepage === 'string' && pkg.homepage.trim() !== '' ? { homepage: pkg.homepage } : {}),
        ...(repoWebUrl ? { repository: { url: repoWebUrl } } : {}),
        metadata: {
          category: 'agents',
          keywords: Array.isArray(pkg.keywords) ? pkg.keywords : [],
          labels: ['acp'],
          sortKeys: {},
        },
        versions: sortedVersions,
      },
    ],
  }

  return validateMarketIndex(doc)
}

function runMarketIndex(args) {
  const outPath = resolve(REPO, parseFlag(args, '--out') ?? 'index.json')
  const extraMerge = parseFlag(args, '--merge')
  const tsRaw = parseFlag(args, '--timestamp')
  const checkOnly = args.includes('--check')
  if (checkOnly) {
    if (!existsSync(outPath)) throw new Error(`Market index is missing: ${outPath}`)
    const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'))
    const doc = validateMarketIndex(JSON.parse(readFileSync(outPath, 'utf8')))
    const plugin = doc.plugins.find(entry => entry.name === pkg.name)
    if (!plugin) throw new Error(`Market index ${outPath} does not list "${pkg.name}"`)
    if (!plugin.versions.some(v => v.version === pkg.version)) {
      throw new Error(`Market index ${outPath} does not include current version ${pkg.version}; run \`pnpm run release:index\``)
    }
    console.log(`market-index check OK (${pkg.name}@${pkg.version}, ${plugin.versions.length} version(s))`)
    return
  }
  const mergeFiles = [outPath, ...(extraMerge ? [resolve(REPO, extraMerge)] : [])]
  const doc = buildMarketIndex({
    repoDir: REPO,
    mergeFiles,
    ...(tsRaw !== undefined ? { publishTimestamp: Number(tsRaw) } : {}),
  })
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
  console.log(`Generated ${outPath} (${doc.plugins[0].name}@${doc.plugins[0].versions[0].version}, ${doc.plugins[0].versions.length} version(s))`)
}

function extractPlaceholders(str) {
  return [...str.matchAll(/\{(\w+)\}/gu)].map(m => m[1]).sort().join(',')
}

function verifyLocalesAndManifest(repoDir) {
  const en = JSON.parse(readFileSync(join(repoDir, 'locale/en.json'), 'utf8'))
  const zh = JSON.parse(readFileSync(join(repoDir, 'locale/zh.json'), 'utf8'))
  const enKeys = Object.keys(en).sort()
  const zhKeys = Object.keys(zh).sort()
  if (enKeys.join('\n') !== zhKeys.join('\n')) {
    throw new Error('locale/en.json and locale/zh.json top-level key sets do not match')
  }
  for (const key of enKeys) {
    if (typeof en[key] === 'string' && typeof zh[key] === 'string') {
      if (extractPlaceholders(en[key]) !== extractPlaceholders(zh[key])) {
        throw new Error(`Locale placeholder mismatch for key "${key}" between en.json and zh.json`)
      }
    }
  }
  for (const [label, dict] of [['locale/en.json', en], ['locale/zh.json', zh]]) {
    const detail = dict?.meta?.detail
    if (typeof detail !== 'string' || !existsSync(join(repoDir, detail))) {
      throw new Error(`${label} meta.detail ("${detail ?? ''}") does not point to an existing file`)
    }
  }
}

export function runReleaseCheck(args = [], { repoDir = REPO } = {}) {
  checkNodeVersion()
  const tag = parseFlag(args, '--tag')
  const allowPrerelease = args.includes('--allow-prerelease')
  const pkg = JSON.parse(readFileSync(join(repoDir, 'package.json'), 'utf8'))
  if (pkg.private === true) {
    throw new Error('package.json has "private": true; remove it before publishing to npm')
  }
  if (typeof pkg.name !== 'string' || !NPM_PACKAGE_NAME_RE.test(pkg.name) || pkg.name.startsWith('@local/')) {
    throw new Error(`package.json name "${pkg.name ?? ''}" is not a publishable public npm package name`)
  }
  const parsedVer = parseSemver(pkg.version)
  if (!parsedVer) {
    throw new Error(`package.json version "${pkg.version ?? ''}" must be an exact SemVer version`)
  }
  if (!allowPrerelease && parsedVer.prerelease.length > 0) {
    throw new Error(
      `package.json version "${pkg.version}" is a prerelease; DSH hides prereleases from default update notifications (pass --allow-prerelease if intentional)`,
    )
  }
  if (tag !== undefined && tag !== `v${pkg.version}`) {
    throw new Error(`Release tag "${tag}" does not match package.json version "v${pkg.version}"`)
  }
  if (!pkg.dsh?.bundle?.patch || !existsSync(join(repoDir, pkg.dsh.bundle.patch))) {
    throw new Error('package.json dsh.bundle.patch must point to an existing patch file')
  }
  const requiredFiles = ['index.js', 'client.js', 'cordis.patch.yml', 'locale/en.json', 'locale/zh.json', 'docs', 'icon.svg', 'README.md', 'README.zh.md', 'LICENSE']
  for (const rel of requiredFiles) {
    if (!existsSync(join(repoDir, rel))) {
      throw new Error(`Required release file is missing: ${rel}`)
    }
  }
  verifyLocalesAndManifest(repoDir)
  const bundleStats = verifyBundle({ buildIfMissing: false, repoDir })
  const indexPath = join(repoDir, 'index.json')
  if (!existsSync(indexPath)) {
    throw new Error('index.json is missing; run `pnpm run release:index` before releasing')
  }
  const indexDoc = validateMarketIndex(JSON.parse(readFileSync(indexPath, 'utf8')))
  const listed = indexDoc.plugins.find(entry => entry.name === pkg.name)
  if (!listed || !listed.versions.some(v => v.version === pkg.version)) {
    throw new Error(`index.json does not list ${pkg.name}@${pkg.version}; run \`pnpm run release:index\``)
  }
  console.log(`release-check OK (${pkg.name}@${pkg.version}, host=${bundleStats.hostBytes}B, client=${bundleStats.clientBytes}B)`)
  return { name: pkg.name, version: pkg.version, ...bundleStats }
}

function runPrepare() {
  const hasSource = existsSync(join(REPO, 'src', 'index.ts')) && existsSync(join(REPO, 'src', 'client', 'index.ts'))
  const esbuildBin = join(REPO, 'node_modules', '.bin', process.platform === 'win32' ? 'esbuild.cmd' : 'esbuild')
  if (hasSource && existsSync(esbuildBin)) {
    checkNodeVersion()
    runBuild()
    const stats = verifyBundle()
    console.log(`prepare OK (index.js=${stats.hostBytes}B, client.js=${stats.clientBytes}B)`)
    return
  }
  if (existsSync(join(REPO, 'index.js')) && existsSync(join(REPO, 'client.js'))) {
    const stats = verifyBundle()
    console.log(`prepare OK (prebuilt index.js=${stats.hostBytes}B, client.js=${stats.clientBytes}B)`)
    return
  }
  throw new Error('Cannot build bundle during prepare: esbuild or src/ is missing')
}

function main() {
  const [command = 'doctor', ...rest] = process.argv.slice(2)
  switch (command) {
    case 'prepare':
      runPrepare()
      break
    case 'verify-bundle': {
      const stats = verifyBundle({ buildIfMissing: true })
      console.log(`verify-bundle OK (index.js=${stats.hostBytes}B, client.js=${stats.clientBytes}B)`)
      break
    }
    case 'market-index':
      runMarketIndex(rest)
      break
    case 'release-check':
      runReleaseCheck(rest)
      break
    case 'doctor':
      runDoctor(rest)
      break
    case 'pack':
      runPack(rest)
      break
    case 'install':
      runInstall(rest)
      break
    default:
      console.error(`Unknown setup command "${command}". Usage: setup.mjs <prepare|verify-bundle|market-index|release-check|doctor|install|pack>`)
      process.exit(2)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
