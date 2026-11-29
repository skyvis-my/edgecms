import { describe, expect, it } from 'bun:test'
import { drizzle } from 'drizzle-orm/sqlite-proxy'
import type { Database } from '@/database/db'
const { relationsRepository } = await import(`./relations.repository?bypass=${Date.now()}`)

/**
 * sqlite-proxy driver returning relations per source. Column order matches
 * the relations table: id, sourceEntryId, targetEntryId, sourceCollectionId,
 * targetCollectionId, relationType, fieldName, sortOrder, tenantId,
 * createdAt, updatedAt.
 */
function makeDb(rowsForSource: (sourceId: string) => number) {
  const captured: Array<{ sql: string; params: unknown[] }> = []
  const db = drizzle(async (sql, params) => {
    captured.push({ sql, params })
    const sourceId = String(params[0])
    const count = rowsForSource(sourceId)
    const rows = Array.from({ length: count }, (_, i) => [
      `rel-${sourceId}-${i}`,
      sourceId,
      `target-${sourceId}-${i}`,
      'c1',
      'c2',
      'one-to-many',
      'tags',
      i,
      't1',
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
    ])
    return { rows }
  })
  return { db: db as unknown as Database, captured }
}

describe('relationsRepository.findBySourceEntries populate truncation', () => {
  it('returns relations for ALL sources in a 100-entry batch (no shared-limit starvation)', async () => {
    const sources = Array.from({ length: 100 }, (_, i) => `e${i}`)
    // First source is relation-heavy; a shared LIMIT 100 would drop everyone else.
    const { db, captured } = makeDb((sourceId) => (sourceId === 'e0' ? 100 : 2))

    const rows = await relationsRepository.findBySourceEntries(db, sources, undefined, 't1')

    const bySource = new Map<string, number>()
    for (const row of rows) {
      bySource.set(row.sourceEntryId, (bySource.get(row.sourceEntryId) ?? 0) + 1)
    }
    expect(bySource.size).toBe(100)
    for (const source of sources) {
      expect(bySource.get(source)).toBe(source === 'e0' ? 100 : 2)
    }
    // Bounded: one query per source, each capped at 100 rows.
    expect(captured.length).toBe(100)
    for (const query of captured) {
      expect(query.sql).toMatch(/limit/i)
      expect(query.params).toContain(100)
      expect(query.params).toContain('t1')
    }
  })

  it('keeps per-source sortOrder and applies field filters', async () => {
    const { db, captured } = makeDb(() => 3)
    const rows = await relationsRepository.findBySourceEntries(db, ['e1', 'e2'], ['tags'], 't1')
    expect(rows.length).toBe(6)
    expect(
      rows
        .filter((r: { sourceEntryId: string }) => r.sourceEntryId === 'e1')
        .map((r: { sortOrder: number }) => r.sortOrder)
    ).toEqual([0, 1, 2])
    for (const query of captured) {
      expect(query.params).toContain('tags')
    }
  })

  it('returns empty for an empty source list without querying', async () => {
    const { db, captured } = makeDb(() => 1)
    const rows = await relationsRepository.findBySourceEntries(db, [], undefined, 't1')
    expect(rows).toEqual([])
    expect(captured.length).toBe(0)
  })
})