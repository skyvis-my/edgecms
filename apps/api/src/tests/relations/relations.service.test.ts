import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { expectNotFound, expectServiceFailure, expectValidationError } from '../../../test-utils/service-result-assertions'
import type { Database } from '@/database/db'
import type { EntryRow } from '@/entries/entries.repository'
import type { RelationRow } from '../../relations/relations.repository'

const { relationsService } = (await import(`../../relations/relations.service`)) as any

vi.mock('../../relations/relations.repository', () => ({
  relationsRepository: {
    link: vi.fn(),
    unlink: vi.fn(),
    unlinkByEntries: vi.fn(),
    findBySourceEntry: vi.fn(),
    findByTargetEntry: vi.fn(),
    findBySourceEntryAndField: vi.fn(),
    countBySourceEntryAndField: vi.fn(),
  },
}))

vi.mock('@/entries/entries.repository', () => ({
  entriesRepository: {
    findById: vi.fn(),
  },
}))

vi.mock('@/collections/collections.repository', () => ({
  collectionsRepository: {
    findById: vi.fn(),
  },
}))

vi.mock('@/entries/entries.service', () => ({
  entriesService: { update: vi.fn() },
}))

import { entriesRepository } from '@/entries/entries.repository'
import { collectionsRepository } from '@/collections/collections.repository'
import { relationsRepository } from '../../relations/relations.repository'
import { entriesService } from '@/entries/entries.service'

const mockRelRepo = relationsRepository as unknown as {
  link: ReturnType<typeof vi.fn>
  unlink: ReturnType<typeof vi.fn>
  unlinkByEntries: ReturnType<typeof vi.fn>
  findBySourceEntry: ReturnType<typeof vi.fn>
  findByTargetEntry: ReturnType<typeof vi.fn>
  findBySourceEntryAndField: ReturnType<typeof vi.fn>
  countBySourceEntryAndField: ReturnType<typeof vi.fn>
}
const mockEntriesRepo = entriesRepository as unknown as {
  findById: ReturnType<typeof vi.fn>
}
const mockCollectionsRepo = collectionsRepository as unknown as {
  findById: ReturnType<typeof vi.fn>
}
const mockEntriesService = entriesService as unknown as {
  update: ReturnType<typeof vi.fn>
}

