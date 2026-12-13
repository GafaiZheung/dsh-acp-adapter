#!/usr/bin/env node
/**
 * Zero-dependency installation, packaging, and diagnostic CLI for `@local/dsh-acp-bridge`.
 *
 * Commands:
 *   node scripts/setup.mjs prepare
 *   node scripts/setup.mjs verify-bundle
 *   node scripts/setup.mjs doctor [--backend <id>] [--json]
 *   node scripts/setup.mjs install [--profile <name>] [--mode link|pack]
 *   node scripts/setup.mjs pack [--out <dir>]
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { accessSync, constants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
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

function runBuild() {
  const esbuildBin = join(REPO, 'node_modules', '.bin', process.platform === 'win32' ? 'esbuild.cmd' : 'esbuild')
  if (!existsSync(esbuildBin)) {
    throw new Error('esbuild is missing in node_modules; run `pnpm install` first')
  }
  execFileSync(esbuildBin, [
    'src/index.ts', '--bundle', '--platform=node', '--format=esm', '--target=node22', '--outfile=index.js', '--external:@deepseek-ai/*',
  ], { cwd: REPO, stdio: 'inherit' })
  execFileSync(esbuildBin, [
    'src/client/index.ts', '--bundle', '--platform=browser', '--format=iife', '--target=es2022', '--minify', '--outfile=client.js',
  ], { cwd: REPO, stdio: 'inherit' })
}

function verifyBundle({ buildIfMissing = false } = {}) {
  const hostPath = join(REPO, 'index.js')
  const clientPath = join(REPO, 'client.js')
  if ((!existsSync(hostPath) || !existsSync(clientPath)) && buildIfMissing) {
    runBuild()
  }
  const missing = [hostPath, clientPath, join(REPO, 'cordis.patch.yml'), join(REPO, 'locale/en.json'), join(REPO, 'locale/zh.json')]
    .filter(file => !existsSync(file))
  if (missing.length > 0) {
    throw new Error(`Missing required build/package artifacts: ${missing.join(', ')}`)
  }
  const hostCode = readFileSync(hostPath, 'utf8')
  const clientCode = readFileSync(clientPath, 'utf8')
  if (hostCode.includes('@agentclientprotocol/sdk')) {
    throw new Error('index.js must not import @agentclientprotocol/sdk at runtime')
  }
  const pkgJson = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'))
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
      console.error(`Unknown setup command "${command}". Usage: setup.mjs <prepare|verify-bundle|doctor|install|pack>`)
      process.exit(2)
  }
}

main()
