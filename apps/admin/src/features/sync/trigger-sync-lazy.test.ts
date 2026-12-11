import { describe, expect, it, vi } from 'bun:test'

const mockTriggerSync = vi.fn().mockResolvedValue(undefined)

vi.mock('./sync-scheduler', () => ({
  triggerSync: mockTriggerSync,
}))

const { triggerSyncLazy } = await import(`./trigger-sync-lazy?bypass=${Date.now()}`)

describe('triggerSyncLazy', () => {
  it('delegates to the scheduler triggerSync', async () => {
    await triggerSyncLazy()
    expect(mockTriggerSync).toHaveBeenCalledTimes(1)
  })

  it('propagates scheduler failures to the caller', async () => {
    mockTriggerSync.mockRejectedValueOnce(new Error('drain failed'))
    await expect(triggerSyncLazy()).rejects.toThrow('drain failed')
  })
})
