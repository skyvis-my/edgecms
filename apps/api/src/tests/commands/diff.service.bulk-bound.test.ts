import { beforeEach, describe, expect, it, mock, vi } from 'bun:test'
import type { Database } from '@/database/db'
import type { EntryRow } from '@/entries/entries.repository'

mock.module('@/entries/entries.repository', () => ({
  entriesRepository: {
    findById: vi.fn(),
    findByIds: vi.fn(),
    findAll: vi.fn(),
  },
  ENTRY_BATCH_MAX_IDS: 100,
}))

import { entriesRepository } from '@/entries/entries.repository'

const { computeDiff } = await import(`../../commands/diff.service?bypass=${Date.now()}`)

const mockFindById = entriesRepository.findById as unknown as ReturnType<typeof vi.fn>
const mockFindByIds = entriesRepository.findByIds as unknown as ReturnType<typeof vi.fn>

function makeEntry(id: string, overrides: Partial<EntryRow> = {}): EntryRow {
  return {
    id,
    collectionId: 'c1',
    slug: `slug-${id}`,
    status: 'draft',
    data: { title: `title-${id}` },
    ...overrides,
  } as EntryRow
}

describe('computeDiff bulkUpdate batch bound', () => {
  const ctx = {
    db: {} as unknown as Database,
    actor: { userId: 'user1', source: 'admin' },
    tenantScope: 'tenant-a',
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('rejects more than 100 entryIds before reading any entry', async () => {
    const entryIds = Array.from({ length: 101 }, (_, i) => `e${i}`)

    await expect(computeDiff(ctx, 'bulkUpdate', { entryIds, updates: { status: 'published' } })).rejects.toMatchObject(
      { code: 'BAD_REQUEST' }
    )

    expect(mockFindByIds).not.toHaveBeenCalled()
    expect(mockFindById).not.toHaveBeenCalled()
  })

  it('reads every target in one batch query instead of one per id', async () => {
    const entryIds = ['e1', 'e2', 'e3']
    mockFindByIds.mockResolvedValue([
      makeEntry('e1'),
      makeEntry('e2', { status: 'published' }),
      makeEntry('e3'),
    ])

    const diffs = await computeDiff(ctx, 'bulkUpdate', { entryIds, updates: { status: 'published' } })

    // e2 already carries the target status, so only e1 and e3 produce diffs.
    expect(diffs).toHaveLength(2)
    expect(mockFindByIds).toHaveBeenCalledTimes(1)
    expect(mockFindByIds).toHaveBeenCalledWith(ctx.db, entryIds, 'tenant-a')
    expect(mockFindById).not.toHaveBeenCalled()
  })

  it('keeps the per-entry prefixed diff shape and ordering', async () => {
    const entryIds = ['e1', 'e2']
    mockFindByIds.mockResolvedValue([
      makeEntry('e1', { data: { title: 'Old One' } }),
      makeEntry('e2', { data: { title: 'Old Two' } }),
    ])

    const diffs = await computeDiff(ctx, 'bulkUpdate', {
      entryIds,
      updates: { status: 'published', data: { title: 'New' } },
    })

    expect(diffs).toEqual([
      { field: '[e1].status', before: 'draft', after: 'published', action: 'update' },
      { field: '[e1].title', before: 'Old One', after: 'New', action: 'update' },
      { field: '[e2].status', before: 'draft', after: 'published', action: 'update' },
      { field: '[e2].title', before: 'Old Two', after: 'New', action: 'update' },
    ])
  })

  it('emits no diffs for ids the batch read did not return', async () => {
    mockFindByIds.mockResolvedValue([makeEntry('e1')])

    const diffs = await computeDiff(ctx, 'bulkUpdate', { entryIds: ['e1', 'missing'], updates: { status: 'published' } })

    expect(diffs.map((d: { field: string }) => d.field)).toEqual(['[e1].status'])
  })

  it('preserves duplicate ids as repeated diff groups', async () => {
    mockFindByIds.mockResolvedValue([makeEntry('e1')])

    const diffs = await computeDiff(ctx, 'bulkUpdate', { entryIds: ['e1', 'e1'], updates: { status: 'published' } })

    expect(diffs.map((d: { field: string }) => d.field)).toEqual(['[e1].status', '[e1].status'])
  })
})
