import { afterEach, beforeEach, describe, expect, it, mock, vi } from 'bun:test'
import { expectChangelogEntryWritten } from '../../../test-utils/changelog-assertions'
import { expectNotFound, expectServiceFailure } from '../../../test-utils/service-result-assertions'

mock.module('../../versioning/versioning.repository', () => ({
  versioningRepository: {
    findEntryById: mock(),
    findVersions: mock(),
    createVersion: mock(),
    updateEntry: mock(),
  },
}))

// R40 PE-23: rollback resolves the live collection to project+validate
// the snapshot; default undefined preserves the pre-existing skip path.
mock.module('../../collections/collections.repository', () => ({
  collectionsRepository: {
    findById: mock(async () => undefined),
  },
}))

mock.module('../../commands/commands.repository', () => ({
  commandsRepository: {
    insertChangeLogEntries: mock(),
  },
}))

const { versioningService } = (await import(
  `../../versioning/versioning.service`
)) as typeof import('../../versioning/versioning.service')

import type { Database } from '@/database/db'
import type { EntryRow, EntryVersionRow } from '@/entries/entries.repository'
import { versioningRepository } from '../../versioning/versioning.repository'
import { collectionsRepository } from '../../collections/collections.repository'
import { commandsRepository } from '../../commands/commands.repository'

const mockRepo = versioningRepository as unknown as {
  findEntryById: ReturnType<typeof mock>
  findVersions: ReturnType<typeof mock>
  createVersion: ReturnType<typeof mock>
  updateEntry: ReturnType<typeof mock>
}

const mockCollectionsRepo = collectionsRepository as unknown as {
  findById: ReturnType<typeof mock>
}

const mockCommandsRepo = commandsRepository as unknown as {
  insertChangeLogEntries: ReturnType<typeof mock>
}

const db = {} as Database