describe('relationsService', () => {
  const db = {} as Database

  beforeEach(() => {
    vi.clearAllMocks()
    mockEntriesService.update.mockResolvedValue({ success: true, data: {} })
    mockRelRepo.findBySourceEntryAndField.mockResolvedValue([])
    mockRelRepo.findBySourceEntry.mockResolvedValue([]) // R40 PE-67 default
    mockCollectionsRepo.findById.mockResolvedValue({
      id: 'c1',
      tenantId: 'global',
      fields: [
        {
          name: 'author',
          type: 'relation',
          options: { targetCollectionId: 'c2', relationType: 'one-to-many' },
        },
      ],
    })
    vi.spyOn(crypto, 'randomUUID').mockReturnValue(
      'mock-uuid' as `${string}-${string}-${string}-${string}-${string}`
    )
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('link', () => {
    const baseLinkInput = {
      sourceEntryId: 'e1',
      targetEntryId: 'e2',
      sourceCollectionId: 'c1',
      targetCollectionId: 'c2',
      relationType: 'one-to-many' as const,
      fieldName: 'author',
    }

    it('creates a relation when both entries exist', async () => {
      mockEntriesRepo.findById
        .mockResolvedValueOnce(makeEntryRow({ id: 'e1', collectionId: 'c1' }))
        .mockResolvedValueOnce(makeEntryRow({ id: 'e2', collectionId: 'c2' }))
        .mockResolvedValueOnce(makeEntryRow({ id: 'e1', collectionId: 'c1' }))
      const createdRelation = makeRelationRow({ id: 'mock-uuid' })
      mockRelRepo.link.mockResolvedValue(createdRelation)
      mockRelRepo.findBySourceEntryAndField.mockResolvedValue([createdRelation])

      const result = await relationsService.link(db, baseLinkInput)
      expect(result.success).toBe(true)
      if (result.success) {
        expect(result.data).toEqual(createdRelation)
      }
    })

    it('rejects invalid relation type', async () => {
      const result = await relationsService.link(db, {
        ...baseLinkInput,
        relationType: 'invalid' as unknown,
      })

      expectValidationError(result, 'Invalid relation type')
    })

    it('returns NOT_FOUND when source entry does not exist', async () => {
      mockEntriesRepo.findById.mockResolvedValue(undefined)

      const result = await relationsService.link(db, baseLinkInput)
      expectServiceFailure(result, 'NOT_FOUND', 'Source entry')
    })

    it('returns NOT_FOUND when target entry does not exist', async () => {
      mockEntriesRepo.findById
        .mockResolvedValueOnce(makeEntryRow({ id: 'e1', collectionId: 'c1' }))
        .mockResolvedValueOnce(undefined)

      const result = await relationsService.link(db, baseLinkInput)
      expectServiceFailure(result, 'NOT_FOUND', 'Target entry')
    })

    it('enforces one-to-one cardinality', async () => {
      mockCollectionsRepo.findById.mockResolvedValue({
        id: 'c1',
        tenantId: 'global',
        fields: [
          {
            name: 'author',
            type: 'relation',
            options: { targetCollectionId: 'c2', relationType: 'one-to-one' },
          },
        ],
      })
      mockEntriesRepo.findById
        .mockResolvedValueOnce(makeEntryRow({ id: 'e1', collectionId: 'c1' }))
        .mockResolvedValueOnce(makeEntryRow({ id: 'e2', collectionId: 'c2' }))
      mockRelRepo.countBySourceEntryAndField.mockResolvedValue(1)

      const result = await relationsService.link(db, {
        ...baseLinkInput,
        relationType: 'one-to-one',
      })

      expectServiceFailure(result, 'CARDINALITY_VIOLATION')
    })

    it('allows one-to-one when no existing relation', async () => {
      // (third findById Once appended below via count line anchor)
      mockCollectionsRepo.findById.mockResolvedValue({
        id: 'c1',
        tenantId: 'global',
        fields: [
          {
            name: 'author',
            type: 'relation',
            options: { targetCollectionId: 'c2', relationType: 'one-to-one' },
          },
        ],
      })
      mockEntriesRepo.findById
        .mockResolvedValueOnce(makeEntryRow({ id: 'e1', collectionId: 'c1' }))
        .mockResolvedValueOnce(makeEntryRow({ id: 'e2', collectionId: 'c2' }))
      mockEntriesRepo.findById.mockResolvedValueOnce(
        makeEntryRow({ id: 'e1', collectionId: 'c1' })
      )
      mockRelRepo.countBySourceEntryAndField.mockResolvedValue(0)
      mockRelRepo.link.mockResolvedValue(makeRelationRow())
      mockRelRepo.findBySourceEntryAndField.mockResolvedValue([
        makeRelationRow({ relationType: 'one-to-one' }),
      ])

      const result = await relationsService.link(db, {
        ...baseLinkInput,
        relationType: 'one-to-one',
      })

      expect(result.success).toBe(true)
    })

    it('handles UNIQUE constraint violation as DUPLICATE_RELATION', async () => {
      mockEntriesRepo.findById
        .mockResolvedValueOnce(makeEntryRow({ id: 'e1', collectionId: 'c1' }))
        .mockResolvedValueOnce(makeEntryRow({ id: 'e2', collectionId: 'c2' }))
        .mockResolvedValueOnce(makeEntryRow({ id: 'e1', collectionId: 'c1', data: { author: ['e2'] } }))
      mockRelRepo.link.mockRejectedValue(new Error('UNIQUE constraint failed'))

      const result = await relationsService.link(db, baseLinkInput)
      expectServiceFailure(result, 'DUPLICATE_RELATION')
    })

    it('rethrows non-unique-constraint errors', async () => {
      mockEntriesRepo.findById
        .mockResolvedValueOnce(makeEntryRow({ id: 'e1', collectionId: 'c1' }))
        .mockResolvedValueOnce(makeEntryRow({ id: 'e2', collectionId: 'c2' }))
        .mockResolvedValueOnce(makeEntryRow({ id: 'e1', collectionId: 'c1', data: { author: ['e2'] } }))
      mockRelRepo.link.mockRejectedValue(new Error('Database connection lost'))

      await expect(relationsService.link(db, baseLinkInput)).rejects.toThrow(
        'Database connection lost'
      )
    })

    it('rejects a cross-tenant target when tenant-scoped (H2)', async () => {
      mockEntriesRepo.findById
        .mockResolvedValueOnce(makeEntryRow({ id: 'e1', collectionId: 'c1' }))
        .mockResolvedValueOnce(undefined)

      const result = await relationsService.link(db, baseLinkInput, 't1')
      expectServiceFailure(result, 'NOT_FOUND', 'Target entry')
      expect(mockRelRepo.link).not.toHaveBeenCalled()
      expect(mockEntriesRepo.findById).toHaveBeenCalledWith(db, 'e1', 't1')
      expect(mockEntriesRepo.findById).toHaveBeenCalledWith(db, 'e2', 't1')
    })

    it('stamps the explicit tenant on the created row', async () => {
      mockEntriesRepo.findById
        .mockResolvedValueOnce(makeEntryRow({ id: 'e1', collectionId: 'c1' }))
        .mockResolvedValueOnce(makeEntryRow({ id: 'e2', collectionId: 'c2' }))
        .mockResolvedValueOnce(makeEntryRow({ id: 'e1', collectionId: 'c1' }))
      mockRelRepo.findBySourceEntryAndField.mockResolvedValue([makeRelationRow()])

      const result = await relationsService.link(db, baseLinkInput, 't1')
      expect(result.success).toBe(true)
      // R36 P2-6: explicit tenant stamps the versioned data rewrite + sync scope.
      expect(mockEntriesService.update).toHaveBeenCalledWith(
        db,
        'e1',
        expect.objectContaining({ data: expect.objectContaining({ author: ['e2'] }) }),
        undefined,
        1,
        't1'
      )
      expect(mockRelRepo.findBySourceEntryAndField).toHaveBeenCalledWith(db, 'e1', 'author', 't1')
    })

    it('resolves tenant from the source collection when unscoped', async () => {
      mockEntriesRepo.findById
        .mockResolvedValueOnce(makeEntryRow({ id: 'e1', collectionId: 'c1' }))
        .mockResolvedValueOnce(makeEntryRow({ id: 'e2', collectionId: 'c2' }))
      mockEntriesRepo.findById.mockResolvedValueOnce(
        makeEntryRow({ id: 'e1', collectionId: 'c1' })
      )
      mockCollectionsRepo.findById.mockResolvedValue({
        id: 'c1',
        tenantId: 'acme',
        fields: [
          {
            name: 'author',
            type: 'relation',
            options: { targetCollectionId: 'c2', relationType: 'one-to-many' },
          },
        ],
      })
      mockRelRepo.findBySourceEntryAndField.mockResolvedValue([makeRelationRow()])

      const result = await relationsService.link(db, baseLinkInput)
      expect(result.success).toBe(true)
      expect(mockCollectionsRepo.findById).toHaveBeenCalledWith(db, 'c1', undefined)
      expect(mockEntriesService.update).toHaveBeenCalledWith(
        db,
        'e1',
        expect.objectContaining({ data: expect.objectContaining({ author: ['e2'] }) }),
        undefined,
        1,
        'acme'
      )
    })

    it('returns NOT_FOUND when the source collection is unknown', async () => {
      mockEntriesRepo.findById
        .mockResolvedValueOnce(makeEntryRow({ id: 'e1', collectionId: 'c1' }))
        .mockResolvedValueOnce(makeEntryRow({ id: 'e2', collectionId: 'c2' }))
      mockCollectionsRepo.findById.mockResolvedValue(undefined)
      mockRelRepo.link.mockResolvedValue(makeRelationRow())

      const result = await relationsService.link(db, baseLinkInput)
      expectServiceFailure(result, 'NOT_FOUND', 'Source collection')
      expect(mockRelRepo.link).not.toHaveBeenCalled()
    })
  })

  describe('unlink', () => {
    it('removes an existing relation', async () => {
      mockEntriesRepo.findById.mockResolvedValue(makeEntryRow({ id: 'e1', collectionId: 'c1' }))
      mockCollectionsRepo.findById.mockResolvedValue({ id: 'c1', tenantId: 'acme', fields: [] } as never)
      mockRelRepo.findBySourceEntryAndField.mockResolvedValue([
        makeRelationRow({ targetEntryId: 'e2' }),
      ])

      const result = await relationsService.unlink(db, {
        sourceEntryId: 'e1',
        targetEntryId: 'e2',
        fieldName: 'author',
      }, 'acme')

      expect(result.success).toBe(true)
      if (result.success) {
        expect(result.data.deleted).toBe(true)
      }
    })

    it('returns NOT_FOUND when relation does not exist', async () => {
      mockEntriesRepo.findById.mockResolvedValue(undefined)
      mockRelRepo.findBySourceEntryAndField.mockResolvedValue([])

      const result = await relationsService.unlink(db, {
        sourceEntryId: 'e1',
        targetEntryId: 'e2',
        fieldName: 'author',
      }, 'acme')

      expectNotFound(result)
    })

    it('rejects unlink of another tenant source without deleting (H1)', async () => {
      mockEntriesRepo.findById.mockResolvedValue(undefined)

      const result = await relationsService.unlink(
        db,
        { sourceEntryId: 'e1', targetEntryId: 'e2', fieldName: 'author' },
        'other-tenant'
      )

      expectNotFound(result)
      expect(mockRelRepo.unlinkByEntries).not.toHaveBeenCalled()
    })

    it('passes tenant through to the unlink rewrite scope', async () => {
      mockEntriesRepo.findById.mockResolvedValue(makeEntryRow({ id: 'e1', collectionId: 'c1' }))
      mockRelRepo.findBySourceEntryAndField.mockResolvedValue([
        makeRelationRow({ targetEntryId: 'e2' }),
      ])

      const result = await relationsService.unlink(
        db,
        { sourceEntryId: 'e1', targetEntryId: 'e2', fieldName: 'author' },
        't1'
      )

      expect(result.success).toBe(true)
      expect(mockRelRepo.findBySourceEntryAndField).toHaveBeenCalledWith(db, 'e1', 'author', 't1')
      expect(mockEntriesService.update).toHaveBeenCalledWith(
        db,
        'e1',
        { data: {} },
        undefined,
        1,
        't1'
      )
    })
  })

  describe('getRelationsForEntry', () => {
    it('returns relations for a source entry', async () => {
      const relations = [makeRelationRow(), makeRelationRow({ id: 'r2' })]
      mockRelRepo.findBySourceEntry.mockResolvedValue(relations)

      const result = await relationsService.getRelationsForEntry(db, 'e1', undefined, 'acme')
      expect(result.success).toBe(true)
      if (result.success) {
        expect(result.data).toEqual(relations)
      }
    })

    it('filters by fieldName when provided', async () => {
      mockRelRepo.findBySourceEntry.mockResolvedValue([])

      await relationsService.getRelationsForEntry(db, 'e1', 'tags', 'acme')
      expect(mockRelRepo.findBySourceEntry).toHaveBeenCalledWith(db, 'e1', 'tags', 'acme')
    })

    it('passes tenant through to findBySourceEntry', async () => {
      mockRelRepo.findBySourceEntry.mockResolvedValue([])

      await relationsService.getRelationsForEntry(db, 'e1', 'tags', 't1')
      expect(mockRelRepo.findBySourceEntry).toHaveBeenCalledWith(db, 'e1', 'tags', 't1')
    })
  })

  describe('getRelationsForTarget', () => {
    it('returns reverse-lookup relations', async () => {
      const relations = [makeRelationRow({ targetEntryId: 'e2' })]
      mockRelRepo.findByTargetEntry.mockResolvedValue(relations)

      const result = await relationsService.getRelationsForTarget(db, 'e2', 'acme')
      expect(result.success).toBe(true)
      if (result.success) {
        expect(result.data).toEqual(relations)
      }
    })

    it('passes tenant through to findByTargetEntry', async () => {
      mockRelRepo.findByTargetEntry.mockResolvedValue([])

      await relationsService.getRelationsForTarget(db, 'e2', 't1')
      expect(mockRelRepo.findByTargetEntry).toHaveBeenCalledWith(db, 'e2', 't1')
    })
  })
})


function makeEntryRow(overrides: Partial<EntryRow> = {}): EntryRow {
  return {
    id: 'test-entry-id',
    collectionId: 'test-collection-id',
    slug: 'test',
    status: 'draft',
    data: {},
    version: 1,
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
    publishAt: null,
    unpublishAt: null,
    ...overrides,
  }
}

function makeRelationRow(overrides: Partial<RelationRow> = {}): RelationRow {
  return {
    id: 'test-relation-id',
    tenantId: 'test-tenant-id',
    sourceEntryId: 'e1',
    targetEntryId: 'e2',
    sourceCollectionId: 'c1',
    targetCollectionId: 'c2',
    relationType: 'one-to-many',
    fieldName: 'related',
    sortOrder: 0,
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  }
}
