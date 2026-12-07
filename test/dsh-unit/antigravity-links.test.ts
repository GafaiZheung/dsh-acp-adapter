import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import type { AcpProcessSpawner } from '../../src/acp/types'
import { AcpSessionBinding } from '../../src/bindings'
import { createAntigravityLinkNormalizer } from '../../src/backends/builtins/antigravity-links'
import { antigravityDescriptor } from '../../src/backends/builtins/antigravity'
import { codexDescriptor } from '../../src/backends/builtins/codex'
import {
  formatDshFileDestination,
  parseAgentsWorktreePath,
  parseFileUri,
  parseSessionFileAddress,
  remapPathToWorktreeCandidate,
  sessionFileAddressFor,
} from '../../src/shared/file-links'
import { backend as makeBackend, createFakeAgent, memoryStore, silentLogger } from './fixtures'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return realpathSync(dir)
}

function createLinkedWorktreeFixture(): {
  repoRoot: string
  worktreeRoot: string
  writeWorktreeFile: (rel: string, content?: string) => string
  writeRepoFile: (rel: string, content?: string) => string
} {
  const repoRoot = makeTempDir('dsh-acp-agy-links-')
  const gitWorktreeAdmin = join(repoRoot, '.git', 'worktrees', 'dsh-7734d818-6c15')
  const worktreeRoot = join(repoRoot, '.agents', 'worktrees', 'dsh-7734d818-6c15')
  mkdirSync(gitWorktreeAdmin, { recursive: true })
  mkdirSync(worktreeRoot, { recursive: true })
  writeFileSync(join(gitWorktreeAdmin, 'commondir'), '../..\n', 'utf8')
  writeFileSync(join(worktreeRoot, '.git'), `gitdir: ${gitWorktreeAdmin}\n`, 'utf8')

  const writeAt = (base: string, rel: string, content = '# doc\n'): string => {
    const full = join(base, rel)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content, 'utf8')
    return full
  }

  return {
    repoRoot,
    worktreeRoot,
    writeWorktreeFile: (rel, content) => writeAt(worktreeRoot, rel, content),
    writeRepoFile: (rel, content) => writeAt(repoRoot, rel, content),
  }
}

/** Exact replica of DSH `MarkdownText`'s `Fp()` local-file destination parser. */
function dshParseMarkdownFileLink(dest: string): { path: string; line?: number } | undefined {
  const hash = dest.indexOf('#')
  const beforeHash = hash < 0 ? dest : dest.slice(0, hash)
  if (beforeHash.includes('?')) return undefined
  let decoded: string
  try {
    decoded = decodeURIComponent(beforeHash)
  } catch {
    return undefined
  }
  const looksLikePath = /^(?:[\\/]|\.{1,2}[\\/]|[a-z]:[\\/])/i.test(decoded)
  if (decoded.length === 0 || /[\u0000-\u001f\u007f]/.test(decoded) || (!looksLikePath && URL.canParse(decoded))) {
    return undefined
  }
  const colonMatch = hash < 0 ? /:(\d+)(?::\d+|-(\d+))?$/.exec(beforeHash) : null
  if (colonMatch !== null) decoded = decoded.slice(0, -colonMatch[0].length)
  if (decoded.length === 0) return undefined
  const lineMatch = colonMatch ?? (hash < 0 ? null : /^L(\d+)(?:-L(\d+))?$/.exec(dest.slice(hash + 1)))
  if (lineMatch === null) return { path: decoded }
  const start = Number(lineMatch[1])
  const end = lineMatch[2] === undefined ? start : Number(lineMatch[2])
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
    return { path: decoded }
  }
  return { path: decoded, line: start }
}

