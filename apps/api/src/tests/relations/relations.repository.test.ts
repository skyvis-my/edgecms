import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'

const { relationsRepository } = await import(
  `../../relations/relations.repository?bypass=${Date.now()}`
)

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

      const result = await relationsRepository.unlink(mockDb as unknown as Database, 'r1', 't1')
      expect(result).toBe(true)
      expect(mockDb.whereArgs).toHaveLength(1)
      expect(mentionsTenant(mockDb.whereArgs[0])).toBe(true)
    })

    it('returns false when relation not found', async () => {
      const mockDb = createChainableDb({ returningResult: [] })

      const result = await relationsRepository.unlink(
        mockDb as unknown as Database,
        'nonexistent',
        't1'
      )
      expect(result).toBe(false)
    })

    it('throws when tenantId is absent (fail-closed, never delete unscoped)', async () => {
      const mockDb = createChainableDb({ returningResult: [{ id: 'r1' }] })

      await expect(
        relationsRepository.unlink(mockDb as unknown as Database, 'r1')
      ).rejects.toThrow(/Tenant scope is required/)
      expect(mockDb.delete).not.toHaveBeenCalled()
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
        't1'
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
        't1'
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

    it('throws when tenantId is absent (fail-closed, never delete unscoped)', async () => {
      const mockDb = createChainableDb({ returningResult: [{ id: 'r1' }] })

      await expect(
        relationsRepository.unlinkByEntries(mockDb as unknown as Database, 'e1', 'e2', 'author')
      ).rejects.toThrow(/Tenant scope is required/)
      expect(mockDb.delete).not.toHaveBeenCalled()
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
    // R8-λ2 / Defect 4: these two tests previously called the reader with NO tenantId and
    // expected rows back, i.e. they asserted the fail-OPEN predicate (a `where` clause that
    // silently omits the tenant when tenantId is falsy). The behaviour they pinned is now a
    // defect, so the calls pass an explicit scope and each test additionally pins the
    // refusal. Intent ("the read returns the rows / filters by field") is preserved; the
    // assertion set is strictly larger. See r8-tenant-scope-fail-closed.test.ts for the
    // full 7-method × falsy-scope matrix and the real-SQL cross-tenant isolation proof.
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
        't1'
      )
      expect(result).toEqual(relations)
      await expect(
        relationsRepository.findBySourceEntry(mockDb as unknown as Database, 'e1')
      ).rejects.toThrow(/Tenant scope is required/)
    })

    it('filters by fieldName when provided', async () => {
      const relations = [makeRelationRow({ sourceEntryId: 'e1', fieldName: 'tags' })]
      const mockDb = createChainableDb({ selectResults: [relations] })

      const result = await relationsRepository.findBySourceEntry(
        mockDb as unknown as Database,
        'e1',
        'tags',
        't1'
      )
      expect(result).toEqual(relations)
      expect(mentionsTenant(mockDb.whereArgs[0])).toBe(true)
      await expect(
        relationsRepository.findBySourceEntry(mockDb as unknown as Database, 'e1', 'tags')
      ).rejects.toThrow(/Tenant scope is required/)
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
    // R8-λ2 / Defect 4: same fail-open → fail-closed conversion as findBySourceEntry.
    // NOTE: this method has no production caller as of R8-λ2 (dead-code path kept for the
    // upcoming usage-graph feature), so this is a latent-class fix, not a live leak.
    it('returns relations pointing to a target entry', async () => {
      const relations = [makeRelationRow({ targetEntryId: 'e2' })]
      const mockDb = createChainableDb({ selectResults: [relations] })

      const result = await relationsRepository.findByTargetEntry(
        mockDb as unknown as Database,
        'e2',
        't1'
      )
      expect(result).toEqual(relations)
      await expect(
        relationsRepository.findByTargetEntry(mockDb as unknown as Database, 'e2')
      ).rejects.toThrow(/Tenant scope is required/)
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

  describe('findBySourceEntryAndField', () => {
    // R8-λ2 / Defect 4: same fail-open → fail-closed conversion. Also no production caller
    // (latent class, not a live leak).
    it('returns relations for specific source and field', async () => {
      const relations = [makeRelationRow({ sourceEntryId: 'e1', fieldName: 'category' })]
      const mockDb = createChainableDb({ selectResults: [relations] })

      const result = await relationsRepository.findBySourceEntryAndField(
        mockDb as unknown as Database,
        'e1',
        'category',
        't1'
      )
      expect(result).toEqual(relations)
      await expect(
        relationsRepository.findBySourceEntryAndField(mockDb as unknown as Database, 'e1', 'category')
      ).rejects.toThrow(/Tenant scope is required/)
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
    // R8-λ2 / Defect 4: an unscoped COUNT is the one read whose fail-open mode is not just
    // a leak but a cardinality-gate bypass (one-to-one link limits validated against another
    // tenant's rows). Previously pinned fail-open; now scoped + refusal pinned.
    it('returns the count of relations', async () => {
      const mockDb = createChainableDb({ selectResults: [[{ count: 3 }]] })

      const result = await relationsRepository.countBySourceEntryAndField(
        mockDb as unknown as Database,
        'e1',
        'tags',
        't1'
      )
      expect(result).toBe(3)
      expect(mentionsTenant(mockDb.whereArgs[0])).toBe(true)
      await expect(
        relationsRepository.countBySourceEntryAndField(mockDb as unknown as Database, 'e1', 'tags')
      ).rejects.toThrow(/Tenant scope is required/)
    })

    it('returns 0 when no relations exist', async () => {
      const mockDb = createChainableDb({ selectResults: [[{ count: 0 }]] })

      const result = await relationsRepository.countBySourceEntryAndField(
        mockDb as unknown as Database,
        'e1',
        'tags',
        't1'
      )
      expect(result).toBe(0)
      await expect(
        relationsRepository.countBySourceEntryAndField(mockDb as unknown as Database, 'e1', 'tags')
      ).rejects.toThrow(/Tenant scope is required/)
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

// ============================================================================
// Test Helpers
// ============================================================================

/**
 * Recursively check whether a drizzle WHERE condition references the
 * relations tenantId column. Drizzle conditions are SQL objects holding
 * `queryChunks`; columns carry a `name` and a `table` reference.
 */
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
