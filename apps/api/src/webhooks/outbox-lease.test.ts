/**
 * Regression tests: outbox claims must be ATOMIC leases.
 *
 * Plain SELECT claims let overlapping relays (cron sweep + request-path
 * opportunistic sweep) claim the same pending row and duplicate webhook
 * deliveries. The lease is a single UPDATE ... RETURNING that pushes
 * nextAttemptAt forward, so a second concurrent claimer sees no due rows.
 *
 * Runs against the real-SQL D1 harness (UPDATE ... RETURNING semantics).
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { createRealD1, type RealD1Harness } from '../../test-utils/real-d1'
import { outboxRepository, OUTBOX_CLAIM_LEASE_MS } from './outbox.repository'

let harness: RealD1Harness
let db: Database

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
})

afterEach(() => {
  harness?.close()
})

async function enqueue(eventId: string, createdAt?: string) {
  await outboxRepository.enqueue(db, {
    eventId,
    eventType: 'entry.created',
    payload: { event: 'entry.created', metadata: { syncChannel: 'global', outboxEventId: eventId } },
    tenantScope: 'global',
  })
  if (createdAt) {
    await harness.execute('UPDATE webhook_outbox SET created_at = ?1 WHERE event_id = ?2', [
      createdAt,
      eventId,
    ])
  }
}

describe('outbox atomic lease claims (real D1)', () => {
  it('two concurrent claimers never double-process a row (one winner)', async () => {
    await enqueue('evt-a')
    await enqueue('evt-b')
    await enqueue('evt-c')

    const [first, second] = await Promise.all([
      outboxRepository.claimPending(db, 20),
      outboxRepository.claimPending(db, 20),
    ])

    const all = [...first, ...second].map((r) => r.eventId)
    expect(all.sort()).toEqual(['evt-a', 'evt-b', 'evt-c'])
    expect(new Set(all).size).toBe(3)
    // Exactly one claimer wins each row; the loser gets nothing.
    expect(first.length === 0 || second.length === 0).toBe(true)
  })

  it('a leased row is invisible to later claims until the lease expires', async () => {
    await enqueue('evt-leased')
    const claimed = await outboxRepository.claimPending(db, 20)
    expect(claimed.map((r) => r.eventId)).toEqual(['evt-leased'])
    // Status stays 'pending' (no schema change); the lease lives in nextAttemptAt.
    expect(claimed[0]!.status).toBe('pending')
    const leaseExpiry = Date.parse(claimed[0]!.nextAttemptAt as string)
    expect(leaseExpiry).toBeGreaterThanOrEqual(Date.now() + OUTBOX_CLAIM_LEASE_MS - 5_000)

    expect(await outboxRepository.claimPending(db, 20)).toEqual([])

    // Simulate lease expiry (crashed relay): row becomes reclaimable.
    await harness.execute(
      'UPDATE webhook_outbox SET next_attempt_at = ?1 WHERE event_id = ?2',
      [new Date(Date.now() - 1000).toISOString(), 'evt-leased']
    )
    const reclaimed = await outboxRepository.claimPending(db, 20)
    expect(reclaimed.map((r) => r.eventId)).toEqual(['evt-leased'])
  })

  it('staleOnlyMs still skips fresh rows under the lease path', async () => {
    await enqueue('evt-fresh')
    await enqueue('evt-stale', new Date(Date.now() - 120_000).toISOString())

    const claimed = await outboxRepository.claimPending(db, 20, { staleOnlyMs: 60_000 })
    expect(claimed.map((r) => r.eventId)).toEqual(['evt-stale'])
    // Fresh row untouched: still claimable by a full sweep afterwards.
    const full = await outboxRepository.claimPending(db, 20)
    expect(full.map((r) => r.eventId)).toEqual(['evt-fresh'])
  })

  it('markSent / markFailed release the lease correctly', async () => {
    await enqueue('evt-sent')
    await enqueue('evt-retry')
    await outboxRepository.claimPending(db, 20)

    await outboxRepository.markSent(db, 'evt-sent')
    await outboxRepository.markFailed(
      db,
      'evt-retry',
      new Date(Date.now() - 1000).toISOString()
    )

    const claimed = await outboxRepository.claimPending(db, 20)
    expect(claimed.map((r) => r.eventId)).toEqual(['evt-retry'])
  })

  it('limit caps the lease batch oldest-first', async () => {
    await enqueue('evt-old', '2025-01-01T00:00:00.000Z')
    await enqueue('evt-new', '2025-01-02T00:00:00.000Z')
    const claimed = await outboxRepository.claimPending(db, 1)
    expect(claimed.map((r) => r.eventId)).toEqual(['evt-old'])
  })
})