function runNormalizer(
  input: string,
  options: Parameters<typeof createAntigravityLinkNormalizer>[0],
  chunkSize?: number,
): string {
  const normalizer = createAntigravityLinkNormalizer(options)
  if (chunkSize === undefined) {
    return normalizer.push(input) + normalizer.flush()
  }
  let output = ''
  for (let i = 0; i < input.length; i += chunkSize) {
    output += normalizer.push(input.slice(i, i + chunkSize))
  }
  output += normalizer.flush()
  return output
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('shared file-link helpers', () => {
  it('parses POSIX, localhost, Windows, UNC, and line-suffixed file:// URIs', () => {
    expect(parseFileUri('file:///Users/a/docs/README.md')).toEqual({
      kind: 'file-uri',
      isAbsolute: true,
      path: '/Users/a/docs/README.md',
      suffix: '',
    })
    expect(parseFileUri('file://localhost/Users/a/my%20doc.md#L12-20')).toEqual({
      kind: 'file-uri',
      isAbsolute: true,
      path: '/Users/a/my doc.md',
      line: 12,
      endLine: 20,
      suffix: '#L12-L20',
    })
    expect(parseFileUri('file:///C:/repo/docs/api.md#L5-L9')).toEqual({
      kind: 'file-uri',
      isAbsolute: true,
      path: 'C:/repo/docs/api.md',
      line: 5,
      endLine: 9,
      suffix: '#L5-L9',
    })
    expect(parseFileUri('file://fileserver/share/README.md:42')).toEqual({
      kind: 'file-uri',
      isAbsolute: true,
      path: '//fileserver/share/README.md',
      line: 42,
      suffix: ':42',
    })
    expect(parseFileUri('file:///Users/a/models/purchase_receiving.py#L198,L254-L255,L379-L381,L426-L430')).toEqual({
      kind: 'file-uri',
      isAbsolute: true,
      path: '/Users/a/models/purchase_receiving.py',
      line: 198,
      suffix: '#L198',
    })
    expect(parseFileUri('file:///Users/a/docs/inventory-and-reconciliation.md#L53-L58,L85-L120')).toEqual({
      kind: 'file-uri',
      isAbsolute: true,
      path: '/Users/a/docs/inventory-and-reconciliation.md',
      line: 53,
      endLine: 58,
      suffix: '#L53-L58',
    })
    expect(parseFileUri('file:///Users/a/docs/后端开发规范.md#L33')).toEqual({
      kind: 'file-uri',
      isAbsolute: true,
      path: '/Users/a/docs/后端开发规范.md',
      line: 33,
      suffix: '#L33',
    })
    expect(parseFileUri('file:///Users/a/docs/%E5%90%8E%E7%AB%AF%E5%BC%80%E5%8F%91%E8%A7%84%E8%8C%83.md#L33')).toEqual({
      kind: 'file-uri',
      isAbsolute: true,
      path: '/Users/a/docs/后端开发规范.md',
      line: 33,
      suffix: '#L33',
    })
    expect(parseFileUri('file:///Users/a/doc.md#L10,L20-15')).toEqual({
      kind: 'file-uri',
      isAbsolute: true,
      path: '/Users/a/doc.md',
      suffix: '#L10,L20-15',
    })
    expect(parseFileUri('https://example.com/README.md')).toBeUndefined()
    expect(parseFileUri('file:///Users/a/doc.md?raw=1')).toBeUndefined()
    expect(parseFileUri('file:///Users/a/%E0%A4%A.md')).toBeUndefined()
  })

  it('formats destinations so DSH MarkdownText parses spaces, parens, %, and # safely', () => {
    const plain = formatDshFileDestination('/repo/.agents/worktrees/dsh-1/README.md', '#L10-L20')
    expect(plain).toBe('/repo/.agents/worktrees/dsh-1/README.md#L10-L20')
    expect(dshParseMarkdownFileLink(plain)).toEqual({
      path: '/repo/.agents/worktrees/dsh-1/README.md',
      line: 10,
    })

    const special = formatDshFileDestination('/repo/docs/设计 文档 (v0.2) 100% #1.md', '#L5')
    expect(special).toBe('</repo/docs/设计 文档 (v0.2) 100%25 %231.md#L5>')
    expect(dshParseMarkdownFileLink(special.slice(1, -1))).toEqual({
      path: '/repo/docs/设计 文档 (v0.2) 100% #1.md',
      line: 5,
    })
  })

  it('remaps main-repo paths to linked worktree candidates without touching worktree/git paths', () => {
    const repo = '/Users/dev/project'
    const wt = '/Users/dev/project/.agents/worktrees/dsh-1'
    expect(remapPathToWorktreeCandidate('/Users/dev/project/docs/D10/api-contract.md', repo, wt))
      .toBe('/Users/dev/project/.agents/worktrees/dsh-1/docs/D10/api-contract.md')
    expect(remapPathToWorktreeCandidate('/Users/dev/project/.agents/worktrees/dsh-1/README.md', repo, wt))
      .toBeUndefined()
    expect(remapPathToWorktreeCandidate('/Users/dev/project/.agents/worktrees/dsh-2/README.md', repo, wt))
      .toBeUndefined()
    expect(remapPathToWorktreeCandidate('/Users/dev/project/.git/HEAD', repo, wt))
      .toBeUndefined()
  })

  it('builds and decodes DSH session file resource addresses matching dsh-util-workspace-path', () => {
    const wtAddr = sessionFileAddressFor('sess_1', '/Users/dev/proj', '/Users/dev/proj/.agents/worktrees/dsh-1/docs/README.md')
    expect(wtAddr).toBe('dsh-resource://file/session/sess_1/.agents/worktrees/dsh-1/docs/README.md')
    expect(parseSessionFileAddress(wtAddr)).toEqual({
      sessionId: 'sess_1',
      path: '.agents/worktrees/dsh-1/docs/README.md',
    })

    const externalAddr = sessionFileAddressFor('sess_1', '/Users/dev/proj', '/Users/dev/other/后端开发规范.md')
    expect(externalAddr).toBe('dsh-resource://file/session/sess_1//Users/dev/other/%E5%90%8E%E7%AB%AF%E5%BC%80%E5%8F%91%E8%A7%84%E8%8C%83.md')
    expect(parseSessionFileAddress(externalAddr)).toEqual({
      sessionId: 'sess_1',
      path: '/Users/dev/other/后端开发规范.md',
    })

    expect(parseSessionFileAddress('dsh-resource://file/absolute/Users/dev/other/README.md')).toBeUndefined()
    expect(parseAgentsWorktreePath('/Users/dev/proj/.agents/worktrees/dsh-1/docs/README.md')).toEqual({
      repositoryRoot: '/Users/dev/proj',
      worktreeName: 'dsh-1',
      worktreeRoot: '/Users/dev/proj/.agents/worktrees/dsh-1',
      relativePath: 'docs/README.md',
    })
    expect(parseAgentsWorktreePath('/Users/dev/proj/docs/README.md')).toBeUndefined()
  })
})

describe('Antigravity dialect document-reference normalizer', () => {
  it('registers createAssistantTextNormalizer only on Antigravity dialect', () => {
    expect(typeof antigravityDescriptor.dialect?.createAssistantTextNormalizer).toBe('function')
    expect(codexDescriptor.dialect?.createAssistantTextNormalizer).toBeUndefined()
  })

  it('rewrites worktree file:// links and main-repo drifted links into DSH-clickable paths', () => {
    const { repoRoot, worktreeRoot, writeWorktreeFile, writeRepoFile } = createLinkedWorktreeFixture()
    const rootReadme = writeWorktreeFile('README.md')
    const designReadme = writeWorktreeFile('docs/design/README.md')
    const apiContract = writeWorktreeFile('docs/design/D10/api-contract.md')
    const pageDesign = writeWorktreeFile('docs/design/D10/page-design.md')
    const execution = writeWorktreeFile('docs/design/D10/execution.md')
    const pickSa = writeWorktreeFile('docs/v2/V2EX-pick-sa-detail.md')
    const auditOrder = writeWorktreeFile('docs/v2/V2EX-audit-inventory-transaction-order.md')
    const auditReadme = writeWorktreeFile('docs/v2/audit/README.md')
    // Also place a stale README.md in the main repo to confirm worktree wins.
    writeRepoFile('README.md', '# old main readme\n')

    const sample = [
      '一、设计文档与契约同步',
      `- 设计索引与变更日志升级至 v0.2 已实施：[README.md](file://${repoRoot}/README.md)、[design/README.md](file://${worktreeRoot}/docs/design/README.md)`,
      `- 同步补充 D10 查看页搜索契约：[api-contract.md](file://${repoRoot}/docs/design/D10/api-contract.md#L12-20)、[page-design.md](${repoRoot}/docs/design/D10/page-design.md)、[execution.md](docs/design/D10/execution.md)`,
      `- 后端 v2 契约文档同步：[V2EX-pick-sa-detail.md](V2EX-pick-sa-detail.md)、[V2EX-audit-inventory-transaction-order.md](file:///docs/v2/V2EX-audit-inventory-transaction-order.md)、[audit/README.md](audit/README.md)`,
    ].join('\n')

    const output = runNormalizer(sample, { cwd: worktreeRoot })

    expect(output).toBe([
      '一、设计文档与契约同步',
      `- 设计索引与变更日志升级至 v0.2 已实施：[README.md](${rootReadme})、[design/README.md](${designReadme})`,
      `- 同步补充 D10 查看页搜索契约：[api-contract.md](${apiContract}#L12-L20)、[page-design.md](${pageDesign})、[execution.md](${execution})`,
      `- 后端 v2 契约文档同步：[V2EX-pick-sa-detail.md](${pickSa})、[V2EX-audit-inventory-transaction-order.md](${auditOrder})、[audit/README.md](${auditReadme})`,
    ].join('\n'))

    // Confirm DSH's own MarkdownText file parser accepts every emitted link destination.
    for (const match of output.matchAll(/\]\(([^)]+)\)/gu)) {
      const dest = match[1]!
      const parsed = dshParseMarkdownFileLink(dest)
      expect(parsed, `DSH should parse ${dest}`).toBeDefined()
      expect(parsed?.path.startsWith(worktreeRoot)).toBe(true)
    }

    // Confirm streaming 1 character at a time produces the exact same output.
    const streamed = runNormalizer(sample, { cwd: worktreeRoot }, 1)
    expect(streamed).toBe(output)
  })

  it('linkifies observed inline-code file mentions without altering commands, links, or fenced code', () => {
    const { worktreeRoot, writeWorktreeFile } = createLinkedWorktreeFixture()
    const rootReadme = writeWorktreeFile('README.md')
    const designReadme = writeWorktreeFile('docs/design/README.md')
    const apiContract = writeWorktreeFile('docs/design/D10/api-contract.md')

    const input = [
      '更新了 `README.md`、`design/README.md` 与 `api-contract.md`，未触碰 `git status` 和 `unknown.md`。',
      '已有链接 [`api-contract.md`](file://' + apiContract + '#L5) 保持单层链接。',
      '```markdown',
      '[README.md](file://' + rootReadme + ')',
      '保持代码块内的 `api-contract.md` 原样不变',
      '```',
      '外部链接 [Docs](https://example.com/docs/README.md) 与锚点 [节](#section) 保持不变。',
    ].join('\n')

    const observed = [rootReadme, designReadme, apiContract]
    const output = runNormalizer(input, {
      cwd: worktreeRoot,
      observedPaths: () => observed,
    })

    expect(output).toBe([
      `更新了 [\`README.md\`](${rootReadme})、[\`design/README.md\`](${designReadme}) 与 [\`api-contract.md\`](${apiContract})，未触碰 \`git status\` 和 \`unknown.md\`。`,
      `已有链接 [\`api-contract.md\`](${apiContract}#L5) 保持单层链接。`,
      '```markdown',
      `[README.md](file://${rootReadme})`,
      '保持代码块内的 `api-contract.md` 原样不变',
      '```',
      '外部链接 [Docs](https://example.com/docs/README.md) 与锚点 [节](#section) 保持不变。',
    ].join('\n'))

    expect(runNormalizer(input, { cwd: worktreeRoot, observedPaths: () => observed }, 2)).toBe(output)
  })

  it('handles spaces, parentheses, titles, images, reference definitions, and <file://...> autolinks', () => {
    const { worktreeRoot, writeWorktreeFile } = createLinkedWorktreeFixture()
    const spacedDoc = writeWorktreeFile('docs/设计 文档 (v0.2).md')
    const diagram = writeWorktreeFile('docs/arch (1).png')

    const input = [
      `查看 [设计文档](<file://${spacedDoc}#L3-10> "v0.2")`,
      `![架构图](file://${encodeURI(diagram)})`,
      `直接链接：<file://${encodeURI(spacedDoc)}>`,
      '',
      `[ref]: file://${encodeURI(spacedDoc)}#L8`,
    ].join('\n')

    const output = runNormalizer(input, { cwd: worktreeRoot })
    expect(output).toBe([
      `查看 [设计文档](<${spacedDoc}#L3-L10> "v0.2")`,
      `![架构图](<${diagram}>)`,
      `直接链接：[设计 文档 (v0.2).md](<${spacedDoc}>)`,
      '',
      `[ref]: <${spacedDoc}#L8>`,
    ].join('\n'))

    expect(runNormalizer(input, { cwd: worktreeRoot }, 3)).toBe(output)
  })

  it('normalizes multi-range line fragments, CJK filenames, stale worktree links, and directory links', () => {
    const { repoRoot, worktreeRoot, writeWorktreeFile } = createLinkedWorktreeFixture()
    const receiving = writeWorktreeFile('backend/app/models/purchase_receiving.py', '# py\n')
    const guide = writeWorktreeFile('docs/development/后端开发规范.md', '# guide\n')
    const designReadme = writeWorktreeFile('design/lingxing-request-engine/README.md', '# engine\n')

    const input = [
      `核对 [purchase_receiving.py](file://${receiving}#L198,L254-L255,L379-L381,L426-L430) 与 \`purchase_receiving.py#L198,L254-L255\`。`,
      `遵循 [后端开发规范](file://${guide}#L33) 并查看 [引擎目录](file://${repoRoot}/design/lingxing-request-engine/)。`,
      `历史工作树引用：[README.md](file://${repoRoot}/.agents/worktrees/dsh-removed/design/lingxing-request-engine/README.md#L53-L58,L85-L120)。`,
    ].join('\n')

    const output = runNormalizer(input, {
      cwd: worktreeRoot,
      observedPaths: () => [receiving],
    })

    expect(output).toBe([
      `核对 [purchase_receiving.py](${receiving}#L198) 与 [\`purchase_receiving.py#L198,L254-L255\`](${receiving}#L198)。`,
      `遵循 [后端开发规范](${guide}#L33) 并查看 [引擎目录](${designReadme})。`,
      `历史工作树引用：[README.md](${designReadme}#L53-L58)。`,
    ].join('\n'))

    for (const match of output.matchAll(/\]\(([^)]+)\)/gu)) {
      const dest = match[1]!
      const parsed = dshParseMarkdownFileLink(dest)
      expect(parsed, `DSH should parse ${dest}`).toBeDefined()
    }
  })

  it('does not guess when a short relative link matches multiple files ambiguously', () => {
    const { worktreeRoot, writeWorktreeFile } = createLinkedWorktreeFixture()
    writeWorktreeFile('docs/a/notes.md')
    writeWorktreeFile('docs/b/notes.md')

    const input = '歧义链接：[notes.md](notes.md)'
    expect(runNormalizer(input, { cwd: worktreeRoot })).toBe(input)
  })
})

