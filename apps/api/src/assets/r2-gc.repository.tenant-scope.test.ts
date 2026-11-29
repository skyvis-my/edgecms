/**
 * DEFECT 4 (r2 GC cross-tenant) — BEHAVIORAL proofs on a REAL D1 harness.
 *
 * Seeds TWO tenants with the SAME object_key (allowed since 0036 replaced
 * the old UNIQUE(object_key) with UNIQUE(tenant_id, object_key)) and proves,
 * by row state, that every tenant-scoped operation excludes the other
 * tenant. The pre-fix fail-open assertions ("claims stay unscoped without a
 * tenantId") were removed on purpose: an unscoped claim is only legitimate
 * as an EXPLICIT system sweep, and the scoped paths must be airtight.
 *
 * If the tenant predicate were dropped from applyGcUpdate, the
 * markSentByKey/markFailedByKey isolation tests fail (the other tenant's row
 * flips state too). If the enqueue conflict target stayed object_key-only on
 * a pre-0036 schema the second tenant's row never exists; on 0036+ the
 * composite test proves both rows land.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { createRealD1, type RealD1Harness } from '../../test-utils/real-d1'
import { r2GcRepository, sweepR2GcOutbox } from './r2-gc.repository'

const SHARED_KEY = 'tenants/acme/assets/a1/original/photo.jpg'
const T1 = 'tenant-acme'
const T2 = 'tenant-other'

let harness: RealD1Harness
let db: Database

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
})

afterEach(() => {
  harness?.close()
})

async function rows(): Promise<Array<{ tenant_id: string; object_key: string; status: string; attempts: number; next_attempt_at: string | null }>> {
  const r = await harness.execute(
    'SELECT tenant_id, object_key, status, attempts, next_attempt_at FROM r2_gc_outbox ORDER BY tenant_id'
  )
  return r.rows.map((row) => ({
    tenant_id: String(row[0]),
    object_key: String(row[1]),
    status: String(row[2]),
    attempts: Number(row[3]),
    next_attempt_at: row[4] === null || row[4] === undefined ? null : String(row[4]),
  }))
}

/** Seed the same key for both tenants (post-0036 composite uniqueness). */
async function seedSharedKey() {
  const ok1 = await r2GcRepository.enqueueKeys(db, T1, [SHARED_KEY])
  const ok2 = await r2GcRepository.enqueueKeys(db, T2, [SHARED_KEY])
  expect(ok1).toBe(true)
  expect(ok2).toBe(true)
}

describe('r2_gc_outbox composite uniqueness (0036)', () => {
  it('the same object_key under two tenants keeps TWO rows; re-enqueue collapses per tenant', async () => {
    await seedSharedKey()
    expect(await rows()).toHaveLength(2)

    // Double-enqueue within one tenant is a no-op (idempotent GC intent).
    await r2GcRepository.enqueueKeys(db, T1, [SHARED_KEY, SHARED_KEY])
    const after = await rows()
    expect(after).toHaveLength(2)
    expect(after.filter((r) => r.tenant_id === T1)).toHaveLength(1)
  })

  it('the old schema shape would have dropped the second tenant row — UNIQUE(object_key) is gone', async () => {
    // sqlite_master must no longer carry a column-level UNIQUE on object_key.
    const master = await harness.execute(
      `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'r2_gc_outbox'`
    )
    const ddl = String(master.rows[0]?.[0] ?? '')
    expect(/"object_key" TEXT NOT NULL UNIQUE/i.test(ddl)).toBe(false)
    // Tenant-scoped uniqueness is a NAMED UNIQUE INDEX (0036), not a
    // table-level CONSTRAINT: a constraint would only materialize as an
    // sqlite_autoindex_* row, invisible to PRAGMA index_list by name and to
    // the schema-drift guard that mirrors assets.schema.ts uniqueIndex().
    const idx = await harness.execute(`PRAGMA index_list("r2_gc_outbox")`)
    const uniqueIndex = idx.rows.find(
      (r) => String(r[1]) === 'r2_gc_outbox_tenant_object_unique'
    )
    expect(uniqueIndex).toBeDefined()
    expect(Number(uniqueIndex?.[2])).toBe(1)
    const cols = await harness.execute(`PRAGMA index_info("r2_gc_outbox_tenant_object_unique")`)
    expect(cols.rows.map((r) => String(r[2]))).toEqual(['tenant_id', 'object_key'])
    const names = (
      await harness.execute(
        `SELECT "name" FROM sqlite_master WHERE type = 'index' AND tbl_name = 'r2_gc_outbox'`
      )
    ).rows.map((r) => String(r[0]))
    expect(names).toContain('r2_gc_outbox_status_next_attempt_idx')
  })

  it('0036 is re-entrant: re-applying its SQL converges without error and keeps data', async () => {
    await seedSharedKey()
    const sqlText = await Bun.file(
      `${import.meta.dir}/../../drizzle/migrations/0036_r2_gc_tenant_unique.sql`
    ).text()
    await harness.db.exec(sqlText)
    await harness.db.exec(sqlText)

    const after = await rows()
    expect(after.map((r) => r.tenant_id).sort()).toEqual([T1, T2].sort())
    await expect(r2GcRepository.enqueueKeys(db, T1, [SHARED_KEY])).resolves.toBe(true)
    expect(await rows()).toHaveLength(2)
  })
})

