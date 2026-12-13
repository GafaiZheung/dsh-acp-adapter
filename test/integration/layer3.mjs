#!/usr/bin/env node
/**
 * Layer 3 — isolated DSH integration for `@local/dsh-acp-bridge`.
 *
 * Creates a throwaway `DSH_HOME` under /tmp (never `~/.dsh`), copies the shipped
 * `headless` profile template into a custom profile, installs the plugin bundle
 * plus two test-only bundles (approval answerer + driver), disables the shipped
 * one-shot runner, composes a test-only `agent-preset-registry` and two fake ACP
 * backends, and boots the real host.
 *
 * The driver bundle creates a preset session, prompts through the standard agent
 * loop, and asserts the DSH-side facts; this runner additionally verifies the
 * persisted JSONL log, the process table, and that the real profile was never
 * touched.
 *
 * Usage:
 *   node test/integration/layer3.mjs [--keep] [--home <dir>]
 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..', '..')
const DSH = process.env.DSH_BIN ?? '/usr/local/bin/dsh'
const FAKE_ACP = join(REPO, 'test', 'fake-acp.mjs')
const REAL_DSH_HOME = join(process.env.HOME ?? '', '.dsh')

const args = process.argv.slice(2)
const keep = args.includes('--keep')
const homeArgIndex = args.indexOf('--home')
const tmpBase = process.platform !== 'win32' && existsSync('/tmp') ? '/tmp' : tmpdir()
const home = homeArgIndex >= 0 && args[homeArgIndex + 1] !== undefined
  ? resolve(args[homeArgIndex + 1])
  : mkdtempSync(join(tmpBase, 'dsh-acp-layer3-'))

const results = []
function record(name, ok, detail) {
  results.push({ name, ok, detail })
  const mark = ok ? 'PASS' : 'FAIL'
  console.log(`[${mark}] ${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

function run(command, commandArgs, options = {}) {
  return execFileSync(command, commandArgs, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  })
}

function aliveServers(stateDir) {
  // The fake server writes a heartbeat file while alive; a stale heartbeat
  // (SIGKILL without cleanup) counts as dead after 700ms.
  if (!existsSync(stateDir)) return []
  const alive = []
  for (const entry of readdirSync(stateDir)) {
    if (!entry.startsWith('alive-')) continue
    try {
      const parsed = JSON.parse(readFileSync(join(stateDir, entry), 'utf8'))
      if (typeof parsed.hb === 'number' && Date.now() - parsed.hb < 700) alive.push(parsed.pid)
    } catch {
      /* torn write or removed file */
    }
  }
  return alive
}

function sleep(ms) {
  return new Promise(resolveSleep => setTimeout(resolveSleep, ms))
}

// Build with the repository's own esbuild/setup runner so the bundles under test are current.
function buildBundles() {
  run(process.execPath, [join(REPO, 'scripts', 'setup.mjs'), 'prepare'], {
    cwd: REPO,
    stdio: 'ignore',
  })
}

