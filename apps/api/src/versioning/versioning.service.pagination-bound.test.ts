/**
 * Round-4 limits lane (b1) — versioning.listVersions.
 *
 * `Math.min(100, Math.max(1, options.limit ?? 20))` bounds the top edge and the
 * bottom edge, but `Math.max(1, NaN)` is NaN, so a NaN limit defeats the whole
 * expression and drizzle-orm 0.45.4 emits no `limit` clause. The route at
 * versioning.controller.ts parses `?limit=` with Number.parseInt, which yields
 * NaN for `?limit=abc`, and `page` goes NaN the same way, so `(page - 1) * perPage`
 * yields a NaN OFFSET as well.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'

vi.mock('./versioning.repository', () => ({
  versioningRepository: {
    findEntryById: vi.fn(async () => ({ id: 'e1', collectionId: 'c1', slug: 'post', version: 3 })),
    findVersions: vi.fn(async () => []),
    findVersionById: vi.fn(),
    createVersion: vi.fn(),
    updateEntry: vi.fn(),
    updateWithExpectedVersion: vi.fn(),
  },
}))
vi.mock('@/commands/commands.repository', () => ({
  commandsRepository: { insertChangeLogEntries: vi.fn().mockResolvedValue(undefined) },
}))
vi.mock('@/commands/deferred-work', () => ({ scheduleDeferredWork: vi.fn() }))
vi.mock('./retention.service', () => ({
  retentionService: { enforceRetention: vi.fn().mockResolvedValue({ deleted: 0, kept: 0, reason: '' }) },
}))

const { versioningService } = await import(`./versioning.service?bypass=${Date.now()}`)
import { createDb, type Database } from '@/database/db'
import { collections, entries, entryVersions } from '@/database/schema'
import { createRealD1, type RealD1Harness } from '../../test-utils/real-d1'

const SEEDED = 150

let harness: RealD1Harness
let db: Database

beforeEach(async () => {
  vi.clearAllMocks()
  harness = await createRealD1()
  db = createDb(harness.db)
  const NOW = '2026-01-01T00:00:00.000Z'
  // entry_versions.entry_id has a FK into entries, which has a FK into collections.
  await db.insert(collections).values({
    id: 'c1',
    tenantId: 't1',
    name: 'Posts',
    slug: 'posts',
    fields: [],
    supportedLocales: ['en'],
    createdAt: NOW,
    updatedAt: NOW,
  })
  await db.insert(entries).values({
    id: 'e1',
    collectionId: 'c1',
    slug: 'post-e1',
    status: 'draft',
    data: { title: 'current' },
    version: SEEDED,
    tenantId: 't1',
    createdAt: NOW,
    updatedAt: NOW,
  })
  await db.insert(entryVersions).values(
    Array.from({ length: SEEDED }, (_, i) => ({
      id: `v-${i}`,
      entryId: 'e1',
      tenantId: 't1',
      version: i + 1,
      // The optimized SQL path projects this blob column out; the unbounded path
      // would drag every copy into the isolate.
      data: { title: `rev ${i}`, body: 'x'.repeat(64) },
      createdBy: 'u1',
      createdAt: new Date(2026, 0, 1, 0, 0, i).toISOString(),
    }))
  )
})

afterEach(() => {
  harness?.close()
})

async function listVersions(options: { page?: number; limit?: number }) {
  const result = await versioningService.listVersions(db, 'e1', options, 't1')
  if (!result.success) throw new Error(`listVersions failed: ${JSON.stringify(result.error)}`)
  return result.data
}

describe('versioningService.listVersions pagination bound', () => {
  it('returns a real page for a well-formed request', async () => {
    const data = await listVersions({ page: 2, limit: 20 })
    expect(data.total).toBe(SEEDED)
    expect(data.versions).toHaveLength(20)
    expect(data.page).toBe(2)
    expect(data.perPage).toBe(20)
  })

  it('caps a NaN limit instead of returning every version', async () => {
    const data = await listVersions({ limit: Number.NaN })
    expect(data.versions.length).toBeGreaterThan(0)
    expect(data.versions.length).toBeLessThanOrEqual(100)
  })

  it('caps a negative limit at 1 row minimum, never the whole history', async () => {
    const data = await listVersions({ limit: -1 })
    expect(data.versions.length).toBeLessThanOrEqual(100)
    expect(data.perPage).toBeGreaterThanOrEqual(1)
  })

  it('caps a non-finite limit', async () => {
    const data = await listVersions({ limit: Number.POSITIVE_INFINITY })
    expect(data.versions.length).toBeLessThanOrEqual(100)
    expect(Number.isFinite(data.perPage)).toBe(true)
  })

  it('never reports a NaN page/perPage in the response envelope', async () => {
    for (const options of [{ limit: Number.NaN }, { page: Number.NaN }, { page: Number.NaN, limit: Number.NaN }] as const) {
      const data = await listVersions(options)
      expect(Number.isFinite(data.page)).toBe(true)
      expect(Number.isFinite(data.perPage)).toBe(true)
      expect(data.page).toBeGreaterThanOrEqual(1)
      expect(data.perPage).toBeGreaterThanOrEqual(1)
      expect(data.perPage).toBeLessThanOrEqual(100)
    }
  })

  it('does not skip or fabricate rows for a NaN or negative page', async () => {
    for (const page of [Number.NaN, 0, -5]) {
      const data = await listVersions({ page, limit: 20 })
      expect(data.versions).toHaveLength(20)
      expect(data.page).toBeGreaterThanOrEqual(1)
    }
  })

  it('keeps the page window inside 10000 rows', async () => {
    const data = await listVersions({ page: 1e9, limit: 100 })
    expect(data.page * data.perPage).toBeLessThanOrEqual(10000)
  })
})
