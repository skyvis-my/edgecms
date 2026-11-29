import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { createMockQueue } from '../../../test-utils/mock-env'
import { outboxRepository } from '@/webhooks/outbox.repository'
import {
  recordDeadDelivery,
  listDeadDeliveries,
  redriveDeadDeliveries,
} from '@/webhooks/dead-letter.repository'

vi.mock('@/observability/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}))

/**
 * DO/Queue integration smoke against the REAL D1 harness.
 *
 * Covers the cheap, real-SQL portion of the webhook queue pipeline:
 *  - the transactional outbox (Drizzle insert/update/select with UNIQUE
 *    idempotency, ordered claim, and backoff predicates), and
 *  - dead-letter persistence + redrive (raw D1 `prepare/bind/run/all` with
 *    numbered `?NNN` params) onto a mocked Queue binding.
 *
 * These assertions are impossible against the null-object D1 mock: UNIQUE
 * enforcement, WHERE filtering on status/nextAttemptAt, and round-tripping
 * persisted rows all require a real engine.
 *
 * FOLLOW-UP (not built here): a full miniflare/workerd harness exercising real
 * Durable Objects (PUBLISH_SCHEDULER) and real Queue delivery end-to-end. The
 * DO/Queue bindings remain mocked in this smoke.
 */

let harness: RealD1Harness
let db: Database
let queue: ReturnType<typeof createMockQueue>

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  queue = createMockQueue()
})

afterEach(() => {
  harness?.close()
})

describe('webhook outbox durability (real D1)', () => {
  it('enqueue then claimPending returns the pending row', async () => {
    await outboxRepository.enqueue(db, {
      eventId: 'evt-1',
      eventType: 'entry.created',
      payload: { hello: 'world' },
      tenantScope: 'global',
    })
    const claimed = await outboxRepository.claimPending(db, 20)
    expect(claimed.map((r) => r.eventId)).toEqual(['evt-1'])
    expect(claimed[0]!.status).toBe('pending')
    expect(claimed[0]!.payload).toEqual({ hello: 'world' })
  })

  it('double-enqueue of the same eventId is idempotent (UNIQUE constraint)', async () => {
    const entry = {
      eventId: 'evt-dup',
      eventType: 'entry.updated',
      payload: { n: 1 },
      tenantScope: 'global',
    }
    await outboxRepository.enqueue(db, entry)
    await outboxRepository.enqueue(db, entry)
    const claimed = await outboxRepository.claimPending(db, 20)
    expect(claimed.filter((r) => r.eventId === 'evt-dup')).toHaveLength(1)
  })

  it('markSent removes the row from the pending claim', async () => {
    await outboxRepository.enqueue(db, { eventId: 'a', eventType: 'e', payload: {}, tenantScope: 'global' })
    await outboxRepository.enqueue(db, { eventId: 'b', eventType: 'e', payload: {}, tenantScope: 'global' })
    await outboxRepository.markSent(db, 'a')
    const claimed = await outboxRepository.claimPending(db, 20)
    expect(claimed.map((r) => r.eventId).sort()).toEqual(['b'])
  })

  it('markFailed with a future backoff is skipped by claimPending', async () => {
    await outboxRepository.enqueue(db, { eventId: 'bo', eventType: 'e', payload: {}, tenantScope: 'global' })
    const future = new Date(Date.now() + 60_000).toISOString()
    await outboxRepository.markFailed(db, 'bo', future)
    expect(await outboxRepository.claimPending(db, 20)).toEqual([])
    // Once the backoff elapses, the row is claimable again.
    const past = new Date(Date.now() - 1000).toISOString()
    await outboxRepository.markFailed(db, 'bo', past)
    const claimed = await outboxRepository.claimPending(db, 20)
    expect(claimed.map((r) => r.eventId)).toEqual(['bo'])
    expect(claimed[0]!.attempts).toBeGreaterThanOrEqual(2)
  })
})

describe('dead-letter queue persistence (real D1 + mock queue)', () => {
  it('recordDeadDelivery persists and listDeadDeliveries reads it back', async () => {
    const ok = await recordDeadDelivery(harness.db, {
      payload: { eventId: 'poison', eventType: 'entry.created' },
      error: 'exhausted retries',
      attempts: 5,
    })
    expect(ok).toBe(true)
    // RESTATED for the fail-closed scope contract (DEFECT 2/5): reads now
    // REQUIRE an explicit scope; this payload has no tenant, so the smoke
    // test opts into the explicit cross-tenant system read.
    const rows = await listDeadDeliveries(harness.db, 50, { allTenants: true })
    expect(rows).toHaveLength(1)
    expect(rows[0]!.queue).toBe('webhook-delivery')
    expect(rows[0]!.error).toBe('exhausted retries')
    expect(rows[0]!.attempts).toBe(5)
    expect(JSON.parse(rows[0]!.payload)).toEqual({ eventId: 'poison', eventType: 'entry.created' })
  })

  it('redriveDeadDeliveries re-enqueues onto the queue and deletes the rows', async () => {
    await recordDeadDelivery(harness.db, { payload: { eventId: 'd1' }, error: 'x', attempts: 3 })
    await recordDeadDelivery(harness.db, { payload: { eventId: 'd2' }, error: 'y', attempts: 4 })
    const result = await redriveDeadDeliveries(
      { DB: harness.db, WEBHOOK_QUEUE: queue },
      { limit: 50, scope: { allTenants: true } }
    )
    expect(result).toEqual({ redriven: 2, failed: 0 })
    expect(queue.send).toHaveBeenCalledTimes(2)
    expect(await listDeadDeliveries(harness.db, 50, { allTenants: true })).toEqual([])
  })
})