/**
 * Regression tests: `webhook_deliveries` has NO retention path.
 *
 * Every other webhook table is bounded: `webhook_outbox` has
 * `outboxRepository.pruneSent`, `dead_deliveries` has
 * `pruneFailedDeadDeliveries`, and the R2 GC ledger has
 * `r2GcRepository.pruneTerminalRows`. `webhook_deliveries` is the only
 * append-only one, and it is the highest-volume table of the group — a row is
 * written per (event, webhook) by the consumer AND by `testDelivery`, with the
 * full event payload plus the captured response body stored on each row.
 *
 * The retention pass must therefore:
 *  - only delete rows that are terminal AND reconciled ('delivered');
 *  - never delete a row that still represents owed work ('pending' with a
 *    retry timer, 'in_flight' under a lease, 'failed' which is the
 *    operator-visible unreconciled state read by summarizeByTenant);
 *  - keep the newest row per webhook so the per-webhook status summary keeps
 *    working after a sweep;
 *  - be tenant-scoped through the parent webhook (no tenant column here);
 *  - bound its own DELETE (clamped limit, ids selected first).
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { sql } from 'drizzle-orm'
import { createDb, type Database } from '../../database/db'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { webhookDeliveries } from '../../database/schema/webhooks.schema'
import { relayOutbox } from '../../webhooks/outbox-relay'
import {
  webhooksRepository,
  WEBHOOK_DELIVERY_PRUNE_MAX_ROWS,
  WEBHOOK_DELIVERY_RETENTION_DAYS,
} from '../../webhooks/webhooks.repository'

let harness: RealD1Harness
let db: Database

const OLD = '2025-01-01T00:00:00.000Z'
const OLD_LATER = '2025-01-02T00:00:00.000Z'
const OLD_NEWEST = '2025-01-03T00:00:00.000Z'
const FRESH = new Date().toISOString()

async function seedWebhook(id: string, tenantId: string) {
  await harness.execute(
    'INSERT INTO webhooks (id, tenant_id, url, events, secret, enabled, retry_max_retries, retry_backoff, retry_timeout, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, 1, 5, ?6, 30, ?7, ?7)',
    [id, tenantId, `https://example.com/${id}`, '["entry.created"]', 'secret-value', 'exponential', OLD]
  )
}

async function seedDelivery(row: {
  id: string
  webhookId: string
  eventId: string
  status: string
  createdAt: string
  nextRetryAt?: string | null
}) {
  await harness.execute(
    'INSERT INTO webhook_deliveries (id, webhook_id, event_id, event_type, payload, status, attempts, next_retry_at, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7, ?8)',
    [
      row.id,
      row.webhookId,
      row.eventId,
      'entry.created',
      JSON.stringify({ id: row.eventId, event: 'entry.created' }),
      row.status,
      row.nextRetryAt ?? null,
      row.createdAt,
    ]
  )
}

async function countBy(status: string, webhookId?: string): Promise<number> {
  const rows = await db
    .select({ id: webhookDeliveries.id })
    .from(webhookDeliveries)
    .where(
      webhookId
        ? sql`${webhookDeliveries.status} = ${status} AND ${webhookDeliveries.webhookId} = ${webhookId}`
        : sql`${webhookDeliveries.status} = ${status}`
    )
    .all()
  return rows.length
}

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  await seedWebhook('wh-global', 'global')
  await seedWebhook('wh-tenant', 'tenant-x')
})

afterEach(() => {
  harness.close()
})

describe('webhook_deliveries retention exists in the sweep', () => {
  it('the maintenance sweep reduces the delivery ledger instead of leaving it unbounded', async () => {
    await seedDelivery({ id: 'd1', webhookId: 'wh-global', eventId: 'e1', status: 'delivered', createdAt: OLD })
    await seedDelivery({ id: 'd2', webhookId: 'wh-global', eventId: 'e2', status: 'delivered', createdAt: OLD_LATER })
    await seedDelivery({ id: 'd3', webhookId: 'wh-global', eventId: 'e3', status: 'delivered', createdAt: OLD_NEWEST })
    await seedDelivery({ id: 'd4', webhookId: 'wh-tenant', eventId: 'e4', status: 'delivered', createdAt: OLD })
    await seedDelivery({ id: 'd5', webhookId: 'wh-tenant', eventId: 'e5', status: 'delivered', createdAt: OLD_LATER })
    const before = (await db.select({ id: webhookDeliveries.id }).from(webhookDeliveries).all()).length
    expect(before).toBe(5)

    const result = await relayOutbox(db, undefined, null, {
      prune: { olderThanDays: 1, limit: 100, deliveries: true },
    })

    expect(result.pruned?.deliveries).toBeGreaterThan(0)
    const after = (await db.select({ id: webhookDeliveries.id }).from(webhookDeliveries).all()).length
    expect(after).toBeLessThan(before)
  })
})

describe('pruneDeliveries', () => {
  it('never deletes a row that still represents owed or unreconciled work', async () => {
    await seedDelivery({ id: 'owed-failed', webhookId: 'wh-global', eventId: 'of1', status: 'failed', createdAt: OLD })
    await seedDelivery({ id: 'owed-pending', webhookId: 'wh-global', eventId: 'op1', status: 'pending', createdAt: OLD, nextRetryAt: FRESH })
    await seedDelivery({ id: 'owed-inflight', webhookId: 'wh-global', eventId: 'oi1', status: 'in_flight', createdAt: OLD })
    // Two old 'delivered' rows: only the trail beyond the newest one is eligible.
    await seedDelivery({ id: 'owed-delivered-old', webhookId: 'wh-global', eventId: 'od1', status: 'delivered', createdAt: OLD })
    await seedDelivery({ id: 'owed-delivered-new', webhookId: 'wh-global', eventId: 'od2', status: 'delivered', createdAt: OLD_LATER })

    const pruned = await webhooksRepository.pruneDeliveries(db, { olderThanDays: 1, limit: 100 })

    // Only the superseded reconciled row is eligible...
    expect(pruned).toBe(1)
    // ...and every owed / unreconciled row survives.
    expect(await countBy('failed')).toBe(1)
    expect(await countBy('pending')).toBe(1)
    expect(await countBy('in_flight')).toBe(1)
    expect(await countBy('delivered')).toBe(1)
  })

  it('keeps the newest row per webhook so the status summary survives', async () => {
    await seedDelivery({ id: 'k1', webhookId: 'wh-global', eventId: 'k1e', status: 'delivered', createdAt: OLD })
    await seedDelivery({ id: 'k2', webhookId: 'wh-global', eventId: 'k2e', status: 'delivered', createdAt: OLD_LATER })
    await seedDelivery({ id: 'k3', webhookId: 'wh-tenant', eventId: 'k3e', status: 'delivered', createdAt: OLD })
    await seedDelivery({ id: 'k4', webhookId: 'wh-tenant', eventId: 'k4e', status: 'delivered', createdAt: OLD_LATER })

    const pruned = await webhooksRepository.pruneDeliveries(db, { olderThanDays: 1, limit: 100 })

    expect(pruned).toBe(2)
    expect(await webhooksRepository.pruneDeliveries(db, { olderThanDays: 1, limit: 100 })).toBe(0)
    const remaining = await harness.execute('SELECT id FROM webhook_deliveries ORDER BY id')
    expect(remaining.rows).toEqual([['k2'], ['k4']])
    const summary = await webhooksRepository.summarizeByTenant(db, 'global')
    expect(summary.delivered).toBe(1)
  })

  it('is tenant-scoped through the parent webhook', async () => {
    await seedDelivery({ id: 't1', webhookId: 'wh-global', eventId: 't1e', status: 'delivered', createdAt: OLD })
    await seedDelivery({ id: 't2', webhookId: 'wh-tenant', eventId: 't2e', status: 'delivered', createdAt: OLD })
    await seedDelivery({ id: 't3', webhookId: 'wh-global', eventId: 't3e', status: 'delivered', createdAt: OLD_LATER })
    await seedDelivery({ id: 't4', webhookId: 'wh-tenant', eventId: 't4e', status: 'delivered', createdAt: OLD_LATER })

    const pruned = await webhooksRepository.pruneDeliveries(db, {
      olderThanDays: 1,
      limit: 100,
      tenantId: 'global',
    })

    expect(pruned).toBe(1)
    const remaining = await harness.execute('SELECT id FROM webhook_deliveries ORDER BY id')
    expect(remaining.rows).toEqual([['t2'], ['t3'], ['t4']])
  })

  it('leaves rows inside the retention window untouched', async () => {
    await seedDelivery({ id: 'f1', webhookId: 'wh-global', eventId: 'f1e', status: 'delivered', createdAt: FRESH })

    const pruned = await webhooksRepository.pruneDeliveries(db, { limit: 100 })

    expect(pruned).toBe(0)
    expect(await countBy('delivered')).toBe(1)
  })

  it('defaults to a conservative window rather than zero', () => {
    expect(WEBHOOK_DELIVERY_RETENTION_DAYS).toBeGreaterThanOrEqual(7)
    expect(WEBHOOK_DELIVERY_RETENTION_DAYS).toBeLessThanOrEqual(90)
  })
})

describe('pruneDeliveries bounding', () => {
  /** Records the exact values handed to drizzle's limit()/orderBy() clauses. */
  function recordingDb() {
    const seen: { limit: unknown[] } = { limit: [] }
    const chain: Record<string, unknown> = {
      from: () => chain,
      where: () => chain,
      orderBy: () => chain,
      limit: (n: unknown) => {
        seen.limit.push(n)
        return chain
      },
      all: async () => [],
    }
    const orm = {
      select: () => chain,
      delete: () => ({
        where: () => ({ returning: async () => [] }),
      }),
    }
    return { seen, db: orm as unknown as Database }
  }

  it('clamps every requested limit into a bounded positive integer', async () => {
    for (const requested of [NaN, -5, 0, 2.7, 100_000, undefined]) {
      const { seen, db: mock } = recordingDb()
      await webhooksRepository.pruneDeliveries(mock, {
        olderThanDays: requested,
        limit: requested,
      })
      expect(seen.limit).toHaveLength(1)
      const value = seen.limit[0] as number
      expect(Number.isInteger(value)).toBe(true)
      expect(value).toBeGreaterThanOrEqual(1)
      expect(value).toBeLessThanOrEqual(WEBHOOK_DELIVERY_PRUNE_MAX_ROWS)
    }
  })
})
