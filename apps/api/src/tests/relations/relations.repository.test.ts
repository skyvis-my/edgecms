import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'

const { relationsRepository } = (await import(`../../relations/relations.repository`)) as any

describe('relationsRepository', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('link', () => {
    it('creates a new relation and returns the row', async () => {
      const row = makeRelationRow({ id: 'r1' })
      const mockDb = createChainableDb({ returningResult: [row] })

      const result = await relationsRepository.link(mockDb as unknown as Database, {
        id: 'r1',
        sourceEntryId: 'e1',
        targetEntryId: 'e2',
        sourceCollectionId: 'c1',
        targetCollectionId: 'c2',
        relationType: 'one-to-many',
        fieldName: 'author',
        sortOrder: 0,
        createdAt: '2024-01-01T00:00:00.000Z',
        updatedAt: '2024-01-01T00:00:00.000Z',
      })

      expect(result).toEqual(row)
    })

    it('throws when insert fails (empty returning)', async () => {
      const mockDb = createChainableDb({ returningResult: [] })

      await expect(
        relationsRepository.link(mockDb as unknown as Database, {
          id: 'r1',
          sourceEntryId: 'e1',
          targetEntryId: 'e2',
          sourceCollectionId: 'c1',
          targetCollectionId: 'c2',
          relationType: 'one-to-many',
          fieldName: 'author',
          sortOrder: 0,
          createdAt: '2024-01-01T00:00:00.000Z',
          updatedAt: '2024-01-01T00:00:00.000Z',
        })
      ).rejects.toThrow('Failed to create relation')
    })
  })

  describe('unlink', () => {
    it('returns true when relation is deleted', async () => {
      const mockDb = createChainableDb({ returningResult: [{ id: 'r1' }] })

      const result = await relationsRepository.unlink(mockDb as unknown as Database, 'r1', 'global')
      expect(result).toBe(true)
    })

    it('returns false when relation not found', async () => {
      const mockDb = createChainableDb({ returningResult: [] })

      const result = await relationsRepository.unlink(mockDb as unknown as Database, 'nonexistent', 'global')
      expect(result).toBe(false)
    })
  })

  describe('unlinkByEntries', () => {
    it('deletes relation by source, target, and field', async () => {
      const mockDb = createChainableDb({ returningResult: [{ id: 'r1' }] })

      const result = await relationsRepository.unlinkByEntries(
        mockDb as unknown as Database,
        'e1',
        'e2',
        'author',
        'global'
      )
      expect(result).toBe(true)
    })

    it('returns false when no matching relation', async () => {
      const mockDb = createChainableDb({ returningResult: [] })

      const result = await relationsRepository.unlinkByEntries(
        mockDb as unknown as Database,
        'e1',
        'e2',
        'missing-field',
        'global'
      )
      expect(result).toBe(false)
    })

    it('scopes the delete to the tenant when tenantId is given (H1)', async () => {
      const mockDb = createChainableDb({ returningResult: [{ id: 'r1' }] })

      const result = await relationsRepository.unlinkByEntries(
        mockDb as unknown as Database,
        'e1',
        'e2',
        'author',
        't1'
      )
      expect(result).toBe(true)
      expect(mockDb.whereArgs).toHaveLength(1)
      expect(mentionsTenant(mockDb.whereArgs[0])).toBe(true)
    })

    it('fails closed when tenantId is absent (MAIN parity)', async () => {
      const mockDb = createChainableDb({ returningResult: [{ id: 'r1' }] })

      await expect(
        relationsRepository.unlinkByEntries(
          mockDb as unknown as Database,
          'e1',
          'e2',
          'author'
        )
      ).rejects.toThrow('Tenant scope is required')
    })
  })

  describe('unlink tenant scope', () => {
    it('scopes delete-by-id to the tenant when tenantId is given', async () => {
      const mockDb = createChainableDb({ returningResult: [{ id: 'r1' }] })

      await relationsRepository.unlink(mockDb as unknown as Database, 'r1', 't1')
      expect(mockDb.whereArgs).toHaveLength(1)
      expect(mentionsTenant(mockDb.whereArgs[0])).toBe(true)
    })
  })

  describe('findBySourceEntry', () => {
    it('returns relations for a source entry', async () => {
      const relations = [
        makeRelationRow({ sourceEntryId: 'e1', fieldName: 'tags' }),
        makeRelationRow({ sourceEntryId: 'e1', fieldName: 'author' }),
      ]
      const mockDb = createChainableDb({ selectResults: [relations] })

      const result = await relationsRepository.findBySourceEntry(
        mockDb as unknown as Database,
        'e1',
        undefined,
        'global'
      )
      expect(result).toEqual(relations)
    })

    it('filters by fieldName when provided', async () => {
      const relations = [makeRelationRow({ sourceEntryId: 'e1', fieldName: 'tags' })]
      const mockDb = createChainableDb({ selectResults: [relations] })

      const result = await relationsRepository.findBySourceEntry(
        mockDb as unknown as Database,
        'e1',
        'tags',
        'global'
      )
      expect(result).toEqual(relations)
    })

    it('scopes to the tenant when tenantId is given', async () => {
      const mockDb = createChainableDb({ selectResults: [[]] })

      await relationsRepository.findBySourceEntry(
        mockDb as unknown as Database,
        'e1',
        undefined,
        't1'
      )
      expect(mockDb.whereArgs).toHaveLength(1)
      expect(mentionsTenant(mockDb.whereArgs[0])).toBe(true)
    })
  })

  describe('findByTargetEntry', () => {
    it('returns relations pointing to a target entry', async () => {
      const relations = [makeRelationRow({ targetEntryId: 'e2' })]
      const mockDb = createChainableDb({ selectResults: [relations] })

      const result = await relationsRepository.findByTargetEntry(
        mockDb as unknown as Database,
        'e2',
        'global'
      )
      expect(result).toEqual(relations)
    })

    it('scopes to the tenant when tenantId is given', async () => {
      const mockDb = createChainableDb({ selectResults: [[]] })

      await relationsRepository.findByTargetEntry(mockDb as unknown as Database, 'e2', 't1')
      expect(mockDb.whereArgs).toHaveLength(1)
      expect(mentionsTenant(mockDb.whereArgs[0])).toBe(true)
    })
  })

  describe('findBySourceEntries', () => {
    it('scopes to the tenant when tenantId is given', async () => {
      const mockDb = createChainableDb({ selectResults: [[]] })

      await relationsRepository.findBySourceEntries(
        mockDb as unknown as Database,
        ['e1'],
        undefined,
        't1'
      )
      expect(mockDb.whereArgs).toHaveLength(1)
      expect(mentionsTenant(mockDb.whereArgs[0])).toBe(true)
    })
  })

  it('caps sources at RELATION_SOURCE_MAX_IDS per call (resolver reports the rest)', async () => {
    const sourceIds = Array.from({ length: 150 }, (_, i) => `e${i}`)
    const mockDb = createChainableDb({
      selectResults: [
        [makeRelationRow({ id: 'ra', sourceEntryId: 'e0' })],
      ],
    })

    const result = await relationsRepository.findBySourceEntries(
      mockDb as unknown as Database,
      sourceIds,
      undefined,
      'global'
    )

    // R26 P1 (MAIN parity): one cap+1 query per source, first 100 only.
    expect(mockDb.whereArgs).toHaveLength(100)
    expect(result.map((r: { sourceEntryId: string }) => r.sourceEntryId)).toEqual(['e0'])
    for (const [columns] of mockDb.select.mock.calls) {
      expect(Object.keys(columns ?? {}).sort()).toEqual([
        // R27 P3 (A25): id/sortOrder ride along for merge-all-chunk sorting.
        'fieldName', 'id', 'relationType', 'sortOrder', 'sourceEntryId', 'targetEntryId',
      ])
    }
  })

  it('caps relations per source at RELATION_ROWS_MAX_PER_SOURCE', async () => {
    const many = Array.from({ length: 150 }, (_, i) =>
      makeRelationRow({ id: `r${i}`, sourceEntryId: 'e1' })
    )
    const mockDb = createChainableDb({ selectResults: [many] })

    const result = await relationsRepository.findBySourceEntries(
      mockDb as unknown as Database,
      ['e1'],
      undefined,
      'global'
    )

    expect(result).toHaveLength(100)
  })

  it('does not truncate the total across many sources below per-source caps', async () => {
    const rows = Array.from({ length: 100 }, (_, s) =>
      makeRelationRow({ id: `r${s}`, sourceEntryId: `e${s}` })
    )
    const mockDb = createChainableDb({ selectResults: [rows] })

    const result = await relationsRepository.findBySourceEntries(
      mockDb as unknown as Database,
      Array.from({ length: 100 }, (_, s) => `e${s}`),
      undefined,
      'global'
    )

    expect(result).toHaveLength(100)
  })

  describe('findBySourceEntryAndField', () => {
    it('returns relations for specific source and field', async () => {
      const relations = [makeRelationRow({ sourceEntryId: 'e1', fieldName: 'category' })]
      const mockDb = createChainableDb({ selectResults: [relations] })

      const result = await relationsRepository.findBySourceEntryAndField(
        mockDb as unknown as Database,
        'e1',
        'category',
        'global'
      )
      expect(result).toEqual(relations)
    })

    it('scopes to the tenant when tenantId is given', async () => {
      const mockDb = createChainableDb({ selectResults: [[]] })

      await relationsRepository.findBySourceEntryAndField(
        mockDb as unknown as Database,
        'e1',
        'category',
        't1'
      )
      expect(mockDb.whereArgs).toHaveLength(1)
      expect(mentionsTenant(mockDb.whereArgs[0])).toBe(true)
    })
  })

  describe('countBySourceEntryAndField', () => {
    it('returns the count of relations', async () => {
      const mockDb = createChainableDb({ selectResults: [[{ count: 3 }]] })

      const result = await relationsRepository.countBySourceEntryAndField(
        mockDb as unknown as Database,
        'e1',
        'tags',
        'global'
      )
      expect(result).toBe(3)
    })

    it('returns 0 when no relations exist', async () => {
      const mockDb = createChainableDb({ selectResults: [[{ count: 0 }]] })

      const result = await relationsRepository.countBySourceEntryAndField(
        mockDb as unknown as Database,
        'e1',
        'tags',
        'global'
      )
      expect(result).toBe(0)
    })

    it('scopes the count to the tenant when tenantId is given', async () => {
      const mockDb = createChainableDb({ selectResults: [[{ count: 1 }]] })

      const result = await relationsRepository.countBySourceEntryAndField(
        mockDb as unknown as Database,
        'e1',
        'tags',
        't1'
      )
      expect(result).toBe(1)
      expect(mockDb.whereArgs).toHaveLength(1)
      expect(mentionsTenant(mockDb.whereArgs[0])).toBe(true)
    })
  })
})


