/**
 * ROUND 4 / LANE r4f3-asset-lifecycle — DEFECT 2
 *
 * GC reclamation evidence was destroyed twice over:
 *   - `markFailedByKey` retried on a FIXED 5-minute delay and gave up after
 *     R2_GC_MAX_ATTEMPTS=5, so a ~25 minute outage terminally abandoned every
 *     queued key (the asset-GC cron runs every 15 minutes);
 *   - `pruneTerminalRows` deleted 'abandoned' rows after 24h, removing the only
 *     remaining record of an R2 object that was never reclaimed. 'abandoned'
 *     means "still owed", not "history".
 *
 * Pinned invariants:
 *   a) retry backoff grows and is capped, so the attempt ceiling costs hours
 *      instead of minutes;
 *   b) 'sent' rows are still pruned (the ledger stays bounded) but 'abandoned'
 *      rows survive pruning indefinitely;
 *   c) abandoning a key is observable (log event + counter).
 *
 * Runs on the REAL SQLite D1 harness so the assertions are row state.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { getMetric } from '@/observability/metrics'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { r2GcRepository, sweepR2GcOutbox } from '../../assets/r2-gc.repository'

const T1 = 'tenant-acme'
const KEY = 'tenants/acme/assets/a1/original/photo.jpg'
/** Past the 24h 'sent' retention window: age is not what protects the row. */
const AGED_MS = 30 * 60 * 60 * 1000

let harness: RealD1Harness
let db: Database

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
})

afterEach(() => harness?.close())

type LedgerRow = {
  id: string
  object_key: string
  status: string
  attempts: number
  next_attempt_at: string | null
  created_at: string
}

async function ledger(): Promise<LedgerRow[]> {
  const r = await harness.execute(
    'SELECT id, object_key, status, attempts, next_attempt_at, created_at FROM r2_gc_outbox ORDER BY tenant_id'
  )
  return r.rows.map((row) => ({
    id: String(row[0]),
    object_key: String(row[1]),
    status: String(row[2]),
    attempts: Number(row[3]),
    next_attempt_at: row[4] == null ? null : String(row[4]),
    created_at: String(row[5]),
  }))
}

async function backdate(rowId: string, ms: number): Promise<void> {
  await harness.execute('UPDATE r2_gc_outbox SET created_at = ? WHERE id = ?', [
    new Date(Date.now() - ms).toISOString(),
    rowId,
  ])
}

describe('r2_gc retry backoff is exponential and capped', () => {
  it('grows the delay between attempts instead of a fixed 5 minutes', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [KEY])

    const delays: number[] = []
    for (let attempt = 0; attempt < 4; attempt++) {
      await r2GcRepository.markFailedByKey(db, KEY, T1)
      const [row] = await ledger()
      expect(row?.next_attempt_at).not.toBeNull()
      delays.push(new Date(row!.next_attempt_at as string).getTime() - Date.now())
    }

    // Each retry waits strictly longer than the previous one.
    for (let i = 1; i < delays.length; i++) {
      expect(delays[i]).toBeGreaterThan(delays[i - 1]!)
    }
    // A 4-failure run must already outlive the fixed-delay outage window
    // (5+5+5+5 = 20 minutes) that used to abandon everything.
    expect(delays.reduce((sum, d) => sum + d, 0)).toBeGreaterThan(60 * 60 * 1000)
  })

  it('caps the backoff at a sane maximum', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [KEY])
    const cap = (
      (await import('../../assets/r2-gc.repository')) as unknown as {
        R2_GC_MAX_RETRY_DELAY_MS?: number
      }
    ).R2_GC_MAX_RETRY_DELAY_MS
    expect(typeof cap).toBe('number')

    for (let attempt = 0; attempt < 3; attempt++) {
      await r2GcRepository.markFailedByKey(db, KEY, T1)
      const [row] = await ledger()
      const delay = new Date(row!.next_attempt_at as string).getTime() - Date.now()
      expect(delay).toBeLessThanOrEqual(cap! + 5_000)
    }
  })
})

describe('r2_gc abandoned rows are evidence and are never pruned', () => {
  it('keeps an aged abandoned row while pruning an aged sent row', async () => {
    const leakedKey = 'tenants/acme/assets/leaked/original/photo.jpg'
    await r2GcRepository.enqueueKeys(db, T1, [KEY, leakedKey])
    await r2GcRepository.markSentByKey(db, KEY, T1)
    for (let attempt = 0; attempt < 5; attempt++) {
      await r2GcRepository.markFailedByKey(db, leakedKey, T1)
    }
    for (const row of await ledger()) await backdate(row.id, AGED_MS)

    const before = await ledger()
    expect(before.find((row) => row.object_key === leakedKey)?.status).toBe('abandoned')
    expect(before.filter((row) => row.status === 'abandoned')).toHaveLength(1)
    expect(before.filter((row) => row.status === 'sent')).toHaveLength(1)

    const pruned = await r2GcRepository.pruneTerminalRows(db)

    // Only the completed delete becomes history; the owed delete stays visible.
    expect(pruned).toBe(1)
    const after = await ledger()
    expect(after).toHaveLength(1)
    expect(after[0]?.status).toBe('abandoned')
    expect(after[0]?.next_attempt_at).toBeNull()
  })

  it('the sweep leaves abandoned rows in the ledger however old they are', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [KEY])
    for (let attempt = 0; attempt < 5; attempt++) {
      await r2GcRepository.markFailedByKey(db, KEY, T1)
    }
    for (const row of await ledger()) await backdate(row.id, AGED_MS)

    const result = await sweepR2GcOutbox(
      db,
      { delete: vi.fn(async () => undefined) } as unknown as Pick<R2Bucket, 'delete'>,
      { tenantId: T1 }
    )

    expect(result).toEqual({ deleted: 0, failed: 0 })
    const after = await ledger()
    expect(after).toHaveLength(1)
    expect(after[0]?.status).toBe('abandoned')
  })
})

describe('r2_gc abandonment is observable', () => {
  it('counts the abandoned key so a leak can be alerted on', async () => {
    await r2GcRepository.enqueueKeys(db, T1, [KEY])
    const labels = { reason: 'attempt_ceiling' }
    const before = getMetric('r2_gc_abandoned_total', labels)

    for (let attempt = 0; attempt < 5; attempt++) {
      await r2GcRepository.markFailedByKey(db, KEY, T1)
    }

    expect(getMetric('r2_gc_abandoned_total', labels)).toBeGreaterThan(before)
  })
})
