/**
 * Shared fixtures for the ACP test layers: a recording spawner, a client
 * factory pointed at `test/fake-acp.mjs`, and small event-collection helpers.
 */
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { createAcpClient, type AcpEvent, type StdioAcpClient } from '../src/acp/index'
import type { AcpLogger, AcpProcessHandle, AcpProcessSpawner, AcpSpawnSpec } from '../src/acp/types'
import { createNodeProcessSpawner } from './node-spawner'

const HERE = dirname(fileURLToPath(import.meta.url))

export const FAKE_ACP_PATH = join(HERE, 'fake-acp.mjs')

export interface RecordedMessage {
  readonly raw: Record<string, unknown>
}

/** Spawner wrapper that records every outbound NDJSON message the client writes. */
export interface RecordingSpawner extends AcpProcessSpawner {
  readonly messages: RecordedMessage[]
  readonly pids: number[]
}

export function createRecordingSpawner(base: AcpProcessSpawner = createNodeProcessSpawner()): RecordingSpawner {
  const messages: RecordedMessage[] = []
  const pids: number[] = []
  return {
    messages,
    pids,
    resolveExecutable: base.resolveExecutable.bind(base),
    spawn(spec: AcpSpawnSpec): AcpProcessHandle {
      const handle = base.spawn(spec)
      const originalWrite = handle.stdin.write.bind(handle.stdin)
      handle.stdin.write = ((chunk: unknown, ...rest: unknown[]) => {
        const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8')
        for (const line of text.split('\n')) {
          if (line.trim() === '') continue
          try {
            messages.push({ raw: JSON.parse(line) as Record<string, unknown> })
          } catch {
            messages.push({ raw: { malformed: line } })
          }
        }
        return (originalWrite as (...args: unknown[]) => boolean)(chunk, ...rest)
      }) as typeof handle.stdin.write
      const pid = handle.processId?.()
      if (pid !== undefined) pids.push(pid)
      return handle
    },
  }
}

export const silentLogger: AcpLogger = { debug: () => {}, warn: () => {}, error: () => {} }

export interface TestClientOptions {
  readonly env?: Readonly<Record<string, string>>
  readonly backendId?: string
  readonly label?: string
  readonly cwd?: string
  readonly logger?: AcpLogger
  readonly args?: readonly string[]
  readonly command?: string
  readonly spawner?: AcpProcessSpawner
  readonly startupTimeoutMs?: number
  readonly promptTimeoutMs?: number
  readonly openToolTimeoutMs?: number
  readonly cancelGraceMs?: number
  readonly askQuestion?: import('../src/acp/client').CreateAcpClientOptions['askQuestion']
  readonly onSessionTitle?: import('../src/acp/client').CreateAcpClientOptions['onSessionTitle']
  readonly onAuthStatus?: import('../src/acp/client').CreateAcpClientOptions['onAuthStatus']
  readonly onQuotaStatus?: import('../src/acp/client').CreateAcpClientOptions['onQuotaStatus']
  readonly onSessionCost?: import('../src/acp/client').CreateAcpClientOptions['onSessionCost']
  readonly onAvailableCommands?: import('../src/acp/client').CreateAcpClientOptions['onAvailableCommands']
  readonly experimentalAcpV2?: boolean
  readonly onBackgroundEvent?: import('../src/acp/client').CreateAcpClientOptions['onBackgroundEvent']
}

export interface TestClient {
  readonly client: StdioAcpClient
  readonly spawner: RecordingSpawner
}

/** Create one client against the fake ACP server. */
export function createTestClient(options: TestClientOptions = {}): TestClient {
  const spawner = createRecordingSpawner(options.spawner ?? createNodeProcessSpawner())
  const client = createAcpClient({
    backend: {
      id: options.backendId ?? 'fake',
      label: options.label ?? 'Fake ACP',
      command: options.command ?? process.execPath,
      args: options.args ?? [FAKE_ACP_PATH],
      ...options.env === undefined ? {} : { env: options.env },
      startupTimeoutMs: options.startupTimeoutMs ?? 8_000,
      promptTimeoutMs: options.promptTimeoutMs ?? 8_000,
      ...options.openToolTimeoutMs === undefined ? {} : { openToolTimeoutMs: options.openToolTimeoutMs },
      cancelGraceMs: options.cancelGraceMs ?? 1_000,
      eofExitGraceMs: 700,
      terminateWaitMs: 2_500,
    },
    cwd: options.cwd ?? process.cwd(),
    spawner,
    logger: options.logger ?? silentLogger,
    askQuestion: options.askQuestion,
    ...options.onSessionTitle === undefined ? {} : { onSessionTitle: options.onSessionTitle },
    ...options.onAuthStatus === undefined ? {} : { onAuthStatus: options.onAuthStatus },
    ...options.onQuotaStatus === undefined ? {} : { onQuotaStatus: options.onQuotaStatus },
    ...options.onSessionCost === undefined ? {} : { onSessionCost: options.onSessionCost },
    ...options.onAvailableCommands === undefined ? {} : { onAvailableCommands: options.onAvailableCommands },
    ...options.experimentalAcpV2 === undefined ? {} : { experimentalAcpV2: options.experimentalAcpV2 },
    ...options.onBackgroundEvent === undefined ? {} : { onBackgroundEvent: options.onBackgroundEvent },
  })
  return { client, spawner }
}

export interface ConsumeOptions {
  readonly text: string
  readonly onEvent?: (event: AcpEvent) => void
  readonly signal?: AbortSignal
  readonly stopAfter?: (event: AcpEvent) => boolean
}

/** Consume one prompt to settlement, returning every emitted event. */
export async function consumePrompt(
  client: StdioAcpClient,
  sessionId: string,
  options: ConsumeOptions,
): Promise<AcpEvent[]> {
  const events: AcpEvent[] = []
  for await (const event of client.prompt({
    sessionId,
    text: options.text,
    signal: options.signal ?? new AbortController().signal,
  })) {
    events.push(event)
    options.onEvent?.(event)
    if (options.stopAfter?.(event) === true) break
    if (event.type === 'done' || event.type === 'error') break
  }
  return events
}

/** Resolve after `ms`; unref'd so interrupted suites never hang. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/** Answer every permission event with the given decision while consuming. */
export function autoRespond(
  client: StdioAcpClient,
  decision: string | { kind: 'selected'; optionId: string } | { kind: 'cancelled' },
): (event: AcpEvent) => void {
  return (event) => {
    if (event.type === 'permission') client.respondPermission(event.requestId, decision)
  }
}

/** Wait for a process to disappear; returns true when `kill(pid, 0)` reports ESRCH. */
export async function waitForProcessExit(pid: number, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true
    }
    await sleep(50)
  }
  return false
}
