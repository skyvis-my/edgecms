import { beforeEach, describe, expect, it, mock, vi } from 'bun:test'

const invalidateMock = mock(
  async (
    _db: unknown,
    _kv: unknown,
    _tags: string[]
  ): Promise<{ invalidatedKeys: string[] }> => ({
    invalidatedKeys: ['acme:snapshot:posts:en:entry:hello'],
  })
)
const purgeMock = mock(
  async (
    _env: unknown,
    _tags: string[]
  ): Promise<{
    success: boolean
    outcome: 'purged'
    skipped: boolean
    tagsPurged: string[]
  }> => ({ success: true, outcome: 'purged', skipped: false, tagsPurged: [] })
)

mock.module('../../cache/invalidation.service', () => ({
  invalidateByTags: invalidateMock,
}))

mock.module('../../cache/cdn-purge.service', () => ({
  cdnPurgeService: { purgeCloudflareCacheTags: purgeMock },
}))

mock.module('../../versioning/versioning.repository', () => ({
  versioningRepository: {
    findEntryById: mock(() =>
      Promise.resolve({
        id: 'entry1',
        collectionId: 'col1',
        tenantId: 't1',
        slug: 'entry1',
        status: 'published',
        version: 2,
        data: { title: 'Newer' },
        createdAt: '2026-07-01T00:00:00.000Z',
        updatedAt: '2026-07-01T00:00:00.000Z',
      })
    ),
    findVersions: mock(() =>
      Promise.resolve([
        { id: 'v2', entryId: 'entry1', version: 2, data: { title: 'Newer' } },
        { id: 'v1', entryId: 'entry1', version: 1, data: { title: 'Original' } },
      ])
    ),
    createVersion: mock(((_db: unknown, data: unknown) => Promise.resolve(data)) as never),
    updateEntry: mock(() =>
      Promise.resolve({
        id: 'entry1',
        collectionId: 'col1',
        tenantId: 't1',
        slug: 'entry1',
        status: 'published',
        version: 3,
        data: { title: 'Original' },
        createdAt: '2026-07-01T00:00:00.000Z',
        updatedAt: '2026-07-01T00:00:00.000Z',
      })
    ),
  },
}))

mock.module('../../commands/commands.repository', () => ({
  commandsRepository: { insertChangeLogEntries: mock(() => Promise.resolve()) },
}))

const { versioningService } = await import(
  `../../versioning/versioning.service?bypass=${Date.now()}`
)

import type { Database } from '@/database/db'

const db = {} as Database
const kv = {} as KVNamespace

beforeEach(() => {
  invalidateMock.mockClear()
  purgeMock.mockClear()
  invalidateMock.mockResolvedValue({ invalidatedKeys: ['acme:snapshot:posts:en:entry:hello'] })
})

describe('rollback cache invalidation contract', () => {
  it('invalidates the entry snapshot family with the publish-path tags', async () => {
    const result = await versioningService.rollback(db, 'entry1', 'v1', 'user-1', 't1', { kv })

    expect(result.success).toBe(true)
    expect(invalidateMock).toHaveBeenCalledTimes(1)
    expect(invalidateMock.mock.calls[0]?.[2]).toEqual(['collection:col1', 'entry:entry1'])
  })

  it('keeps the rollback and logs when invalidation throws', async () => {
    invalidateMock.mockImplementation(() => Promise.reject(new Error('kv unavailable')))
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const result = await versioningService.rollback(db, 'entry1', 'v1', 'user-1', 't1', { kv })

    expect(result.success).toBe(true)
    const messages = [...errorSpy.mock.calls, ...warnSpy.mock.calls]
      .map((call) => {
        try {
          return (JSON.parse(String(call[0])) as { message?: string }).message
        } catch {
          return undefined
        }
      })
      .filter(Boolean)
    expect(messages).toContain('rollback_cache_invalidation_failed')

    errorSpy.mockRestore()
    warnSpy.mockRestore()
  })

  it('reports a missing KV binding loudly instead of skipping silently', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const result = await versioningService.rollback(db, 'entry1', 'v1', 'user-1', 't1')

    expect(result.success).toBe(true)
    expect(invalidateMock).not.toHaveBeenCalled()
    const message = warnSpy.mock.calls
      .map((call) => {
        try {
          return (JSON.parse(String(call[0])) as { message?: string }).message
        } catch {
          return undefined
        }
      })
      .find((entry) => entry === 'rollback_cache_invalidation_skipped')
    expect(message).toBe('rollback_cache_invalidation_skipped')
    warnSpy.mockRestore()
  })
})
