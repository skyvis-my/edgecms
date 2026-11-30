/**
 * Regression tests for outbox relay claiming (W2b) and the missing retry
 * ceiling (W3).
 *
 * W2b: claimPending applied ONE fixed OUTBOX_CLAIM_LEASE_MS deadline to the
 * whole `limit`-row batch. The relay then walks the batch sequentially
 * (outbox-relay.ts:114-139), so rows near the end of a 20- or 50-row batch are
 * still unprocessed after the base window has expired and an overlapping sweep
 * (main.ts:201 cron + main.ts request-path sweep) re-claims and re-sends them.
 *
 * W3: `attempts` is incremented by every markSent/markFailed
 * (outbox.repository.ts:263) but claimPending never reads it, so a row whose
 * relay always fails is claimed again every 5 minutes forever; pruneSent only
 * deleted `status='sent'`, so those never-sent rows also leaked in the table.
 * An exhausted row must land in the dead-deliveries path instead.
 *
 * Runs against the real-SQL D1 harness (UPDATE ... RETURNING + dead_deliveries).
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import * as outboxModule from '../../webhooks/outbox.repository'
import { outboxRepository, OUTBOX_CLAIM_LEASE_MS } from '../../webhooks/outbox.repository'

const CEILING: number =
  (outboxModule as unknown as { MAX_OUTBOX_ATTEMPTS?: number }).MAX_OUTBOX_ATTEMPTS ?? 20

const OLD = '2020-01-01T00:00:00.000Z'

let harness: RealD1Harness
let db: Database

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
})

afterEach(() => {
  harness?.close()
})

async function enqueue(eventId: string, tenantScope = 'global') {
  await outboxRepository.enqueue(db, {
    eventId,
    eventType: 'entry.created',
    payload: { event: 'entry.created', metadata: { syncChannel: tenantScope, outboxEventId: eventId } },
    tenantScope,
  })
}

async function setAttempts(eventId: string, attempts: number, createdAt?: string) {
  await harness.execute(
    createdAt
      ? 'UPDATE webhook_outbox SET attempts = ?1, created_at = ?2 WHERE event_id = ?3'
      : 'UPDATE webhook_outbox SET attempts = ?1 WHERE event_id = ?2',
    createdAt ? [attempts, createdAt, eventId] : [attempts, eventId]
  )
}

async function outboxIds(): Promise<string[]> {
  const result = await harness.execute('SELECT event_id FROM webhook_outbox ORDER BY event_id')
  return result.rows.map((r) => String(r[0]))
}

describe('W2b batch lease covers the whole claimed batch', () => {
  it('rows claimed late in a 20-row batch are still leased when the base window elapses', async () => {
    for (let i = 0; i < 20; i++) await enqueue(`evt-batch-${String(i).padStart(2, '0')}`)

    const claimed = await outboxRepository.claimPending(db, 20)
    expect(claimed).toHaveLength(20)

    // Rewind every lease deadline by exactly the base window: this is the
    // instant at which the pre-fix lease expired while the relay was still
    // walking the batch. An overlapping sweep must find nothing to re-claim.
    const leaseExpiry = Date.parse(claimed[0]!.nextAttemptAt as string)
    await harness.execute('UPDATE webhook_outbox SET next_attempt_at = ?1', [
      new Date(leaseExpiry - OUTBOX_CLAIM_LEASE_MS).toISOString(),
    ])

    const reclaimed = await outboxRepository.claimPending(db, 20)
    expect(reclaimed.map((r) => r.eventId)).toEqual([])
  })

  it('a single-row claim is not inflated: it still expires within the base window', async () => {
    await enqueue('evt-single')
    const claimed = await outboxRepository.claimPending(db, 1)
    expect(claimed).toHaveLength(1)

    await harness.execute('UPDATE webhook_outbox SET next_attempt_at = ?1', [
      new Date(Date.parse(claimed[0]!.nextAttemptAt as string) - OUTBOX_CLAIM_LEASE_MS - 1_000).toISOString(),
    ])

    const reclaimed = await outboxRepository.claimPending(db, 1)
    expect(reclaimed.map((r) => r.eventId)).toEqual(['evt-single'])
  })
})

describe('W3 outbox retry ceiling routes exhausted rows to dead deliveries', () => {
  it('an attempts-exhausted row is not relayed, is terminal, and is dead-lettered', async () => {
    await enqueue('evt-exhausted')
    await setAttempts('evt-exhausted', CEILING)

    const claimed = await outboxRepository.claimPending(db, 20)
    expect(claimed.map((r) => r.eventId)).not.toContain('evt-exhausted')

    const row = await harness.execute(
      'SELECT status FROM webhook_outbox WHERE event_id = ?1',
      ['evt-exhausted']
    )
    expect(String(row.rows[0]![0])).toBe('failed')

    const dead = await harness.execute(
      'SELECT queue, attempts, tenant_id, payload FROM dead_deliveries'
    )
    expect(dead.rows).toHaveLength(1)
    expect(String(dead.rows[0]![0])).toBe('webhook-delivery')
    expect(Number(dead.rows[0]![1])).toBe(CEILING)
    expect(String(dead.rows[0]![2])).toBe('global')
    expect(JSON.parse(String(dead.rows[0]![3]))).toMatchObject({
      outboxEventId: 'evt-exhausted',
      reason: 'outbox_attempts_exhausted',
    })

    // Terminal: the next sweep never revives it.
    expect(await outboxRepository.claimPending(db, 20)).toEqual([])
  })

  it('a row below the ceiling still relays, and other tenants are dead-lettered under their own scope', async () => {
    await enqueue('evt-near-limit', 'tenant-acme')
    await setAttempts('evt-near-limit', CEILING - 1)
    await enqueue('evt-exhausted-acme', 'tenant-acme')
    await setAttempts('evt-exhausted-acme', CEILING)
    await enqueue('evt-fresh-other', 'tenant-other')

    const claimed = await outboxRepository.claimPending(db, 20)
    expect(claimed.map((r) => r.eventId).sort()).toEqual(['evt-fresh-other', 'evt-near-limit'])

    const dead = await harness.execute('SELECT tenant_id FROM dead_deliveries')
    expect(dead.rows.map((r) => String(r[0]))).toEqual(['tenant-acme'])
  })

  it('pruneSent reclaims terminal exhausted rows instead of leaking them forever', async () => {
    await enqueue('evt-leaked')
    await setAttempts('evt-leaked', CEILING, OLD)
    await outboxRepository.claimPending(db, 20)

    expect(await outboxIds()).toEqual(['evt-leaked'])

    const pruned = await outboxRepository.pruneSent(db, { olderThanDays: 30 })

    expect(pruned).toBe(1)
    expect(await outboxIds()).toEqual([])
  })

  it('pruneSent still never touches pending rows', async () => {
    await enqueue('evt-pending', OLD)
    const pruned = await outboxRepository.pruneSent(db, { olderThanDays: 30 })
    expect(pruned).toBe(0)
    expect(await outboxIds()).toEqual(['evt-pending'])
  })
})
