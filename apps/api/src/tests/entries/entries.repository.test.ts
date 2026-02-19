import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'

const { entriesRepository } = await import(`../../entries/entries.repository?bypass=${Date.now()}`)

describe('entriesRepository', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('findAll', () => {
    it('returns rows and total count with default pagination', async () => {
      const mockRows = [makeEntryRow({ id: 'e1' }), makeEntryRow({ id: 'e2' })]
      const mockDb = createChainableDb({
        selectResults: [
          [{ count: 2 }], // count query
          mockRows, // rows query
        ],
      })

      const result = await entriesRepository.findAll(mockDb as unknown as Database)
      expect(result.rows).toEqual(mockRows)
      expect(result.total).toBe(2)
    })

    it('applies collectionId filter', async () => {
      const mockDb = createChainableDb({
        selectResults: [[{ count: 1 }], [makeEntryRow({ collectionId: 'c1' })]],
      })

      const result = await entriesRepository.findAll(mockDb as unknown as Database, {
        collectionId: 'c1',
      })

      expect(result.rows).toHaveLength(1)
      expect(result.total).toBe(1)
    })

    it('handles empty result set', async () => {
      const mockDb = createChainableDb({
        selectResults: [[{ count: 0 }], []],
      })

      const result = await entriesRepository.findAll(mockDb as unknown as Database)
      expect(result.rows).toEqual([])
      expect(result.total).toBe(0)
    })
  })

  describe('findById', () => {
    it('returns entry when found', async () => {
      const row = makeEntryRow({ id: 'e1' })
      const mockDb = createChainableDb({ selectResults: [[{ entry: row }]] })

      const result = await entriesRepository.findById(mockDb as unknown as Database, 'e1')
      expect(result).toEqual(row)
    })

    it('returns undefined when entry not found', async () => {
      const mockDb = createChainableDb({ selectResults: [[]] })

      const result = await entriesRepository.findById(mockDb as unknown as Database, 'nonexistent')
      expect(result).toBeUndefined()
    })
  })

  describe('findByCollectionAndSlug', () => {
    it('returns entry matching collection and slug', async () => {
      const row = makeEntryRow({ collectionId: 'c1', slug: 'hello-world' })
      const mockDb = createChainableDb({ selectResults: [[{ entry: row }]] })

      const result = await entriesRepository.findByCollectionAndSlug(
        mockDb as unknown as Database,
        'c1',
        'hello-world'
      )
      expect(result).toEqual(row)
    })

    it('returns undefined when no match', async () => {
      const mockDb = createChainableDb({ selectResults: [[]] })

      const result = await entriesRepository.findByCollectionAndSlug(
        mockDb as unknown as Database,
        'c1',
        'nonexistent'
      )
      expect(result).toBeUndefined()
    })
  })

  describe('create', () => {
    it('inserts and returns a new entry row', async () => {
      const row = makeEntryRow({ id: 'e1' })
      const mockDb = createChainableDb({ returningResult: [row] })

      const result = await entriesRepository.create(mockDb as unknown as Database, {
        id: 'e1',
        collectionId: 'c1',
        slug: 'test',
        status: 'draft',
        data: { title: 'Test' },
        version: 1,
        createdAt: '2024-01-01T00:00:00.000Z',
        updatedAt: '2024-01-01T00:00:00.000Z',
      })

      expect(result).toEqual(row)
    })
  })

  describe('update', () => {
    it('updates and returns entry row', async () => {
      const updated = makeEntryRow({ id: 'e1', status: 'published' })
      const mockDb = createChainableDb({ returningResult: [updated] })

      const result = await entriesRepository.update(mockDb as unknown as Database, 'e1', {
        status: 'published',
      })
      expect(result).toEqual(updated)
    })

    it('returns undefined when entry not found', async () => {
      const mockDb = createChainableDb({ returningResult: [] })

      const result = await entriesRepository.update(mockDb as unknown as Database, 'nonexistent', {
        status: 'published',
      })
      expect(result).toBeUndefined()
    })
  })

  describe('deleteById', () => {
    it('returns true when entry is deleted', async () => {
      const mockDb = createChainableDb({ returningResult: [{ id: 'e1' }] })

      const result = await entriesRepository.deleteById(mockDb as unknown as Database, 'e1')
      expect(result).toBe(true)
    })

    it('returns false when entry not found', async () => {
      const mockDb = createChainableDb({ returningResult: [] })

      const result = await entriesRepository.deleteById(
        mockDb as unknown as Database,
        'nonexistent'
      )
      expect(result).toBe(false)
    })
  })

  describe('createVersion', () => {
    it('creates a version snapshot and returns it', async () => {
      const versionRow = {
        id: 'v1',
        entryId: 'e1',
        version: 1,
        data: { title: 'Test' },
        createdBy: 'user1',
        createdAt: '2024-01-01T00:00:00.000Z',
      }
      const mockDb = createChainableDb({ returningResult: [versionRow] })

      const result = await entriesRepository.createVersion(
        mockDb as unknown as Database,
        versionRow
      )
      expect(result).toEqual(versionRow)
    })
  })

  describe('findVersions', () => {
    it('returns version history for an entry', async () => {
      const versions = [
        { id: 'v2', entryId: 'e1', version: 2, data: {}, createdBy: null, createdAt: '' },
        { id: 'v1', entryId: 'e1', version: 1, data: {}, createdBy: null, createdAt: '' },
      ]
      const mockDb = createChainableDb({ selectResults: [versions] })

      const result = await entriesRepository.findVersions(mockDb as unknown as Database, 'e1')
      expect(result).toEqual(versions)
    })
  })
})

// ============================================================================
// Test Helpers
// ============================================================================

function makeEntryRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'test-entry-id',
    collectionId: 'test-collection-id',
    slug: 'test-entry',
    status: 'draft',
    data: { title: 'Test Entry' },
    version: 1,
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  }
}

function createChainableDb(opts: { selectResults?: unknown[][]; returningResult?: unknown[] }) {
  const selectResults = opts.selectResults ?? [[]]
  const returningResult = opts.returningResult ?? []
  let selectCallIndex = 0

  const makeSelectChain = () => {
    const currentResult = selectResults[selectCallIndex] ?? []
    selectCallIndex++

    const chainBase = {
      from: vi.fn().mockReturnThis(),
      innerJoin: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      offset: vi.fn().mockReturnThis(),
    }
    return Object.assign(Promise.resolve(currentResult), chainBase)
  }

  const returningPromise = Object.assign(Promise.resolve(returningResult), {})
  const mutationChain = {
    values: vi.fn().mockReturnThis(),
    set: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    returning: vi.fn().mockReturnValue(returningPromise),
  }

  return {
    select: vi.fn().mockImplementation(() => makeSelectChain()),
    insert: vi.fn().mockReturnValue(mutationChain),
    update: vi.fn().mockReturnValue(mutationChain),
    delete: vi.fn().mockReturnValue(mutationChain),
  }
}