function mentionsTenant(node: unknown, seen: Set<unknown> = new Set()): boolean {
  if (!node || typeof node !== 'object' || seen.has(node)) return false
  seen.add(node)
  const rec = node as Record<string, unknown>
  if (rec['name'] === 'tenantId' && 'table' in rec) return true
  if (Array.isArray(rec['queryChunks'])) {
    return (rec['queryChunks'] as unknown[]).some((chunk) => mentionsTenant(chunk, seen))
  }
  if (Array.isArray(node)) return node.some((item) => mentionsTenant(item, seen))
  return false
}

function makeRelationRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'test-relation-id',
    sourceEntryId: 'source-entry-id',
    targetEntryId: 'target-entry-id',
    sourceCollectionId: 'source-collection-id',
    targetCollectionId: 'target-collection-id',
    relationType: 'one-to-many',
    fieldName: 'related',
    sortOrder: 0,
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  }
}

function createChainableDb(opts: { selectResults?: unknown[][]; returningResult?: unknown[] }) {
  const selectResults = opts.selectResults ?? [[]]
  const returningResult = opts.returningResult ?? []
  let selectCallIndex = 0
  const whereArgs: unknown[] = []

  const makeSelectChain = () => {
    const currentResult = selectResults[selectCallIndex] ?? []
    selectCallIndex++

    const chain = Object.assign(Promise.resolve(currentResult), {
      from: vi.fn().mockImplementation(() => chain),
      where: vi.fn().mockImplementation((cond: unknown) => {
        whereArgs.push(cond)
        return chain
      }),
      orderBy: vi.fn().mockImplementation(() => chain),
      limit: vi.fn().mockImplementation(() => chain),
    })
    return chain
  }

  const returningPromise = Object.assign(Promise.resolve(returningResult), {})
  const mutationChain = {
    values: vi.fn().mockReturnThis(),
    set: vi.fn().mockReturnThis(),
    where: vi.fn().mockImplementation((cond: unknown) => {
      whereArgs.push(cond)
      return mutationChain
    }),
    returning: vi.fn().mockReturnValue(returningPromise),
  }

  return {
    select: vi.fn().mockImplementation(() => makeSelectChain()),
    insert: vi.fn().mockReturnValue(mutationChain),
    update: vi.fn().mockReturnValue(mutationChain),
    delete: vi.fn().mockReturnValue(mutationChain),
    whereArgs,
  }
}
