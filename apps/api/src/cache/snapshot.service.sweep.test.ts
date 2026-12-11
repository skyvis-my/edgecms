import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'
import { createDb, type Database } from '@/database/db'
import { cacheTags } from '@/database/schema'
import { createRealD1, type RealD1Harness } from '../../test-utils/real-d1'
import {
  CACHE_TAG_SWEEP_CHUNK_SIZE,
  snapshotService,
  sweepCacheTags,
} from './snapshot.service'

/**
 * DEFECTS 2 + 3 against the REAL migrated database (apps/api/drizzle/migrations
 * applied by the real-d1 harness, including the new 0035 index file — the
 * harness is the parse proof for that migration).
 */
let harness: RealD1Harness
let db: Database

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
})

afterEach(() => {
  harness?.close()
})

async function countRows(): Promise<number> {
  const result = await harness.execute('SELECT COUNT(*) FROM "cache_tags"')
  return Number(result.rows[0]?.[0] ?? 0)
}

async function allRows() {
  return db.select().from(cacheTags)
}

describe('cache_tags created_at index (migration 0035)', () => {
  it('exists in the migrated database', async () => {
    const result = await harness.execute(
      "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'cache_tags'"
    )
    const names = result.rows.map((row) => String(row[0]))
    expect(names).toContain('cache_tags_created_at_idx')
    const definition = result.rows.find((row) => row[0] === 'cache_tags_created_at_idx')?.[1]
    expect(String(definition)).toContain('"createdAt"')
  })

  it('is used by the sweep age prune (no full scan)', async () => {
    const plan = await harness.execute(
      "EXPLAIN QUERY PLAN SELECT \"id\" FROM \"cache_tags\" WHERE \"createdAt\" < '2026-01-01' ORDER BY \"createdAt\" ASC LIMIT 200"
    )
    const text = plan.rows.map((row) => String(row[row.length - 1])).join(' | ')
    expect(text).toContain('cache_tags_created_at_idx')
  })

  it('is re-entrant: applying the migration twice does not fail', async () => {
    const sqlText = `CREATE INDEX IF NOT EXISTS "cache_tags_created_at_idx" ON "cache_tags" ("createdAt");`
    await harness.execute(sqlText)
    await harness.execute(sqlText)
    const result = await harness.execute(
      "SELECT count(*) FROM sqlite_master WHERE type = 'index' AND name = 'cache_tags_created_at_idx'"
    )
    expect(Number(result.rows[0]?.[0])).toBe(1)
  })
})

describe('storeCacheTags tenant scope (DEFECT 3)', () => {
  it('populates tenant_id for tenant-scoped base keys', async () => {
    await snapshotService.storeCacheTags(db, 't-acme:snapshot:posts:en:list:1:20:h', [
      'collection:c1',
      'locale:en',
    ])
    const rows = await db.select().from(cacheTags).where(eq(cacheTags.snapshotKey, 't-acme:snapshot:posts:en:list:1:20:h'))
    expect(rows.length).toBe(2)
    expect(rows.every((row) => row.tenantId === 't-acme')).toBe(true)
  })

  it('prefers an explicit tenantId over key derivation', async () => {
    await snapshotService.storeCacheTags(
      db,
      'acme:snapshot:posts:en:singleton',
      ['collection:c9'],
      { tenantId: 'tenant-uuid-1' }
    )
    const rows = await db.select().from(cacheTags)
    expect(rows[0]?.tenantId).toBe('tenant-uuid-1')
  })

  it('leaves genuinely unscoped rows NULL (global sentinel, legacy keys, versioned keys)', async () => {
    await snapshotService.storeCacheTags(db, 'global:snapshot:posts:en:list:1:20:h', [
      'collection:c1',
    ])
    await snapshotService.storeCacheTags(db, 'snapshot:posts:en:list:1:20:h', ['collection:c2'])
    await snapshotService.storeCacheTags(db, 't1:v3:snapshot:posts:en:list:1:20:h', [
      'collection:c3',
    ])
    await snapshotService.storeCacheTags(db, 'v3:snapshot:posts:en:list:1:20:h', ['collection:c4'])
    await snapshotService.storeCacheTags(db, 'weird-key-shape', ['collection:c5'])
    await snapshotService.storeCacheTags(db, 'acme:snapshot:posts:en:singleton', ['collection:c6'], {
      tenantId: 'global',
    })

    const rows = await db.select().from(cacheTags).orderBy(cacheTags.snapshotKey)
    expect(rows.length).toBe(6)
    expect(rows.map((row) => row.tenantId)).toEqual([null, null, null, null, null, null])
  })

  it('re-store keeps tenant scoping in place (insert-or-ignore, no orphans)', async () => {
    await snapshotService.storeCacheTags(db, 't-acme:snapshot:posts:en:list:1:20:h', [
      'collection:c1',
      'locale:en',
    ])
    await snapshotService.storeCacheTags(db, 't-acme:snapshot:posts:en:list:1:20:h', [
      'collection:c2',
    ])
    const rows = await db.select().from(cacheTags)
    expect(rows.length).toBe(3)
    expect(rows.map((row) => row.tag).sort()).toEqual(['collection:c1', 'collection:c2', 'locale:en'])
    expect(rows.every((row) => row.tenantId === 't-acme')).toBe(true)
  })
})

