import { afterEach, describe, expect, it } from 'bun:test'
import { pluginRegistry } from '../../plugins/plugin-registry'

describe('pluginRegistry', () => {
  afterEach(() => pluginRegistry.clear())

  it('executes hooks in deterministic registration order', async () => {
    const calls: string[] = []

    pluginRegistry.register('beforeCommand', async () => {
      calls.push('first')
    })
    pluginRegistry.register('beforeCommand', async () => {
      calls.push('second')
    })

    await pluginRegistry.execute('beforeCommand', {
      requestId: 'r1',
      pathname: '/api/admin/commands',
      method: 'POST',
    })

    expect(calls).toEqual(['first', 'second'])
  })
})
