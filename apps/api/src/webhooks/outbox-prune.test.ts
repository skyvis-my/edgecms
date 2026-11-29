/**
 * Regression tests: bounded retention pruning in the outbox sweep.
 *
 * - Only SENT webhook_outbox rows older than the cutoff are pruned;
 *   pending/leased rows and fresh sent rows survive.
 * - pruneSent HONORS opts.tenantId (webhook_outbox.tenant_scope): a scoped
 *   prune never touches other tenants' rows; omitting tenantId is the
 *   explicit system-wide prune used by the retention cron.
 * - dead_deliveries pruning keeps the json_extract tenant scoping and the
 *   webhook-delivery queue filter.
 * - Each prune call is bounded by `limit` (oldest first).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { createRealD1, type RealD1Harness } from '../../test-utils/real-d1'
import { outboxRepository } from './outbox.repository'
import { recordDeadDelivery, pruneFailedDeadDeliveries } from './dead-letter.repository'
import { relayOutbox } from './outbox-relay'

let harness: RealD1Harness
let db: Database

const OLD = '2020-01-01T00:00:00.000Z'

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
})

afterEach(() => {
  harness?.close()
})

async function seedOutbox(
  eventId: string,
  status: string,
  createdAt: string,
  tenantScope = 'global'
) {
  await outboxRepository.enqueue(db, {
    eventId,
    eventType: 'entry.created',
    payload: {},
    tenantScope,
  })
  await harness.execute(
    'UPDATE webhook_outbox SET status = ?1, created_at = ?2 WHERE event_id = ?3',
    [status, createdAt, eventId]
  )
}

async function seedDead(id: string, createdAtMs: number, tenantId: string, queue = 'webhook-delivery') {
  await harness.execute(
    'INSERT INTO dead_deliveries (id, queue, payload, error, attempts, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)',
    [id, queue, JSON.stringify({ tenantId, eventId: id }), 'exhausted', 5, createdAtMs]
  )
}

async function outboxIds(): Promise<string[]> {
  const result = await harness.execute('SELECT event_id FROM webhook_outbox ORDER BY event_id')
  return result.rows.map((r) => String(r[0]))
}

async function deadIds(): Promise<string[]> {
  const result = await harness.execute('SELECT id FROM dead_deliveries ORDER BY id')
  return result.rows.map((r) => String(r[0]))
}

describe('outbox sent-row pruning', () => {
  it('prunes only sent rows older than the cutoff', async () => {
    await seedOutbox('old-sent', 'sent', OLD)
    await seedOutbox('old-pending', 'pending', OLD)
    await seedOutbox('fresh-sent', 'sent', new Date().toISOString())

    const pruned = await outboxRepository.pruneSent(db, { olderThanDays: 30 })

    expect(pruned).toBe(1)
    expect(await outboxIds()).toEqual(['fresh-sent', 'old-pending'])
  })

  it('is bounded by limit, oldest first', async () => {
    await seedOutbox('a-old', 'sent', '2020-01-01T00:00:00.000Z')
    await seedOutbox('b-old', 'sent', '2020-02-01T00:00:00.000Z')
    await seedOutbox('c-old', 'sent', '2020-03-01T00:00:00.000Z')

    const pruned = await outboxRepository.pruneSent(db, { olderThanDays: 30, limit: 2 })

    expect(pruned).toBe(2)
    expect(await outboxIds()).toEqual(['c-old'])
  })

  it('a tenant-scoped prune deletes ONLY that tenant_scope rows', async () => {
    await seedOutbox('acme-old', 'sent', OLD, 'tenant-acme')
    await seedOutbox('other-old', 'sent', '2020-01-02T00:00:00.000Z', 'tenant-other')
    await seedOutbox('global-old', 'sent', '2020-01-03T00:00:00.000Z', 'global')
    // Same event shape in two tenants must not be conflated.
    await seedOutbox('acme-fresh', 'sent', new Date().toISOString(), 'tenant-acme')

    const pruned = await outboxRepository.pruneSent(db, {
      olderThanDays: 30,
      tenantId: 'tenant-acme',
    })

    expect(pruned).toBe(1)
    expect(await outboxIds()).toEqual(['acme-fresh', 'global-old', 'other-old'])
  })

  it('omitting tenantId is the explicit global sweep — prunes every tenant', async () => {
    await seedOutbox('acme-old', 'sent', OLD, 'tenant-acme')
    await seedOutbox('other-old', 'sent', '2020-01-02T00:00:00.000Z', 'tenant-other')

    const pruned = await outboxRepository.pruneSent(db, { olderThanDays: 30 })

    expect(pruned).toBe(2)
    expect(await outboxIds()).toEqual([])
  })
})

describe('dead_deliveries pruning', () => {
  it('prunes old webhook dead deliveries, keeps fresh ones', async () => {
    const oldMs = Date.now() - 40 * 24 * 60 * 60 * 1000
    await seedDead('d-old', oldMs, 'global')
    await seedDead('d-fresh', Date.now(), 'global')

    const pruned = await pruneFailedDeadDeliveries(db, { olderThanDays: 30 })

    expect(pruned).toBe(1)
    expect(await deadIds()).toEqual(['d-fresh'])
  })

  it('keeps tenant scoping via json_extract', async () => {
    const oldMs = Date.now() - 40 * 24 * 60 * 60 * 1000
    await seedDead('d-acme', oldMs, 'tenant-acme')
    await seedDead('d-other', oldMs, 'tenant-other')

    const pruned = await pruneFailedDeadDeliveries(db, { olderThanDays: 30, tenantId: 'tenant-acme' })

    expect(pruned).toBe(1)
    expect(await deadIds()).toEqual(['d-other'])
  })

  it('does not prune other queues and is bounded by limit', async () => {
    const oldMs = Date.now() - 40 * 24 * 60 * 60 * 1000
    await seedDead('d-other-queue', oldMs, 'global', 'some-other-queue')
    await seedDead('d-1', oldMs - 2000, 'global')
    await seedDead('d-2', oldMs - 1000, 'global')

    const pruned = await pruneFailedDeadDeliveries(db, { olderThanDays: 30, limit: 1 })

    expect(pruned).toBe(1)
    expect(await deadIds()).toEqual(['d-2', 'd-other-queue'])
  })
})

describe('relayOutbox sweep wiring', () => {
  it('runs bounded pruning when opts.prune is set and reports counts', async () => {
    await seedOutbox('old-sent', 'sent', OLD)
    await recordDeadDelivery(harness.db, { payload: { tenantId: 'global' }, error: 'x', attempts: 5 })
    await harness.execute('UPDATE dead_deliveries SET created_at = ?1', [
      Date.now() - 40 * 24 * 60 * 60 * 1000,
    ])

    const queue = { sendBatch: vi.fn().mockResolvedValue(undefined) }
    const result = await relayOutbox(db, queue as never, async () => [], {
      prune: { olderThanDays: 30, limit: 100 },
    })

    expect(result).toEqual({
      relayed: 0,
      pending: 0,
      pruned: { outbox: 1, deadDeliveries: 1 },
    })
    expect(await outboxIds()).toEqual([])
    expect(await deadIds()).toEqual([])
  })

  it('without opts.prune the result shape is unchanged (no pruning)', async () => {
    await seedOutbox('old-sent', 'sent', OLD)
    const queue = { sendBatch: vi.fn().mockResolvedValue(undefined) }
    const result = await relayOutbox(db, queue as never, async () => [])
    expect(result).toEqual({ relayed: 0, pending: 0 })
    expect(await outboxIds()).toEqual(['old-sent'])
  })

  it('prune.tenantId is enforced end-to-end: scoped sweep touches only that tenant', async () => {
    await seedOutbox('acme-old', 'sent', OLD, 'tenant-acme')
    await seedOutbox('other-old', 'sent', '2020-01-02T00:00:00.000Z', 'tenant-other')
    const oldMs = Date.now() - 40 * 24 * 60 * 60 * 1000
    await seedDead('d-acme', oldMs, 'tenant-acme')
    await seedDead('d-other', oldMs, 'tenant-other')

    const queue = { sendBatch: vi.fn().mockResolvedValue(undefined) }
    const result = await relayOutbox(db, queue as never, async () => [], {
      prune: { olderThanDays: 30, limit: 100, tenantId: 'tenant-acme' },
    })

    expect(result.pruned).toEqual({ outbox: 1, deadDeliveries: 1 })
    expect(await outboxIds()).toEqual(['other-old'])
    expect(await deadIds()).toEqual(['d-other'])
  })
})