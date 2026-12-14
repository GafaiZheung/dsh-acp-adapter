import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildMarketIndex,
  compareSemverDesc,
  parseSemver,
  runReleaseCheck,
  validateMarketIndex,
  verifyBundle,
} from '../../scripts/setup.mjs'

const REPO = resolve(import.meta.dirname, '..', '..')

describe('release preflight and DSH plugin market index generator', () => {
  const tempDirs: string[] = []

  function makeRepoFixture(): string {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-acp-release-test-'))
    tempDirs.push(dir)
    for (const rel of [
      'package.json',
      'cordis.patch.yml',
      'index.js',
      'client.js',
      'index.json',
      'icon.svg',
      'README.md',
      'README.zh.md',
      'LICENSE',
    ]) {
      cpSync(join(REPO, rel), join(dir, rel))
    }
    mkdirSync(join(dir, 'locale'), { recursive: true })
    cpSync(join(REPO, 'locale/en.json'), join(dir, 'locale/en.json'))
    cpSync(join(REPO, 'locale/zh.json'), join(dir, 'locale/zh.json'))
    mkdirSync(join(dir, 'docs'), { recursive: true })
    cpSync(join(REPO, 'docs/DETAIL.md'), join(dir, 'docs/DETAIL.md'))
    cpSync(join(REPO, 'docs/DETAIL.zh.md'), join(dir, 'docs/DETAIL.zh.md'))
    return dir
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('sorts SemVer 2.0.0 versions in descending precedence order including prereleases', () => {
    expect(parseSemver('0.2.0')).toMatchObject({ major: 0, minor: 2, patch: 0, prerelease: [] })
    expect(parseSemver('not-a-version')).toBeNull()
    const input = ['0.1.0', '0.2.0-rc.1', '0.2.0', '0.2.0-rc.2', '0.2.0-alpha.1', '1.0.0']
    const sorted = [...input].sort(compareSemverDesc)
    expect(sorted).toEqual(['1.0.0', '0.2.0', '0.2.0-rc.2', '0.2.0-rc.1', '0.2.0-alpha.1', '0.1.0'])
  })

  it('builds a valid Format 1 market index for the workspace package and merges prior published versions', () => {
    const dir = makeRepoFixture()
    const workspacePkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as {
      name: string
      version: string
      engines: { dsh: string }
    }
    const prevPath = join(dir, 'prev-index.json')
    writeFileSync(prevPath, JSON.stringify({
      format: 1,
      title: 'Old',
      metadata: { categories: {}, labels: {}, sortKeys: {} },
      plugins: [
        {
          name: workspacePkg.name,
          metadata: { keywords: [], labels: [], sortKeys: {} },
          versions: [
            {
              version: '0.1.0',
              publishTimestamp: 1790000000,
              source: { type: 'npm' },
              engines: { dsh: '>=0.2.2-rc.5' },
            },
          ],
        },
      ],
    }), 'utf8')

    const index = buildMarketIndex({
      repoDir: dir,
      mergeFiles: [prevPath],
      publishTimestamp: 1797175200,
    })

    expect(index.format).toBe(1)
    expect(index.plugins).toHaveLength(1)
    const plugin = index.plugins[0]!
    expect(plugin.name).toBe(workspacePkg.name)
    expect(plugin.icon.startsWith('data:image/svg+xml;base64,')).toBe(true)
    expect(plugin.repository).toEqual({ url: 'https://github.com/GafaiZheung/dsh-acp-adapter' })
    expect(plugin.versions.map((v: { version: string }) => v.version)).toEqual([workspacePkg.version, '0.1.0'])
    expect(plugin.versions[0]).toEqual({
      version: workspacePkg.version,
      publishTimestamp: 1797175200,
      source: { type: 'npm' },
      engines: { dsh: workspacePkg.engines.dsh },
    })
  })

  it('rejects malformed Format 1 market index documents', () => {
    const valid = JSON.parse(readFileSync(join(REPO, 'index.json'), 'utf8'))
    expect(() => validateMarketIndex({ ...valid, format: 2 })).toThrow(/\$\.format must be 1/)
    expect(() => validateMarketIndex({
      ...valid,
      plugins: [{ ...valid.plugins[0], name: 'Invalid_UpperCase' }],
    })).toThrow(/valid npm package name/)
    expect(() => validateMarketIndex({
      ...valid,
      plugins: [{
        ...valid.plugins[0],
        versions: [
          { version: '0.1.0', publishTimestamp: 100, source: { type: 'npm' }, engines: {} },
          { version: '0.2.0', publishTimestamp: 200, source: { type: 'npm' }, engines: {} },
        ],
      }],
    })).toThrow(/strictly descending SemVer order/)
  })

  it('passes release-check on the workspace and enforces tag, package name, and prerelease guards', () => {
    const workspacePkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as {
      name: string
      version: string
    }
    const ok = runReleaseCheck(['--tag', `v${workspacePkg.version}`], { repoDir: REPO })
    expect(ok.name).toBe('dsh-acp-adapter')
    expect(ok.version).toBe(workspacePkg.version)

    const dir = makeRepoFixture()
    expect(() => runReleaseCheck(['--tag', 'v9.9.9'], { repoDir: dir })).toThrow(/does not match package\.json version/)

    const pkgPath = join(dir, 'package.json')
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
    writeFileSync(pkgPath, JSON.stringify({ ...pkg, name: '@local/dsh-acp-adapter' }, null, 2), 'utf8')
    expect(() => runReleaseCheck([], { repoDir: dir })).toThrow(/not a publishable public npm package name/)

    writeFileSync(pkgPath, JSON.stringify({ ...pkg, version: '0.3.0-rc.1' }, null, 2), 'utf8')
    expect(() => runReleaseCheck([], { repoDir: dir })).toThrow(/prerelease/)

    // Also verify cordis.patch.yml <-> package.json name invariant in verifyBundle
    writeFileSync(pkgPath, JSON.stringify({ ...pkg, name: 'another-pkg-name' }, null, 2), 'utf8')
    expect(() => verifyBundle({ repoDir: dir })).toThrow(/cordis\.patch\.yml bundle name/)
  })
})