describe('sweepCacheTags bounds (DEFECT 2)', () => {
  const aged = new Date(Date.now() - 48 * 3600 * 1000).toISOString()
  const fresh = new Date().toISOString()

  async function seedAgedRows(count: number): Promise<void> {
    for (let i = 0; i < count; i += 250) {
      const batch = Array.from({ length: Math.min(250, count - i) }, (_, offset) => {
        const n = i + offset
        return {
          id: `aged-${String(n).padStart(5, '0')}`,
          tag: `collection:aged-${n}`,
          snapshotKey: `t1:snapshot:posts:en:list:1:20:h${n}`,
          createdAt: aged,
          tenantId: 't1',
        }
      })
      await db.insert(cacheTags).values(batch)
    }
  }

  it('deletes in LIMIT-ed chunks and stops at the per-run budget', async () => {
    await seedAgedRows(1000)
    expect(await countRows()).toBe(1000)

    const run1 = await sweepCacheTags(db, { maxDeletions: 250, chunkSize: 100 })
    expect(run1.deleted).toBe(250)
    expect(run1.agedDeleted).toBe(250)
    expect(run1.truncated).toBe(true)
    expect(await countRows()).toBe(750)

    // Chunked deletes: 250 rows through 100-row statements = 3 statements.
    const run2 = await sweepCacheTags(db, { maxDeletions: 5000, chunkSize: 100 })
    expect(run2.deleted).toBe(750)
    expect(run2.truncated).toBe(false)
    expect(await countRows()).toBe(0)
  })

  it('never exceeds the budget even when a single chunk would', async () => {
    await seedAgedRows(30)
    const result = await sweepCacheTags(db, { maxDeletions: 5, chunkSize: 200 })
    expect(result.deleted).toBe(5)
    expect(result.truncated).toBe(true)
    expect(await countRows()).toBe(25)
  })

  it('prunes legacy versioned rows and keeps fresh base-key rows', async () => {
    await db.insert(cacheTags).values([
      { id: 'l1', tag: 'collection:c1', snapshotKey: 'v1:snapshot:posts:en:list', createdAt: fresh },
      { id: 'l2', tag: 'collection:c1', snapshotKey: 't1:v3:snapshot:posts:en:list', createdAt: fresh },
      { id: 'a1', tag: 'collection:c2', snapshotKey: 't1:snapshot:pages:en:singleton', createdAt: aged },
      { id: 'k1', tag: 'collection:c3', snapshotKey: 't1:snapshot:posts:en:list:1:20:h', createdAt: fresh },
      // Slug containing ':v' is NOT a version prefix and must survive.
      { id: 'k2', tag: 'collection:c4', snapshotKey: 'global:snapshot:videos:en:list:1:20:h', createdAt: fresh },
    ])

    const result = await sweepCacheTags(db)
    expect(result.deleted).toBe(3)
    expect(result.agedDeleted).toBe(1)
    expect(result.legacyDeleted).toBe(2)
    expect(result.truncated).toBe(false)
    const remaining = (await allRows()).map((row) => row.id).sort()
    expect(remaining).toEqual(['k1', 'k2'])
  })

  it('caps the legacy candidate scan instead of materializing the whole table', async () => {
    // 400 near-miss rows (match LIKE '%:v%' but are valid base keys) sort
    // before the 2 real legacy rows, so an unbounded scan would read them all.
    for (let i = 0; i < 400; i += 200) {
      const batch = Array.from({ length: 200 }, (_, offset) => {
        const n = i + offset
        return {
          id: `m-${String(n).padStart(5, '0')}`,
          tag: `collection:m${n}`,
          snapshotKey: `global:snapshot:videos:en:list:1:20:h${n}`,
          createdAt: fresh,
        }
      })
      await db.insert(cacheTags).values(batch)
    }
    await db.insert(cacheTags).values([
      { id: 'z-legacy-1', tag: 'collection:z1', snapshotKey: 'v1:snapshot:videos:en:list', createdAt: fresh },
      { id: 'z-legacy-2', tag: 'collection:z2', snapshotKey: 't1:v2:snapshot:videos:en:list', createdAt: fresh },
    ])
    expect(await countRows()).toBe(402)

    // One 100-row scan batch: it only ever inspects 100 candidates and finds
    // no orphans there, so it reports truncation rather than scanning on.
    const capped = await sweepCacheTags(db, { scanBatchSize: 100, maxScanBatches: 1 })
    expect(capped.scanned).toBe(100)
    expect(capped.legacyDeleted).toBe(0)
    expect(capped.deleted).toBe(0)
    expect(capped.truncated).toBe(true)
    expect(await countRows()).toBe(402)

    // Default caps drain the legacy rows across bounded batches.
    const full = await sweepCacheTags(db)
    expect(full.legacyDeleted).toBe(2)
    const remaining = (await allRows()).map((row) => row.id)
    expect(remaining).not.toContain('z-legacy-1')
    expect(remaining).not.toContain('z-legacy-2')
    expect(remaining.length).toBe(400)
  })

  it('honours the 3600s age floor', async () => {
    const recent = new Date(Date.now() - 30 * 60 * 1000).toISOString()
    await db.insert(cacheTags).values(
      Array.from({ length: CACHE_TAG_SWEEP_CHUNK_SIZE + 5 }, (_, n) => ({
        id: `recent-${String(n).padStart(5, '0')}`,
        tag: `collection:recent-${n}`,
        snapshotKey: `t1:snapshot:posts:en:list:1:20:r${n}`,
        createdAt: recent,
        tenantId: 't1',
      }))
    )

    // maxAgeSeconds is floored at 3600s, so 30-minute-old rows are never swept
    // no matter how small the caller asks for.
    const result = await sweepCacheTags(db, { maxAgeSeconds: 1 })
    expect(result.agedDeleted).toBe(0)
    expect(result.deleted).toBe(0)
    expect(await countRows()).toBe(CACHE_TAG_SWEEP_CHUNK_SIZE + 5)
  })
})
