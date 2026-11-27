import { Context } from '@deepseek-ai/cordis'
import type { TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { describe, expect, it, vi } from 'vitest'
import type { AcpSessionOption } from '../../src/acp/interaction'
import type { AcpBridgeService } from '../../src/bridge'
import { registerAcpRemotes } from '../../src/remotes'
import type { ComposerSettings } from '../../src/composer-contract'
import { createFakeAgent } from './fixtures'

describe('ACP composer catalog', () => {
  it('keeps a sibling session’s reasoning options and selections out of the shared cache', async () => {
    const ctx = new Context()
    const first = createFakeAgent({ provider: 'acp', model: 'fake', sessionId: 'first' }).agent
    const second = createFakeAgent({ provider: 'acp', model: 'fake', sessionId: 'second' }).agent
    const options = (model: string, mode: string, effort: string): AcpSessionOption[] => [
      { id: 'model', name: 'Model', category: 'model', currentValue: model, options: [{ value: model, name: model }] },
      { id: 'mode', name: 'Mode', category: 'mode', currentValue: mode, options: [{ value: mode, name: mode }] },
      { id: 'effort', name: 'Effort', category: 'thought_level', currentValue: effort, options: [{ value: effort, name: effort }] },
    ]
    let live: AcpSessionOption[] | undefined
    const discovery = options('small', 'ask', 'low')
    const client = {
      get options() { return live ?? discovery },
      async selectOption() { live = options('large', 'review', 'high') },
    }
    const bridge = {
      async bindingForCommand(agent: typeof first) {
        return {
          cwd: '/work', paused: false, promptOpen: false,
          confirmedOptions: agent === first ? live : undefined,
          loadOptions: async () => ({ options: discovery, confirmed: false }),
          ensureClient: async () => client,
        }
      },
    } as unknown as AcpBridgeService
    const register = vi.fn((_contribution: { invocations: TypertRemoteContribution['descriptors'] }) => () => {})
    ctx.provide('typert', { register } as unknown as Context['typert'])
    registerAcpRemotes(ctx, bridge)
    const service = await vi.waitFor(() => {
      const remote = ctx.get('acpComposer', false)
      expect(remote).toBeDefined()
      return remote as {
        list(agent: typeof first, backend: string, fresh: boolean, signal: AbortSignal): Promise<ComposerSettings>
        select(agent: typeof first, backend: string, change: { category: 'model'; value: string }, signal: AbortSignal): Promise<ComposerSettings>
      }
    })
    expect(register).toHaveBeenCalledTimes(1)
    expect(register.mock.calls[0]?.[0].invocations.map(item => `${item.namespace}/${item.method}`).sort()).toEqual([
      'acpComposer/contextUsage', 'acpComposer/list', 'acpComposer/select', 'acpStatus/check', 'acpStatus/list', 'acpStatus/refresh',
    ])
    expect(ctx.get('acpStatus', false)).toBeDefined()
    const signal = new AbortController().signal

    expect((await service.list(first, 'fake', false, signal)).source).toBe('discovery')
    await service.select(first, 'fake', { category: 'model', value: 'large' }, signal)
    expect((await service.list(first, 'fake', false, signal)).thought_level?.currentValue).toBe('high')
    const cached = await service.list(second, 'fake', false, signal)
    expect(cached).toMatchObject({ source: 'cache', model: { currentValue: 'small' }, mode: { currentValue: 'ask' } })
    expect(cached).not.toHaveProperty('thought_level')
    expect((await service.list(second, 'fake', true, signal)).thought_level?.currentValue).toBe('low')
  })
})
