import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { renderHook, waitFor } from '@testing-library/react'
import {
  createQueryWrapper,
  mockEdenClient,
  mockOfflineSync,
  mockTenantStorage,
  stubNavigatorOnline,
} from '../../../test-utils/api-test-helpers'

import { entriesKeys } from '@/features/entries/api/entries-api'

const { edenGet, edenPost } = mockEdenClient()
const { commandQueueAdd } = mockOfflineSync()
mockTenantStorage()

describe('versioning api hooks', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    stubNavigatorOnline(true)
  })

  it('fetches versions list and respects disabled state for missing entry id', async () => {
    const { useVersions } = await import(`./api`)
    edenGet.mockResolvedValueOnce({
      versions: [],
      total: 0,
      page: 2,
      perPage: 10,
      latestDiff: [],
    })

    const { wrapper } = createQueryWrapper()

    const disabled = renderHook(() => useVersions(''), { wrapper })
    expect(disabled.result.current.fetchStatus).toBe('idle')

    const enabled = renderHook(() => useVersions('entry_1', 2), { wrapper })
    await waitFor(() => expect(enabled.result.current.isSuccess).toBe(true))

    expect(edenGet).toHaveBeenCalledWith('/admin/entries/entry_1/versions?page=2', expect.objectContaining({ signal: expect.any(AbortSignal) }))
  })

  it('fetches single version and version diff with enabled guards', async () => {
    const { useVersion, useVersionDiff } = await import(`./api`)
    edenGet
      .mockResolvedValueOnce({
        id: 'version_1',
        entryId: 'entry_1',
        version: 1,
        data: {},
        slug: 'hello',
        status: 'draft',
        createdAt: '2026-02-07T00:00:00.000Z',
        createdBy: null,
      })
      .mockResolvedValueOnce([
        { field: 'title', before: 'A', after: 'B', action: 'update' },
      ])

    const { wrapper } = createQueryWrapper()

    const disabledVersion = renderHook(() => useVersion('entry_1', ''), { wrapper })
    expect(disabledVersion.result.current.fetchStatus).toBe('idle')

    const versionHook = renderHook(() => useVersion('entry_1', 'version_1'), { wrapper })
    await waitFor(() => expect(versionHook.result.current.isSuccess).toBe(true))
    expect(edenGet).toHaveBeenNthCalledWith(1, '/admin/entries/entry_1/versions/version_1', expect.objectContaining({ signal: expect.any(AbortSignal) }))

    const disabledDiff = renderHook(() => useVersionDiff('entry_1', 'v1', ''), { wrapper })
    expect(disabledDiff.result.current.fetchStatus).toBe('idle')

    const diffHook = renderHook(() => useVersionDiff('entry_1', 'v1', 'v2'), { wrapper })
    await waitFor(() => expect(diffHook.result.current.isSuccess).toBe(true))
    expect(edenGet).toHaveBeenNthCalledWith(2, '/admin/entries/entry_1/versions/v1/diff/v2', expect.objectContaining({ signal: expect.any(AbortSignal) }))
    expect(diffHook.result.current.data).toEqual([
      { field: 'title', before: 'A', after: 'B', action: 'update' },
    ])
  })

  it('rolls back a version and invalidates related caches', async () => {
    const { versionsKeys, useRollback } = await import(`./api`)
    edenPost.mockResolvedValueOnce({
      entry: { id: 'entry_1' },
      newVersion: {
        id: 'version_2',
        entryId: 'entry_1',
        version: 2,
        data: {},
        createdAt: '2026-02-07T00:00:00.000Z',
        createdBy: null,
      },
      message: 'Successfully rolled back to version 2',
    })

    const { wrapper, invalidateSpy } = createQueryWrapper()

    const hook = renderHook(() => useRollback(), { wrapper })
    await hook.result.current.mutateAsync({ entryId: 'entry_1', versionId: 'version_1' })

    expect(edenPost).toHaveBeenCalledWith('/admin/entries/entry_1/versions/version_1/rollback')
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: versionsKeys.lists() })
    // Tenant-scoped entries key (entriesKeys.all is a getter).
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: entriesKeys.detail('entry_1') })
  })

  it('queues rollback mutation offline for sync replay', async () => {
    const { useRollback } = await import(`./api`)
    const { wrapper } = createQueryWrapper()
    const { result } = renderHook(() => useRollback(), { wrapper })

    const restoreOnline = stubNavigatorOnline(false)

    await result.current.mutateAsync({ entryId: 'entry_1', versionId: 'version_1' })

    expect(edenPost).not.toHaveBeenCalled()
    expect(commandQueueAdd).toHaveBeenCalledWith(
      expect.objectContaining({
        envelope: expect.objectContaining({
          type: 'httpMutation',
          payload: {
            method: 'POST',
            path: '/admin/entries/entry_1/versions/version_1/rollback',
            idempotencyKey: expect.any(String),
            body: undefined,
          },
        }),
        status: 'pending',
      })
    )

    restoreOnline()
  })
})