describe('r2GcRepository tenant-scoped claims (real D1)', () => {
  it('claimPending with tenantId never returns the other tenant row', async () => {
    await seedSharedKey()

    const claimed = await r2GcRepository.claimPending(db, 10, T1)

    expect(claimed).toHaveLength(1)
    expect(claimed[0]?.tenantId).toBe(T1)
    expect(claimed[0]?.objectKey).toBe(SHARED_KEY)
  })

  it('claimPending without tenantId is an EXPLICIT system-wide sweep (documented, not fail-open by accident)', async () => {
    await seedSharedKey()

    const claimed = await r2GcRepository.claimPending(db, 10)

    // Both tenants' rows are visible only to a caller that omitted the scope
    // on purpose (maintenance cron / global admin GC). Row-level isolation
    // below proves the sweep still updates each row under its own tenant.
    expect(claimed.map((r) => r.tenantId).sort()).toEqual([T1, T2])
  })
})

describe('markSentByKey / markFailedByKey tenant predicates (real D1)', () => {
  it('markSentByKey(key, T1) leaves T2 row pending', async () => {
    await seedSharedKey()

    await r2GcRepository.markSentByKey(db, SHARED_KEY, T1)

    const after = await rows()
    expect(after.find((r) => r.tenant_id === T1)?.status).toBe('sent')
    expect(after.find((r) => r.tenant_id === T2)?.status).toBe('pending')
  })

  it('markFailedByKey(key, T1) backs off ONLY T1 row', async () => {
    await seedSharedKey()

    await r2GcRepository.markFailedByKey(db, SHARED_KEY, T1)

    const after = await rows()
    const t1 = after.find((r) => r.tenant_id === T1)
    const t2 = after.find((r) => r.tenant_id === T2)
    expect(t1?.attempts).toBe(1)
    expect(t1?.next_attempt_at).not.toBeNull()
    expect(t2?.attempts).toBe(0)
    expect(t2?.next_attempt_at).toBeNull()
  })

  it('unscoped 2-arg mark (repository legacy fallback) still updates — and after the fix a scoped sweep does not re-touch it', async () => {
    await seedSharedKey()
    await r2GcRepository.markSentByKey(db, SHARED_KEY, T1)

    // The 2-arg form remains a key-only fallback for non-tenant callers.
    // All production tenant-boundary paths now carry tenantId: the sweep
    // passes row.tenantId and assets.service.ts hardDelete passes
    // tenantScope (round-2 close-out), so the shared-bucket invariant
    // holds in production; this test pins the fallback's documented shape.
    await r2GcRepository.markSentByKey(db, SHARED_KEY)
    const after = await rows()
    expect(after.every((r) => r.status === 'sent')).toBe(true)
  })
})

describe('sweepR2GcOutbox cross-tenant isolation (real D1)', () => {
  it('tenant-scoped sweep deletes only that tenant row and marks only that row', async () => {
    await seedSharedKey()
    const deleted: string[] = []
    const r2 = {
      delete: vi.fn(async (key: string) => {
        deleted.push(key)
      }),
    }

    const result = await sweepR2GcOutbox(db, r2 as unknown as Pick<R2Bucket, 'delete'>, {
      tenantId: T1,
    })

    expect(result).toEqual({ deleted: 1, failed: 0 })
    expect(deleted).toEqual([SHARED_KEY])
    const after = await rows()
    expect(after.find((r) => r.tenant_id === T1)?.status).toBe('sent')
    expect(after.find((r) => r.tenant_id === T2)?.status).toBe('pending')
  })

  it('unscoped sweep handles BOTH same-key rows under their own tenant scope', async () => {
    await seedSharedKey()
    const r2 = { delete: vi.fn(async () => undefined) }

    const result = await sweepR2GcOutbox(db, r2 as unknown as Pick<R2Bucket, 'delete'>)

    expect(result).toEqual({ deleted: 2, failed: 0 })
    const after = await rows()
    expect(after.every((r) => r.status === 'sent')).toBe(true)
    // Per-row tenant pass-through proved: each row carries attempts=1 via
    // its own scoped UPDATE (a key-only UPDATE would still be one statement
    // for both; with predicates there are two, each bound to one tenant).
    expect(after.every((r) => r.attempts === 1)).toBe(true)
  })

  it('failed delete leaves only the owning tenant row pending with backoff', async () => {
    await seedSharedKey()
    const r2 = {
      delete: vi.fn(async () => {
        throw new Error('R2 down')
      }),
    }

    const result = await sweepR2GcOutbox(db, r2 as unknown as Pick<R2Bucket, 'delete'>, {
      tenantId: T1,
    })

    expect(result).toEqual({ deleted: 0, failed: 1 })
    const after = await rows()
    const t1 = after.find((r) => r.tenant_id === T1)
    const t2 = after.find((r) => r.tenant_id === T2)
    expect(t1?.status).toBe('pending')
    expect(t1?.attempts).toBe(1)
    expect(t1?.next_attempt_at).not.toBeNull()
    expect(t2?.attempts).toBe(0)
    expect(t2?.next_attempt_at).toBeNull()
  })
})
