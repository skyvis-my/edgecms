/**
 * DEFECT 2 regression: retention's "never delete the current version" guard must
 * fail CLOSED.
 *
 * Both guards in retention.service.ts computed the current row with
 * `allVersions.find((v) => v.version === entry.version)` and then filtered with
 * `v.id !== currentRow?.id`. When the lookup misses, `undefined !== v.id` is true
 * for EVERY row, so the entry's entire history — including its newest snapshot —
 * becomes prunable. That miss is reachable in production because a D1 batch is not
 * guaranteed atomic (the comment in entries.service.ts concedes it): the entry
 * update can be applied while the snapshot insert is rejected, leaving
 * entry.version ahead of every version row.
 *
 * Run against the real-SQL D1 harness (apps/api/test-utils/real-d1.ts, actual
 * migrations) so deletion is a real DELETE and survival is read back from SQLite.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { eq } from 'drizzle-orm'
import { createDb, type Database } from '@/database/db'
import { collections, entries, entryVersions } from '@/database/schema'
import { logger } from '@/observability/logger'
import { createRealD1, type RealD1Harness } from '../../test-utils/real-d1'
import { retentionService } from './retention.service'

const TENANT = 't1'
const DAY = 24 * 60 * 60 * 1000

let harness: RealD1Harness
let db: Database

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  await db.insert(collections).values({
    id: 'c1',
    tenantId: TENANT,
    name: 'Posts',
    slug: 'posts',
    fields: [],
    supportedLocales: ['en'],
    createdAt: '2026-01-01',
    updatedAt: '2026-01-01',
  })
})

afterEach(() => {
  harness?.close()
  vi.restoreAllMocks()
})

async function seedEntry(id: string, version: number) {
  await db.insert(entries).values({
    id,
    collectionId: 'c1',
    slug: `${id}-slug`,
    status: 'draft',
    data: { title: id },
    version,
    createdAt: '2026-01-01',
    updatedAt: '2026-01-01',
    tenantId: TENANT,
  })
}

async function seedSnapshots(entryId: string, rows: Array<{ version: number; ageDays: number }>) {
  const now = Date.now()
  for (const row of rows) {
    await db.insert(entryVersions).values({
      id: `${entryId}-v${row.version}`,
      entryId,
      tenantId: TENANT,
      version: row.version,
      data: { title: `${entryId}@${row.version}` },
      createdBy: null,
      createdAt: new Date(now - row.ageDays * DAY).toISOString(),
    })
  }
}

async function snapshotVersions(entryId: string) {
  const rows = await db
    .select({ version: entryVersions.version })
    .from(entryVersions)
    .where(eq(entryVersions.entryId, entryId))
  return rows.map((r) => r.version).sort((a, b) => a - b)
}

describe('enforceRetention with no version row matching entry.version', () => {
  it('keeps the newest history instead of pruning the whole entry (time policy)', async () => {
    // entry.version 5 but snapshots stop at 3: the partial-batch state.
    await seedEntry('e1', 5)
    await seedSnapshots('e1', [
      { version: 1, ageDays: 200 },
      { version: 2, ageDays: 200 },
      { version: 3, ageDays: 200 },
    ])

    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
    const result = await retentionService.enforceRetention(db, 'e1', { maxAgeDays: 90 }, TENANT)
    expect(result.deleted).toBeLessThan(3)

    const survivors = await snapshotVersions('e1')
    // The newest snapshot must survive: losing it is silent, permanent version loss.
    expect(survivors).toContain(3)
    // The condition is observable.
    expect(warn).toHaveBeenCalled()
    expect(warn.mock.calls.some((call) => String(call[0]).includes('retention'))).toBe(true)
  })

  it('keeps the newest history under the keep-N policy too', async () => {
    // entry.version 60, snapshots 1..59 (no row at 60) and keep only 5.
    await seedEntry('e60', 60)
    await seedSnapshots(
      'e60',
      Array.from({ length: 59 }, (_, i) => ({ version: i + 1, ageDays: 1 }))
    )

    await retentionService.enforceRetention(db, 'e60', { maxVersions: 5, maxAgeDays: 90 }, TENANT)

    const survivors = await snapshotVersions('e60')
    expect(survivors).toContain(59)
    expect(survivors.length).toBeGreaterThan(0)
  })

  it('still prunes old history normally when the current row exists (no blanket disable)', async () => {
    await seedEntry('e7', 3)
    await seedSnapshots('e7', [
      { version: 1, ageDays: 200 },
      { version: 2, ageDays: 200 },
      { version: 3, ageDays: 200 },
    ])

    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
    const result = await retentionService.enforceRetention(db, 'e7', { maxAgeDays: 90 }, TENANT)

    expect(result.deleted).toBe(2)
    expect(await snapshotVersions('e7')).toEqual([3])
    expect(warn).not.toHaveBeenCalled()
  })
})

describe('enforceRetention scans the whole history by keyset (W4-03)', () => {
  it('prunes versions past the first metadata page', async () => {
    await seedEntry('e600', 600)
    await seedSnapshots(
      'e600',
      Array.from({ length: 600 }, (_, i) => ({ version: i + 1, ageDays: 0 }))
    )

    const result = await retentionService.enforceRetention(
      db,
      'e600',
      { maxVersions: 50, maxAgeDays: 90 },
      TENANT
    )

    expect(result.deleted).toBe(549)
    expect(result.kept).toBe(51)
    const remaining = await snapshotVersions('e600')
    expect(remaining).toHaveLength(51)
    expect(remaining).toContain(600)
  })
})

describe('previewRetention with no version row matching entry.version', () => {
  it('never lists the newest history as prunable', async () => {
    await seedEntry('e8', 5)
    await seedSnapshots('e8', [
      { version: 1, ageDays: 200 },
      { version: 2, ageDays: 200 },
      { version: 3, ageDays: 200 },
    ])

    const { toDelete, toKeep } = await retentionService.previewRetention(
      db,
      'e8',
      { maxAgeDays: 90 },
      TENANT
    )
    expect(toKeep.map((v) => v.version)).toContain(3)
    expect(toDelete.map((v) => v.version)).not.toContain(3)
    // Nothing was actually deleted by a preview.
    expect(await snapshotVersions('e8')).toEqual([1, 2, 3])
  })
})
