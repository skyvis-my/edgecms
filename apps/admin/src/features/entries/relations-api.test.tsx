import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { renderHook, waitFor } from '@testing-library/react'
import {
  createQueryWrapper,
  mockCommandSystem,
  mockEdenClient,
} from '../../../test-utils/api-test-helpers'

const { edenGet } = mockEdenClient()
const { mutateAsync } = mockCommandSystem()

describe('relations api hooks', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('fetches relations by entry and by entry field', async () => {
    const { useEntryRelations } = await import('./api/relations-api')
    edenGet.mockResolvedValueOnce([]).mockResolvedValueOnce([])

    const { wrapper } = createQueryWrapper()

    const byEntry = renderHook(() => useEntryRelations('entry_1'), { wrapper })
    await waitFor(() => expect(byEntry.result.current.isSuccess).toBe(true))
    expect(edenGet).toHaveBeenNthCalledWith(1, '/admin/relations/entry_1?', expect.objectContaining({ signal: expect.any(AbortSignal) }))

    const byEntryAndField = renderHook(() => useEntryRelations('entry_1', 'relatedPosts'), {
      wrapper,
    })
    await waitFor(() => expect(byEntryAndField.result.current.isSuccess).toBe(true))
    expect(edenGet).toHaveBeenNthCalledWith(2, '/admin/relations/entry_1?fieldName=relatedPosts', expect.objectContaining({ signal: expect.any(AbortSignal) }))
  })

  it('does not fetch relations when entryId is empty', async () => {
    const { useEntryRelations } = await import('./api/relations-api')

    const { wrapper } = createQueryWrapper()
    const hook = renderHook(() => useEntryRelations(''), { wrapper })

    expect(hook.result.current.fetchStatus).toBe('idle')
    expect(edenGet).not.toHaveBeenCalled()
  })

  it('links and unlinks relations via command system with proper invalidation', async () => {
    const { entriesKeys } = await import('./api/entries-api')
    const { relationsKeys, useLinkRelation, useUnlinkRelation } = await import(
      './api/relations-api'
    )

    mutateAsync
      .mockResolvedValueOnce({
        data: {
          id: 'rel_1',
          sourceEntryId: 'entry_1',
          targetEntryId: 'entry_2',
          sourceCollectionId: 'posts',
          targetCollectionId: 'authors',
          relationType: 'one-to-many',
          fieldName: 'authors',
          sortOrder: 0,
          createdAt: '2026-02-07T00:00:00.000Z',
          updatedAt: '2026-02-07T00:00:00.000Z',
        },
      })
      .mockResolvedValueOnce({})

    const { wrapper, invalidateSpy } = createQueryWrapper()

    const linkHook = renderHook(() => useLinkRelation(), { wrapper })
    await linkHook.result.current.mutateAsync({
      sourceEntryId: 'entry_1',
      targetEntryId: 'entry_2',
      sourceCollectionId: 'posts',
      targetCollectionId: 'authors',
      relationType: 'one-to-many',
      fieldName: 'authors',
      sortOrder: 1,
    })

    expect(mutateAsync).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        type: 'linkRelation',
        payload: expect.objectContaining({
          sourceEntryId: 'entry_1',
          targetEntryId: 'entry_2',
          sourceCollectionId: 'posts',
          targetCollectionId: 'authors',
          relationType: 'one-to-many',
          fieldName: 'authors',
          sortOrder: 1,
        }),
      })
    )

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: relationsKeys.byEntry('entry_1') })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: entriesKeys.detail('entry_1') })

    const unlinkHook = renderHook(() => useUnlinkRelation(), { wrapper })
    await unlinkHook.result.current.mutateAsync({
      sourceEntryId: 'entry_1',
      targetEntryId: 'entry_2',
      fieldName: 'authors',
    })

    expect(mutateAsync).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        type: 'unlinkRelation',
        payload: {
          sourceEntryId: 'entry_1',
          targetEntryId: 'entry_2',
          fieldName: 'authors',
        },
      })
    )

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: relationsKeys.byEntry('entry_1') })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: entriesKeys.detail('entry_1') })
  })
})