async function main2() {
  console.log(`DSH_HOME=${home}`)
  if (resolve(home).startsWith(resolve(REAL_DSH_HOME))) throw new Error('refusing to run against the real ~/.dsh profile')

  buildBundles()
  const realHomeStamp = existsSync(REAL_DSH_HOME) ? statSync(REAL_DSH_HOME).mtimeMs : undefined

  // 1. Create the isolated custom profile from the shipped headless template.
  mkdirSync(home, { recursive: true })
  const baseEnv = { ...process.env, DSH_HOME: home, npm_config_cache: '/tmp/npm-cache', npm_config_store_dir: '/tmp/pnpm-store' }
  run(DSH, ['--profile', 'itest', '--from-default-profile', 'headless', '--dump-config'], { env: baseEnv })
  const profileDir = join(home, 'profiles', 'itest')
  record('isolated profile created from the headless template', existsSync(join(profileDir, 'package.json')), profileDir)

  // 2. Install the plugin bundle and the two test-only bundles.
  for (const bundle of [REPO, join(HERE, 'approval-bundle'), join(HERE, 'driver-bundle')]) {
    run(DSH, ['plugin', '--profile', 'itest', 'add', bundle], { env: baseEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  }
  const installedBefore = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
  record(
    'plugin bundles installed into the profile',
    ['@local/dsh-acp-bridge', '@local/dsh-test-approval-answerer', '@local/dsh-test-acp-driver']
      .every(name => name in (installedBefore.dependencies ?? {})),
    JSON.stringify(Object.keys(installedBefore.dependencies ?? {})),
  )

  // 3. Compose the test-only patch layer.
  const decisionFile = join(home, 'itest-decision.txt')
  const reportFile = join(home, 'itest-report.json')
  const progressFile = join(home, 'itest-progress.jsonl')
  const stateDir = join(home, 'fake-acp-state')
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(decisionFile, 'allowed-once')
  const patch = `# Test-only composition for @local/dsh-acp-bridge (never installed into a real profile).
- id: headless-runner
  disabled: true
- id: session-persistence-jsonl
  config:
    root: ${JSON.stringify(join(home, 'sessions'))}
    compression: 'none'
- insert:
    - id: agent-preset-registry
      name: '@deepseek-ai/dsh-agent-preset-registry'
      config:
        default: standard
    - id: preset-standard
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: standard
        name: Standard
        order: 100
        plugins: []
- id: acp-bridge
  config:
    registerPresets: true
    maxConcurrentSessions: 4
    debug: true
    backends:
      fake:
        enabled: true
        label: Fake ACP
        command: ${JSON.stringify(process.execPath)}
        args: [${JSON.stringify(FAKE_ACP)}]
        env:
          FAKE_ACP_CAPS: '{"promptCapabilities":{"image":true,"embeddedContext":true}}'
        icon: codex
        startupTimeoutMs: 8000
        promptTimeoutMs: 750
        idleTimeoutMs: 600000
        resume: auto
        resumeStrategy: resume-or-load-drop-replay
      fake2:
        enabled: true
        label: Fake ACP 2
        command: ${JSON.stringify(process.execPath)}
        args: [${JSON.stringify(FAKE_ACP)}]
        icon: claude
        startupTimeoutMs: 8000
        promptTimeoutMs: 60000
        idleTimeoutMs: 600000
        resume: auto
        resumeStrategy: resume-or-load-drop-replay
      ghost:
        enabled: true
        label: Missing ACP CLI
        command: definitely-not-installed-acp-cli
        args: []
        icon: generic
`
  writeFileSync(join(profileDir, 'cordis.patch.yml'), patch)

  // 4. Boot the real host in the isolated home.
  const stdoutPath = join(home, 'host.stdout.log')
  const stderrPath = join(home, 'host.stderr.log')
  const child = spawn(DSH, ['--profile', 'itest', 'itest-task'], {
    cwd: REPO,
    env: {
      ...baseEnv,
      DSH_PERMISSION_MODE: 'workspace-write',
      DSH_ITEST_REPORT: reportFile,
      DSH_ITEST_DECISION_FILE: decisionFile,
      DSH_ITEST_DECISION: 'allowed-once',
      DSH_ITEST_PROGRESS: progressFile,
      FAKE_ACP_STATE_DIR: stateDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  // The fake server heartbeats its own liveness; sampling that directory gives
  // exact archive/dispose reaping evidence without needing a process table.
  const psSamples = []
  const psTimer = setInterval(() => {
    psSamples.push({ at: Date.now(), pids: aliveServers(stateDir).length })
  }, 100)
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk) => { stdout += chunk })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  const exit = await new Promise((resolveExit) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      resolveExit({ code: null, signal: 'timeout' })
    }, 120_000)
    child.on('exit', (code, signal) => {
      clearTimeout(timer)
      resolveExit({ code, signal })
    })
  })
  clearInterval(psTimer)
  // One post-exit sample so a dispose that happened just before exit is still observable.
  psSamples.push({ at: Date.now(), pids: aliveServers(stateDir).length })
  writeFileSync(stdoutPath, stdout)
  writeFileSync(stderrPath, stderr)
  record('host exited cleanly', exit.code === 0, `code=${String(exit.code)} signal=${String(exit.signal)}`)

  // 5. Driver report.
  let report
  try {
    report = JSON.parse(readFileSync(reportFile, 'utf8'))
  } catch (error) {
    record('driver report written', false, `${String(error)}\nSTDERR tail:\n${stderr.slice(-4000)}`)
    report = undefined
  }
  if (report !== undefined) {
    record('driver report ok', report.ok === true, JSON.stringify(report.failures))
    for (const step of report.steps ?? []) record(`  · ${step.name}`, step.ok !== false, step.detail)
    if (report.meta?.roster !== undefined) console.log(`roster: ${JSON.stringify(report.meta.roster)}`)
    const rosterIds = (report.meta?.roster ?? []).map(preset => preset.id)
    record(
      'unresolved backend still listed in the preset roster',
      rosterIds.includes('acp-ghost'),
      JSON.stringify(rosterIds),
    )
  }

  // 5b. Process lifecycle: correlate the outer ps samples with driver phase markers.
  const phases = existsSync(progressFile)
    ? readFileSync(progressFile, 'utf8').split('\n').filter(line => line.trim() !== '').map(line => JSON.parse(line))
    : []
  const phaseAt = name => phases.find(phase => phase.phase === name)?.at
  const samplesBetween = (from, to) => psSamples.filter(sample => sample.at >= from && (to === undefined || sample.at <= to))
  const maxPids = Math.max(0, ...psSamples.map(sample => sample.pids))
  record('CLI process observed during the run', maxPids >= 1, `max concurrent=${String(maxPids)}`)
  const archiveStart = phaseAt('archive-start')
  const archiveDispatched = phaseAt('archive-dispatched')
  const resumeStart = phaseAt('resume-start')
  const disposeDone = phaseAt('dispose-done')
  if (archiveStart !== undefined && archiveDispatched !== undefined) {
    const beforeArchive = samplesBetween(archiveStart - 2_000, archiveStart)
    record('CLI process live before archive', beforeArchive.some(sample => sample.pids >= 1), `max=${String(Math.max(0, ...beforeArchive.map(s => s.pids)))}`)
    const afterArchive = samplesBetween(archiveDispatched + 500, resumeStart)
    record(
      'archive reaped the CLI before the resume prompt',
      afterArchive.length > 0 && afterArchive.every(sample => sample.pids === 0),
      JSON.stringify(afterArchive.map(sample => sample.pids).slice(0, 12)),
    )
  } else {
    record('archive phase markers present', false)
  }
  if (disposeDone !== undefined) {
    const afterDispose = samplesBetween(disposeDone + 400)
    record(
      'plugin dispose reaped the CLI',
      afterDispose.length > 0 && afterDispose.every(sample => sample.pids === 0),
      JSON.stringify(afterDispose.map(sample => sample.pids).slice(0, 12)),
    )
  } else {
    record('dispose phase marker present', false)
  }

  // 6. Persisted JSONL log: standard events only, contiguous seq, paired turns/steps/tools.
  const sessionsRoot = join(home, 'sessions')
  const logFiles = existsSync(sessionsRoot) ? jsonlFiles(sessionsRoot) : []
  record('session JSONL logs exist', logFiles.length > 0, `${String(logFiles.length)} file(s)`)
  const events = []
  const eventsByFile = new Map()
  let parseFailures = 0
  for (const file of logFiles) {
    const fileEvents = []
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (line.trim() === '') continue
      try {
        const parsed = JSON.parse(line)
        if (typeof parsed?.type === 'string' && typeof parsed?.seq === 'number') {
          events.push(parsed)
          fileEvents.push(parsed)
        }
      } catch {
        parseFailures += 1
      }
    }
    eventsByFile.set(file, fileEvents)
  }
  record('every JSONL line parses', parseFailures === 0, `${String(parseFailures)} bad line(s)`)
  record('durable events persisted (uncompressed)', events.length > 20, `${String(events.length)} events`)
  const types = [...new Set(events.map(event => event.type))].sort()
  const nonStandard = types.filter(type => type.toLowerCase().includes('acp'))
  record('persisted log contains no ACP-specific event types', nonStandard.length === 0, JSON.stringify(nonStandard))
  // One JSONL file is one session; pick the session the driver exercised most.
  const firstSession = [...eventsByFile.values()].sort((a, b) => b.length - a.length)[0] ?? []
  const pairs = (open, close) => firstSession.filter(event => event.type === close).length > 0
    && firstSession.filter(event => event.type === open).length === firstSession.filter(event => event.type === close).length
  record('turn/start and turn/end paired', pairs('turn/start', 'turn/end'))
  record('step/start and step/end paired', pairs('step/start', 'step/end'))
  const calls = firstSession.filter(event => event.type === 'tool/call').map(event => event.data?.callId)
  const resultsSeen = firstSession
    .filter(event => event.type === 'tool/result')
    .map(event => event.data?.message?.toolCallId ?? event.data?.toolCallId)
  record('every tool/call has a tool/result', calls.length > 0 && calls.every(callId => resultsSeen.includes(callId)), `${String(calls.length)} call(s), ${String(resultsSeen.length)} result(s)`)
  const failedResults = firstSession
    .filter(event => event.type === 'tool/result')
    .filter(event => event.data?.message?.isError === true).length
  record('no mirrored tool failed unexpectedly', failedResults === 0, `${String(failedResults)} failed`)
  const seqs = firstSession.map(event => event.seq)
  record(
    'persisted seq is contiguous from 0',
    seqs.length > 0 && seqs.every((seq, index) => seq === index),
    `${String(seqs.length)} events`,
  )
  record('session title persisted', firstSession.some(event => event.type === 'session/title'))
  record('approval audit persisted', firstSession.some(event => event.type === 'approval/asked') && firstSession.some(event => event.type === 'approval/decided'))
  console.log(`persisted event types: ${types.join(', ')}`)

  // 6b. Durable ACP session mapping (plugin storage domain, not the session log).
  const storagesRoot = join(home, 'storages')
  let mappingFound = false
  if (existsSync(storagesRoot)) {
    for (const file of jsonFiles(storagesRoot)) {
      try {
        const text = readFileSync(file, 'utf8')
        if (text.includes('acpSessionId') && text.includes('sess_fake')) mappingFound = true
      } catch {
        /* unreadable temporary file */
      }
    }
  }
  record('ACP session id persisted in the plugin storage domain', mappingFound)

  // 7. No orphan CLI processes from this run.
  await sleep(500)
  const leftovers = aliveServers(stateDir)
  record('no orphan fake-ACP process remains', leftovers.length === 0, JSON.stringify(leftovers))

  // 8. Real profile untouched.
  const realHomeStampAfter = existsSync(REAL_DSH_HOME) ? statSync(REAL_DSH_HOME).mtimeMs : undefined
  record('real ~/.dsh profile untouched', realHomeStamp === realHomeStampAfter, `${String(realHomeStamp)} -> ${String(realHomeStampAfter)}`)
  record(
    'DSH_HOME points at the throwaway home',
    [tmpdir(), '/tmp', '/private/tmp'].some(root => {
      const child = relative(resolve(root), resolve(home))
      return child !== '' && !child.startsWith('..') && !isAbsolute(child)
    }) && !resolve(home).startsWith(resolve(REAL_DSH_HOME)),
    home,
  )

  const failed = results.filter(result => !result.ok)
  console.log(`\nLayer 3: ${results.length - failed.length}/${results.length} checks passed`)
  if (failed.length > 0) {
    console.log('failures:')
    for (const failure of failed) console.log(` - ${failure.name}: ${String(failure.detail).slice(0, 800)}`)
    console.log(`logs: ${stdoutPath}\n      ${stderrPath}`)
  }
  if (!keep && failed.length === 0) {
    // Leave the throwaway home only on request; the real profile is never involved.
    rmSync(home, { recursive: true, force: true })
  }
  process.exit(failed.length === 0 ? 0 : 1)
}

function jsonFiles(root) {
  const out = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) out.push(...jsonFiles(path))
    else if (entry.isFile()) out.push(path)
  }
  return out
}

function jsonlFiles(root) {
  const out = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) out.push(...jsonlFiles(path))
    else if (entry.isFile() && path.endsWith('.jsonl')) out.push(path)
  }
  return out
}

main2().catch((error) => {
  console.error('layer3 runner failed:', error)
  process.exit(1)
})
