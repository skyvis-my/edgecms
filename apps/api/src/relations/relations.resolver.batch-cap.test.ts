import { beforeEach, describe, expect, it, vi } from 'bun:test'

vi.mock('@/entries/entries.repository', () => ({
  entriesRepository: { findByIds: vi.fn() },
  ENTRY_BATCH_MAX_IDS: 100,
}))
vi.mock('./relations.repository', () => ({
  relationsRepository: { findBySourceEntries: vi.fn() },
}))

const { relationsResolver } = await import('./relations.resolver')
const { entriesRepository } = await import('@/entries/entries.repository')
const { relationsRepository } = await import('./relations.repository')

const findByIds = entriesRepository.findByIds as unknown as ReturnType<typeof vi.fn>
const findBySourceEntries = relationsRepository.findBySourceEntries as unknown as ReturnType<
  typeof vi.fn
>

/** Mirrors the real repository guard: entries.repository.ts caps one batch at 100 ids. */
function repositoryThatCapsAt(max: number) {
  return vi.fn(async (_db: unknown, ids: string[]) => {
    if (ids.length > max) throw new Error('Maximum 100 IDs per batch request')
    return ids.map((id) => ({ id, collectionId: 'c1', slug: id, status: 'published', data: {} }))
  })
}

function entryRow(id: string) {
  return {
    id,
    tenantId: 't1',
    collectionId: 'c1',
    slug: id,
    status: 'published',
    data: {},
    version: 1,
    publishAt: null,
    unpublishAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

function relationRow(sourceEntryId: string, targetEntryId: string) {
  return {
    id: `${sourceEntryId}->${targetEntryId}`,
    sourceEntryId,
    targetEntryId,
    fieldName: 'related',
    createdAt: '2026-01-01T00:00:00.000Z',
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  findByIds.mockImplementation(repositoryThatCapsAt(100))
})

describe('relation target fetching respects the batch cap (defect: >100 related entries)', () => {
  it('populates every target when a page links more entries than one batch allows', async () => {
    const sources = ['e1', 'e2', 'e3'].map(entryRow)
    // 40 distinct targets per source, no overlap => 120 unique ids in one fetch.
    const relations = sources.flatMap((source) =>
      Array.from({ length: 40 }, (_, i) => relationRow(source.id, `${source.id}-t${i}`))
    )
    findBySourceEntries.mockResolvedValue(relations)

    const populated = await relationsResolver.populateMany(
      vi.fn() as unknown as Parameters<typeof relationsResolver.populateMany>[0],
      sources,
      ['related'],
      1,
      1,
      new Set<string>(),
      'global'
    )

    expect(populated).toHaveLength(3)
    for (const entry of populated) {
      const related = entry.data.related as Array<{ id: string }>
      expect(related).toHaveLength(40)
      expect(related[0]).toBeDefined()
      expect(related.map((r) => r.id)).toHaveLength(40)
    }
  })

  it('never asks the repository for more ids than one batch allows', async () => {
    const sources = Array.from({ length: 6 }, (_, i) => entryRow(`e${i}`))
    findBySourceEntries.mockResolvedValue(
      sources.flatMap((source) =>
        Array.from({ length: 25 }, (_, i) => relationRow(source.id, `${source.id}-t${i}`))
      )
    )

    await relationsResolver.populateMany(
      vi.fn() as unknown as Parameters<typeof relationsResolver.populateMany>[0],
      sources,
      ['related'],
      1,
      1,
      new Set<string>(),
      'global'
    )

    expect(findByIds).toHaveBeenCalled()
    const largestCall = Math.max(
      ...findByIds.mock.calls.map((call) => (call[1] as string[]).length)
    )
    expect(largestCall).toBeLessThanOrEqual(100)
  })
})
