import { describe, expect, it, vi } from 'vitest'
import { createSystemProxyResolver, parseScutilProxy } from '../../src/acp/system-proxy'
import { createDshProcessSpawner } from '../../src/acp/dsh-spawner'

const SAMPLE_SCUTIL = `<dictionary> {
  ExceptionsList : <array> {
    0 : 127.0.0.1
    1 : 192.168.0.0/16
    2 : localhost
    3 : *.local
    4 : <local>
  }
  HTTPEnable : 1
  HTTPPort : 7897
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7897
  HTTPSProxy : 127.0.0.1
  ProxyAutoConfigEnable : 0
  SOCKSEnable : 1
  SOCKSPort : 7897
  SOCKSProxy : 127.0.0.1
}
`

describe('parseScutilProxy', () => {
  it('extracts HTTP/HTTPS proxies, strips <local>, merges loopback NO_PROXY, and sets NODE_USE_ENV_PROXY', () => {
    expect(parseScutilProxy(SAMPLE_SCUTIL)).toEqual({
      HTTP_PROXY: 'http://127.0.0.1:7897',
      http_proxy: 'http://127.0.0.1:7897',
      HTTPS_PROXY: 'http://127.0.0.1:7897',
      https_proxy: 'http://127.0.0.1:7897',
      NO_PROXY: 'localhost,127.0.0.1,::1,[::1],192.168.0.0/16,*.local',
      no_proxy: 'localhost,127.0.0.1,::1,[::1],192.168.0.0/16,*.local',
      NODE_USE_ENV_PROXY: '1',
    })
  })

  it('falls back to SOCKS5 ALL_PROXY without NODE_USE_ENV_PROXY when only SOCKS is enabled', () => {
    const socksOnly = `<dictionary> {
  HTTPEnable : 0
  HTTPSEnable : 0
  SOCKSEnable : 1
  SOCKSProxy : ::1
  SOCKSPort : 1080
}`
    expect(parseScutilProxy(socksOnly)).toEqual({
      ALL_PROXY: 'socks5://[::1]:1080',
      all_proxy: 'socks5://[::1]:1080',
      NO_PROXY: 'localhost,127.0.0.1,::1,[::1]',
      no_proxy: 'localhost,127.0.0.1,::1,[::1]',
    })
  })

  it('returns an empty object when no proxy is enabled', () => {
    expect(parseScutilProxy('<dictionary> {\n  HTTPEnable : 0\n  HTTPSEnable : 0\n}\n')).toEqual({})
  })
})

describe('createSystemProxyResolver', () => {
  it('skips scutil on non-darwin platforms or when base/extra env already sets a proxy', () => {
    const readScutil = vi.fn(() => SAMPLE_SCUTIL)
    const linuxResolver = createSystemProxyResolver({ platform: 'linux', baseEnv: () => ({}), readScutil })
    expect(linuxResolver()).toEqual({})
    expect(readScutil).not.toHaveBeenCalled()

    const darwinWithBase = createSystemProxyResolver({
      platform: 'darwin',
      baseEnv: () => ({ https_proxy: 'http://127.0.0.1:9999' }),
      readScutil,
    })
    expect(darwinWithBase()).toEqual({})
    expect(readScutil).not.toHaveBeenCalled()

    const darwinWithExtra = createSystemProxyResolver({ platform: 'darwin', baseEnv: () => ({}), readScutil })
    expect(darwinWithExtra({ ALL_PROXY: 'socks5://127.0.0.1:1080' })).toEqual({})
    expect(readScutil).not.toHaveBeenCalled()
  })

  it('caches scutil results for ttlMs and refreshes after expiry', () => {
    let clock = 1_000
    const readScutil = vi.fn(() => SAMPLE_SCUTIL)
    const resolve = createSystemProxyResolver({
      platform: 'darwin',
      ttlMs: 15_000,
      now: () => clock,
      baseEnv: () => ({}),
      readScutil,
    })

    expect(resolve().HTTPS_PROXY).toBe('http://127.0.0.1:7897')
    clock += 5_000
    expect(resolve().HTTPS_PROXY).toBe('http://127.0.0.1:7897')
    expect(readScutil).toHaveBeenCalledTimes(1)

    clock += 15_000
    expect(resolve().HTTPS_PROXY).toBe('http://127.0.0.1:7897')
    expect(readScutil).toHaveBeenCalledTimes(2)
  })
})

describe('createDshProcessSpawner system proxy integration', () => {
  function fakeSubprocess() {
    const spawnCalls: unknown[] = []
    const subprocess = {
      resolveExecutable: vi.fn(async (cmd: string) => cmd),
      spawn: vi.fn((spec: unknown) => {
        spawnCalls.push(spec)
        return {
          stdin: {},
          stdout: {},
          collected: {},
          done: Promise.resolve({ exitCode: 0, signal: null }),
          terminate: () => {},
          waitForExit: async () => true,
        }
      }),
    }
    return { subprocess, spawnCalls }
  }

  it('injects system proxy env when enabled and preserves explicit spec.env overrides', () => {
    const { subprocess } = fakeSubprocess()
    const spawner = createDshProcessSpawner(subprocess as never, {
      systemProxyFallback: true,
      resolveSystemProxy: () => ({ HTTPS_PROXY: 'http://127.0.0.1:7897', NO_PROXY: 'localhost' }),
    })
    spawner.spawn({
      argv: ['agy', 'acp'],
      cwd: '/tmp',
      env: { CUSTOM: '1', NO_PROXY: 'example.com' },
      graceMs: 1000,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 1024 } },
    })
    expect(subprocess.spawn).toHaveBeenCalledWith(expect.objectContaining({
      env: { HTTPS_PROXY: 'http://127.0.0.1:7897', NO_PROXY: 'example.com', CUSTOM: '1' },
    }))
  })

  it('skips system proxy injection when systemProxyFallback is disabled', () => {
    const { subprocess } = fakeSubprocess()
    const resolveSystemProxy = vi.fn(() => ({ HTTPS_PROXY: 'http://127.0.0.1:7897' }))
    const spawner = createDshProcessSpawner(subprocess as never, {
      systemProxyFallback: () => false,
      resolveSystemProxy,
    })
    spawner.spawn({
      argv: ['agy', 'acp'],
      cwd: '/tmp',
      graceMs: 1000,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 1024 } },
    })
    expect(resolveSystemProxy).not.toHaveBeenCalled()
    expect(subprocess.spawn).toHaveBeenCalledWith(expect.not.objectContaining({ env: expect.anything() }))
  })
})