describe('versioningService', () => {
  beforeEach(() => {
    Object.values(mockRepo).forEach((m) => {
      m.mockClear()
    })
    Object.values(mockCommandsRepo).forEach((m) => {
      m.mockClear()
    })

    mockCommandsRepo.insertChangeLogEntries.mockResolvedValue(undefined)
    mockCollectionsRepo.findById.mockClear()
    mockCollectionsRepo.findById.mockResolvedValue(undefined)

    vi.spyOn(crypto, 'randomUUID').mockReturnValue(
      'mock-uuid' as `${string}-${string}-${string}-${string}-${string}`
    )
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('listVersions', () => {
    it('returns paginated versions for an entry', async () => {
      mockEntryVersions(makeEntry({ id: 'entry1', version: 3 }), [
        makeVersion({ id: 'v3', entryId: 'entry1', version: 3 }),
        makeVersion({ id: 'v2', entryId: 'entry1', version: 2 }),
        makeVersion({ id: 'v1', entryId: 'entry1', version: 1 }),
      ])

      const data = unwrapSuccess(
        await versioningService.listVersions(db, 'entry1', { page: 1, limit: 2 })
      )

      expect(data.versions).toHaveLength(2)
      expect(data.versions[0]?.id).toBe('v3')
      expect(data.versions[1]?.id).toBe('v2')
      expect(data.total).toBe(3)
      expect(data.page).toBe(1)
      expect(data.perPage).toBe(2)
    })

    it('returns second page of versions', async () => {
      mockEntryVersions(makeEntry({ id: 'entry1' }), [
        makeVersion({ id: 'v3', version: 3 }),
        makeVersion({ id: 'v2', version: 2 }),
        makeVersion({ id: 'v1', version: 1 }),
      ])

      const data = unwrapSuccess(
        await versioningService.listVersions(db, 'entry1', { page: 2, limit: 2 })
      )

      expect(data.versions).toHaveLength(1)
      expect(data.versions[0]?.id).toBe('v1')
      expect(data.page).toBe(2)
    })

    it('returns NOT_FOUND when entry does not exist', async () => {
      mockRepo.findEntryById.mockResolvedValue(undefined)

      const result = await versioningService.listVersions(db, 'nonexistent')

      expectNotFound(result)
    })

    it('scopes entry lookup to the requesting tenant', async () => {
      mockRepo.findEntryById.mockResolvedValue(undefined)
      mockRepo.findVersions.mockResolvedValue([])

      const result = await versioningService.listVersions(db, 'entry1', {}, 'tenant-2')

      expectNotFound(result)
      expect(mockRepo.findEntryById).toHaveBeenCalledWith(db, 'entry1', 'tenant-2')
    })

    it('uses default pagination when not specified', async () => {
      mockEntryVersions(makeEntry({ id: 'entry1' }), [])

      const data = unwrapSuccess(await versioningService.listVersions(db, 'entry1'))

      expect(data.page).toBe(1)
      expect(data.perPage).toBe(20)
    })

    it('returns latestDiff computed from the two newest versions', async () => {
      mockEntryVersions(makeEntry({ id: 'entry1' }), [
        makeVersion({ id: 'v2', version: 2, data: { title: 'New', status: 'published' } }),
        makeVersion({ id: 'v1', version: 1, data: { title: 'Old', status: 'draft' } }),
      ])

      const data = unwrapSuccess(await versioningService.listVersions(db, 'entry1'))

      expect(Array.isArray(data.latestDiff)).toBe(true)
      expect(data.latestDiff[0]?.field).toBe('title')
    })
  })

  describe('getVersion', () => {
    it('returns a single version by ID', async () => {
      mockEntryVersions(makeEntry({ id: 'entry1' }), [
        makeVersion({ id: 'v2', entryId: 'entry1', version: 2 }),
        makeVersion({ id: 'v1', entryId: 'entry1', version: 1 }),
      ])

      const data = unwrapSuccess(await versioningService.getVersion(db, 'entry1', 'v2'))

      expect(data.id).toBe('v2')
      expect(data.version).toBe(2)
    })

    it('returns NOT_FOUND when entry does not exist', async () => {
      mockRepo.findEntryById.mockResolvedValue(undefined)

      const result = await versioningService.getVersion(db, 'nonexistent', 'v1')

      expectNotFound(result)
    })

    it('returns NOT_FOUND when version does not exist', async () => {
      mockEntryVersions(makeEntry({ id: 'entry1' }), [
        makeVersion({ id: 'v1', entryId: 'entry1' }),
      ])

      const result = await versioningService.getVersion(db, 'entry1', 'nonexistent')

      expectServiceFailure(result, 'NOT_FOUND', 'Version')
    })
  })

  describe('diffVersions', () => {
    it('computes field-level diff showing added fields', async () => {
      const data = unwrapSuccess(
        await diffVersionData({ title: 'Hello' }, { title: 'Hello', author: 'Alice' })
      )

      expect(data).toHaveLength(1)
      expect(data[0]).toEqual({
        field: 'author',
        before: undefined,
        after: 'Alice',
        action: 'add',
      })
    })

    it('computes field-level diff showing updated fields', async () => {
      const data = unwrapSuccess(
        await diffVersionData(
          { title: 'Hello', count: 5 },
          { title: 'World', count: 10 }
        )
      )

      expect(data).toHaveLength(2)
      const titleDiff = data.find((d) => d.field === 'title')
      expect(titleDiff).toBeDefined()
      expect(titleDiff).toEqual({
        field: 'title',
        before: 'Hello',
        after: 'World',
        action: 'update',
      })
      const countDiff = data.find((d) => d.field === 'count')
      expect(countDiff).toBeDefined()
      expect(countDiff).toEqual({
        field: 'count',
        before: 5,
        after: 10,
        action: 'update',
      })
    })

    it('computes field-level diff showing removed fields', async () => {
      const data = unwrapSuccess(
        await diffVersionData({ title: 'Hello', author: 'Alice' }, { title: 'Hello' })
      )

      expect(data).toHaveLength(1)
      expect(data[0]).toEqual({
        field: 'author',
        before: 'Alice',
        after: undefined,
        action: 'remove',
      })
    })

    it('returns empty diff when versions are identical', async () => {
      const data = unwrapSuccess(await diffVersionData({ title: 'Hello' }, { title: 'Hello' }))

      expect(data).toHaveLength(0)
    })

    it('handles complex nested object changes', async () => {
      const data = unwrapSuccess(
        await diffVersionData(
          { meta: { author: 'Alice', tags: ['a'] } },
          { meta: { author: 'Bob', tags: ['a', 'b'] } }
        )
      )

      expect(data).toHaveLength(1)
      expect(data[0]?.field).toBe('meta')
      expect(data[0]?.action).toBe('update')
    })
  })

  describe('rollback', () => {
    it('creates new version and updates entry with historical data', async () => {
      mockRollbackOfRestoredEntry()

      const data = unwrapSuccess(await versioningService.rollback(db, 'entry1', 'v1', 'user123'))

      expect(data.entry).toBeDefined()
      expect(data.entry.version).toBe(4)
      expect(data.entry.data).toEqual({ title: 'Original' })
      expect(data.newVersion.version).toBe(4)
      expect(mockRepo.createVersion).toHaveBeenCalledWith(
        db,
        expect.objectContaining({
          entryId: 'entry1',
          version: 4,
          data: { title: 'Original' },
          createdBy: 'user123',
        })
      )
      expect(mockRepo.updateEntry).toHaveBeenCalledWith(
        db,
        'entry1',
        expect.objectContaining({
          data: { title: 'Original' },
          version: 4,
        }),
        undefined
      )
    })

    it('does not delete intermediate versions during rollback', async () => {
      mockEntryVersions(makeEntry({ id: 'entry1', version: 5 }), [
        makeVersion({ id: 'v2', version: 2 }),
      ])
      mockRepo.createVersion.mockResolvedValue(makeVersion({}))
      mockRepo.updateEntry.mockResolvedValue(makeEntry({ version: 6 }))

      await versioningService.rollback(db, 'entry1', 'v2')

      expect(mockRepo.createVersion).toHaveBeenCalledTimes(1)
      expect(mockRepo.updateEntry).toHaveBeenCalledTimes(1)
    })

    it('returns NOT_FOUND when entry does not exist', async () => {
      mockRepo.findEntryById.mockResolvedValue(undefined)

      const result = await versioningService.rollback(db, 'nonexistent', 'v1')

      expectNotFound(result)
    })

    it('returns NOT_FOUND when version does not exist', async () => {
      mockEntryVersions(makeEntry({ id: 'entry1' }), [])

      const result = await versioningService.rollback(db, 'entry1', 'nonexistent')

      expectNotFound(result)
    })

    it('handles rollback failure gracefully', async () => {
      mockRollbackWithFailedUpdate()

      const result = await versioningService.rollback(db, 'entry1', 'v1')

      expectServiceFailure(result, 'ROLLBACK_FAILED')
    })

    it('writes a changelog entry when an entry is rolled back', async () => {
      mockRollbackOfRestoredEntry()

      const result = await versioningService.rollback(db, 'entry1', 'v1', 'user123')

      expect(result.success).toBe(true)
      expectChangelogEntryWritten(mockCommandsRepo.insertChangeLogEntries, {
        db,
        entityType: 'entry',
        entityId: 'entry1',
        action: 'update',
      })
    })

    it('includes _rollbackFromVersion in changelog payload', async () => {
      mockRollbackOfRestoredEntry()

      const result = await versioningService.rollback(db, 'entry1', 'v1', 'user123')

      expect(result.success).toBe(true)
      expect(mockCommandsRepo.insertChangeLogEntries).toHaveBeenCalledWith(
        expect.objectContaining({
          entries: [
            expect.objectContaining({
              changes: expect.objectContaining({
                _rollbackFromVersion: 'v1',
              }),
            }),
          ],
        })
      )
    })

    it('writes a changelog entry with tenantScope when provided', async () => {
      mockRollbackOfRestoredEntry()

      const result = await versioningService.rollback(db, 'entry1', 'v1', 'user123', 'tenant-abc')

      expect(result.success).toBe(true)
      expect(mockCommandsRepo.insertChangeLogEntries).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantScope: 'tenant-abc',
        })
      )
    })

    // R40 PE-23 (MAIN parity): a snapshot taken before a field rename
    // (old key only) must validate against the PROJECTED shape — the
    // raw snapshot falsely fails the required-field check.
    it('validates the projected snapshot when a field was renamed since the snapshot', async () => {
      mockEntryVersions(
        makeEntry({ id: 'entry1', version: 3, status: 'published', collectionId: 'col-1' }),
        [makeVersion({ id: 'v1', entryId: 'entry1', version: 1, data: { old_title: 'Original' } })]
      )
      mockCollectionsRepo.findById.mockResolvedValue({
        id: 'col-1',
        fields: [{ name: 'title', type: 'text', required: true, renamedFrom: 'old_title' }],
      })
      mockRepo.createVersion.mockResolvedValue(
        makeVersion({ id: 'mock-uuid', entryId: 'entry1', version: 4 })
      )
      mockRepo.updateEntry.mockResolvedValue(
        makeEntry({ id: 'entry1', version: 4, data: { title: 'Original' } })
      )

      const result = await versioningService.rollback(db, 'entry1', 'v1', 'user123')

      expect(result.success).toBe(true)
    })

    it('does not write a changelog entry when rollback fails', async () => {
      mockRollbackWithFailedUpdate()

      const result = await versioningService.rollback(db, 'entry1', 'v1')

      expect(result.success).toBe(false)
      expect(mockCommandsRepo.insertChangeLogEntries).not.toHaveBeenCalled()
    })

    it('does not fail the rollback when changelog write throws', async () => {
      mockRollbackOfRestoredEntry()
      mockCommandsRepo.insertChangeLogEntries.mockRejectedValue(new Error('DB write failed'))

      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      const result = await versioningService.rollback(db, 'entry1', 'v1', 'user123')

      expect(result.success).toBe(true)
      {
        const entry = consoleSpy.mock.calls
          .map((c: any[]) => { try { return JSON.parse(String(c[0])) } catch { return null } })
          .find((e: any) => e?.message === 'rollback_changelog_write_failed')
        expect(entry).toMatchObject({
          error: 'DB write failed',
        })
      }

      consoleSpy.mockRestore()
    })
  })
})