function createInMemoryAcpSpawner(
  agentName: string,
  onPrompt: (send: (msg: Record<string, unknown>) => void, sessionId: string) => void,
): AcpProcessSpawner {
  return {
    async resolveExecutable(command) {
      return `/mock/bin/${command}`
    },
    spawn() {
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      let exited = false
      let resolveDone!: (info: { exitCode: number | null; signal: NodeJS.Signals | null }) => void
      const done = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>(resolve => {
        resolveDone = resolve
      })
      const finish = (): void => {
        if (exited) return
        exited = true
        stdout.end()
        resolveDone({ exitCode: 0, signal: null })
      }
      const send = (msg: Record<string, unknown>): void => {
        stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`)
      }
      let buf = ''
      stdin.on('data', chunk => {
        buf += String(chunk)
        let nl = buf.indexOf('\n')
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          if (line !== '') {
            const req = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> }
            if (req.method === 'initialize') {
              send({ id: req.id, result: { protocolVersion: 1, agentInfo: { name: agentName, version: '1.0.0' }, agentCapabilities: {} } })
            } else if (req.method === 'session/new') {
              send({ id: req.id, result: { sessionId: 'acp_sess_1' } })
            } else if (req.method === 'session/prompt') {
              const sid = String(req.params?.['sessionId'] ?? 'acp_sess_1')
              onPrompt(send, sid)
              send({ id: req.id, result: { stopReason: 'end_turn' } })
            }
          }
          nl = buf.indexOf('\n')
        }
      })
      stdin.on('end', finish)
      return {
        stdin,
        stdout,
        done,
        readStderrTail: () => '',
        terminate: finish,
        async waitForExit() {
          await done
          return true
        },
        processId: () => 99999,
      }
    },
  }
}

describe('AcpSessionBinding Antigravity link normalization integration', () => {
  it('streams normalized worktree links and observed inline-code mentions for Antigravity, while keeping Codex untouched', async () => {
    const { repoRoot, worktreeRoot, writeWorktreeFile } = createLinkedWorktreeFixture()
    const apiContract = writeWorktreeFile('docs/design/D10/api-contract.md')
    const driftedUri = `file://${repoRoot}/docs/design/D10/api-contract.md#L10-20`
    const rawReply = `已同步 [api-contract.md](${driftedUri}) 与 \`api-contract.md\`。`

    const runBinding = async (backendId: 'antigravity' | 'codex') => {
      const spawner = createInMemoryAcpSpawner(backendId, (send, sessionId) => {
        send({
          method: 'session/update',
          params: {
            sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'call_doc',
              title: 'Edit api-contract.md',
              kind: 'edit',
              status: 'completed',
              locations: [{ path: apiContract }],
              content: [{ type: 'content', content: { type: 'text', text: 'updated' } }],
            },
          },
        })
        // Split response across arbitrary small chunks to test streaming holdback.
        for (let i = 0; i < rawReply.length; i += 7) {
          send({
            method: 'session/update',
            params: {
              sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: rawReply.slice(i, i + 7) },
              },
            },
          })
        }
      })

      const { agent } = createFakeAgent({ cwd: worktreeRoot })
      const descriptor = backendId === 'antigravity' ? antigravityDescriptor : codexDescriptor
      const resolvedBackend = makeBackend({
        id: descriptor.id,
        label: descriptor.label,
        presetId: `acp-${descriptor.id}`,
        dialect: descriptor.id,
      })
      const binding = new AcpSessionBinding({
        sessionId: agent.session.id,
        agent,
        backend: resolvedBackend,
        cwd: worktreeRoot,
        spawner,
        storage: memoryStore(),
        approval: undefined,
        logger: silentLogger,
        liveClientCount: () => 0,
        maxConcurrentSessions: 4,
        onClientStateChange: () => {},
      })

      try {
        const controller = new AbortController()
        await binding.ensurePrompt('sync docs', controller.signal, 1)
        const deltas: string[] = []
        let finalText = ''
        // Step 1 stops on mirrored tool-calls; step 2 streams the closing assistant text.
        for (let step = 0; step < 3; step += 1) {
          let finishKind: string | undefined
          for await (const chunk of binding.consume(controller.signal)) {
            if (chunk.type === 'text-delta') deltas.push(chunk.text)
            if (chunk.type === 'block-end' && chunk.block.type === 'text') finalText = chunk.block.text
            if (chunk.type === 'finish') finishKind = chunk.reason.kind
          }
          if (finishKind !== 'tool-calls') break
        }
        return { streamed: deltas.join(''), finalText }
      } finally {
        await binding.dispose()
      }
    }

    const agyResult = await runBinding('antigravity')
    const expected = `已同步 [api-contract.md](${apiContract}#L10-L20) 与 [\`api-contract.md\`](${apiContract})。`
    expect(agyResult.streamed).toBe(expected)
    expect(agyResult.finalText).toBe(expected)

    const codexResult = await runBinding('codex')
    expect(codexResult.streamed).toBe(rawReply)
    expect(codexResult.finalText).toBe(rawReply)
  })
})