function makeEntry(overrides: Partial<EntryRow> = {}): EntryRow {
  return {
    id: 'entry-id',
    collectionId: 'collection-id',
    slug: 'test-entry',
    status: 'draft',
    data: { title: 'Test Entry' },
    version: 1,
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  } as EntryRow
}

function makeVersion(overrides: Partial<EntryVersionRow> = {}): EntryVersionRow {
  return {
    id: 'version-id',
    entryId: 'entry-id',
    version: 1,
    data: { title: 'Test' },
    createdBy: null,
    createdAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  } as EntryVersionRow
}

type SuccessData<R> = R extends { success: true; data: infer D } ? D : never

function unwrapSuccess<R extends { success: boolean; data?: unknown }>(result: R): SuccessData<R> {
  expect(result.success).toBe(true)
  return result.data as SuccessData<R>
}

function mockEntryVersions(entry: EntryRow | undefined, versions: EntryVersionRow[]): void {
  mockRepo.findEntryById.mockResolvedValue(entry)
  mockRepo.findVersions.mockResolvedValue(versions)
}

/** Entry1 at version 3, rolled back to 'v1', restoring `{ title: 'Original' }` as version 4. */
function mockRollbackOfRestoredEntry(): void {
  mockEntryVersions(makeEntry({ id: 'entry1', version: 3, data: { title: 'Current' } }), [
    makeVersion({ id: 'v1', entryId: 'entry1', version: 1, data: { title: 'Original' } }),
  ])
  mockRepo.createVersion.mockResolvedValue(
    makeVersion({ id: 'mock-uuid', entryId: 'entry1', version: 4, data: { title: 'Original' } })
  )
  mockRepo.updateEntry.mockResolvedValue(
    makeEntry({ id: 'entry1', version: 4, data: { title: 'Original' } })
  )
}

/** Rolls entry1 back, but the entry update finds no row so the rollback reports failure. */
function mockRollbackWithFailedUpdate(): void {
  mockEntryVersions(makeEntry({ id: 'entry1', version: 2 }), [
    makeVersion({ id: 'v1', version: 1 }),
  ])
  mockRepo.createVersion.mockResolvedValue(makeVersion({}))
  mockRepo.updateEntry.mockResolvedValue(undefined)
}

function diffVersionData(
  beforeData: Record<string, unknown>,
  afterData: Record<string, unknown>
) {
  mockEntryVersions(makeEntry({ id: 'entry1' }), [
    makeVersion({ id: 'v2', data: afterData }),
    makeVersion({ id: 'v1', data: beforeData }),
  ])
  return versioningService.diffVersions(db, 'entry1', 'v1', 'v2')
}
