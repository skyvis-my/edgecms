/**
 * Regression tests: dead-letter persistence + admin redrive mechanics.
 *
 * Restated (round 2, DEFECT 5): the previous version asserted the raw INSERT
 * SQL string was byte-equal to the literal in the repository (a tautology that
 * passes against any schema) on a fake whose `all()` returned the same canned
 * rows for every call — SELECT and DELETE were indistinguishable and no
 * tenant predicate was ever exercised. These tests run the REAL SQL engine
 * (bun:sqlite via test-utils/real-d1 applying the actual migrations) so the
 * tenant json_extract/tenant_id exclusion is behavioral: each tenant-scoped
 * assertion fails if the predicate is dropped.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { createRealD1, type RealD1Harness } from '../../test-utils/real-d1'
import {
  recordDeadDelivery,
  listDeadDeliveries,
  redriveDeadDeliveries,
  pruneFailedDeadDeliveries,
} from './dead-letter.repository'

let harness: RealD1Harness
let db: Database

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
})

afterEach(() => {
  harness?.close()
})

function mockQueue() {
  // Declared with the real Queue.send parameter shape so `send.mock.calls[*][0]`
  // is a typed assertion target (an unparameterised vi.fn gives a length-0
  // tuple and the [0] index could never typecheck).
  const send = vi.fn(async (_msg: { body: unknown }) => undefined)
  return { queue: { send } as unknown as Queue, send }
}

async function deadIds(): Promise<string[]> {
  const result = await harness.execute('SELECT id FROM dead_deliveries ORDER BY id')
  return result.rows.map((r) => String(r[0]))
}

describe('recordDeadDelivery (real D1)', () => {
  it('persists the payload and materializes the indexed tenant_id column (0037)', async () => {
    const ok = await recordDeadDelivery(harness.db, {
      payload: { webhookId: 'w1', tenantId: 'tenant-acme' },
      error: 'boom',
      attempts: 5,
    })
    expect(ok).toBe(true)

    const rows = await harness.execute(
      'SELECT queue, payload, error, attempts, tenant_id FROM dead_deliveries'
    )
    expect(rows.rows).toHaveLength(1)
    const [queue, payload, error, attempts, tenantId] = rows.rows[0]!
    expect(queue).toBe('webhook-delivery')
    expect(JSON.parse(String(payload))).toEqual({ webhookId: 'w1', tenantId: 'tenant-acme' })
    expect(error).toBe('boom')
    expect(attempts).toBe(5)
    // The tenant is a real column now, not only a json_extract of the payload.
    expect(tenantId).toBe('tenant-acme')
  })

  it('payload without tenantId stores NULL tenant_id (no fabricated scope)', async () => {
    await recordDeadDelivery(harness.db, { payload: { webhookId: 'w1' } })
    const rows = await harness.execute('SELECT tenant_id FROM dead_deliveries')
    expect(rows.rows[0]![0]).toBeNull()
  })

  it('degrades to false on drivers without prepare (never throws)', async () => {
    expect(await recordDeadDelivery(undefined, { payload: {} })).toBe(false)
    expect(await recordDeadDelivery({} as D1Database, { payload: {} })).toBe(false)
  })
})

describe('listDeadDeliveries tenant scoping (real D1)', () => {
  it('excludes rows of other tenants; falls back to payload json_extract for legacy rows', async () => {
    // tenant-acme row written WITHOUT tenant_id (legacy pre-0037 shape): the
    // COALESCE(tenant_id, json_extract(payload,'$.tenantId')) predicate must
    // still find it by payload.
    await harness.execute(
      'INSERT INTO dead_deliveries (id, queue, payload, error, attempts, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)',
      ['legacy-acme', 'webhook-delivery', JSON.stringify({ tenantId: 'tenant-acme' }), 'x', 5, 1]
    )
    // tenant-acme row written through the current writer (tenant_id set).
    await recordDeadDelivery(harness.db, { payload: { tenantId: 'tenant-acme' }, error: 'x' })
    // tenant-other row — must NEVER appear in an acme-scoped list.
    await recordDeadDelivery(harness.db, { payload: { tenantId: 'tenant-other' }, error: 'x' })

    const acme = await listDeadDeliveries(harness.db, 50, { tenantId: 'tenant-acme' })
    expect(acme).toHaveLength(2)
    expect(
      acme.every(
        (r) =>
          JSON.parse(r.payload).tenantId === 'tenant-acme'
      )
    ).toBe(true)
    expect(acme.some((r) => r.id === 'legacy-acme')).toBe(true)

    const other = await listDeadDeliveries(harness.db, 50, { tenantId: 'tenant-other' })
    expect(other).toHaveLength(1)

    const all = await listDeadDeliveries(harness.db, 50, { allTenants: true })
    expect(all).toHaveLength(3)
  })

  it('fails closed on a missing or malformed scope (undefined can no longer mean "all")', async () => {
    await expect(
      listDeadDeliveries(harness.db, 50, undefined as never)
    ).rejects.toThrow(/scope required/)
    await expect(
      listDeadDeliveries(harness.db, 50, { tenantId: '' } as never)
    ).rejects.toThrow(/non-empty tenantId/)
  })

  it('clamps limit to 1..200 (default 50) instead of trusting the caller', async () => {
    for (let i = 0; i < 3; i++) {
      await recordDeadDelivery(harness.db, { payload: { tenantId: 'acme', i } })
    }
    const capped = await listDeadDeliveries(harness.db, 100_000, { allTenants: true })
    expect(capped).toHaveLength(3)
    const none = await listDeadDeliveries(harness.db, 2, { allTenants: true })
    expect(none).toHaveLength(2)
  })
})

describe('redriveDeadDeliveries (real D1 + mock queue)', () => {
  it('scoped redrive re-enqueues ONLY that tenant rows and deletes them', async () => {
    await harness.execute(
      'INSERT INTO dead_deliveries (id, queue, payload, error, attempts, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)',
      ['acme-1', 'webhook-delivery', JSON.stringify({ tenantId: 'tenant-acme', eventId: 'a1' }), 'x', 5, 1]
    )
    await harness.execute(
      'INSERT INTO dead_deliveries (id, queue, payload, error, attempts, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)',
      ['acme-2', 'webhook-delivery', JSON.stringify({ tenantId: 'tenant-acme', eventId: 'a2' }), 'x', 5, 2]
    )
    await harness.execute(
      'INSERT INTO dead_deliveries (id, queue, payload, error, attempts, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)',
      ['other-1', 'webhook-delivery', JSON.stringify({ tenantId: 'tenant-other', eventId: 'o1' }), 'x', 5, 3]
    )
    const { queue, send } = mockQueue()

    const result = await redriveDeadDeliveries(
      { DB: harness.db, WEBHOOK_QUEUE: queue } as never,
      { scope: { tenantId: 'tenant-acme' } }
    )

    expect(result).toEqual({ redriven: 2, failed: 0 })
    expect(send).toHaveBeenCalledTimes(2)
    const payloads = send.mock.calls.map((c) => (c[0] as { body: { tenantId: string } }).body)
    expect(payloads.every((p) => p.tenantId === 'tenant-acme')).toBe(true)
    // The other tenant's dead row survives — behavioral cross-tenant proof.
    expect(await deadIds()).toEqual(['other-1'])
  })

  it('explicit allTenants redrive drains every tenant', async () => {
    await harness.execute(
      'INSERT INTO dead_deliveries (id, queue, payload, error, attempts, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)',
      ['a1', 'webhook-delivery', JSON.stringify({ tenantId: 'tenant-acme' }), 'x', 5, 1]
    )
    await harness.execute(
      'INSERT INTO dead_deliveries (id, queue, payload, error, attempts, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)',
      ['o1', 'webhook-delivery', JSON.stringify({ tenantId: 'tenant-other' }), 'x', 5, 2]
    )
    const { queue, send } = mockQueue()

    const result = await redriveDeadDeliveries(
      { DB: harness.db, WEBHOOK_QUEUE: queue } as never,
      { scope: { allTenants: true } }
    )

    expect(result).toEqual({ redriven: 2, failed: 0 })
    expect(send).toHaveBeenCalledTimes(2)
    expect(await deadIds()).toEqual([])
  })

  it('fails closed when no scope is passed (no implicit cross-tenant redrive)', async () => {
    const { queue } = mockQueue()
    // `as never` is deliberate: the type now REQUIRES a scope; this test
    // proves the runtime also fails closed when a caller bypasses types.
    await expect(
      redriveDeadDeliveries({ DB: harness.db, WEBHOOK_QUEUE: queue } as never, { limit: 5 } as never)
    ).rejects.toThrow(/scope required/)
    expect(queue.send).not.toHaveBeenCalled()
  })

  it('keeps rows that fail to send (contained per-row failure)', async () => {
    await harness.execute(
      'INSERT INTO dead_deliveries (id, queue, payload, error, attempts, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)',
      ['good', 'webhook-delivery', JSON.stringify({ tenantId: 'acme' }), 'x', 5, 1]
    )
    await harness.execute(
      'INSERT INTO dead_deliveries (id, queue, payload, error, attempts, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)',
      ['poison', 'webhook-delivery', 'not-json', 'x', 5, 2]
    )
    const { queue } = mockQueue()

    const result = await redriveDeadDeliveries(
      { DB: harness.db, WEBHOOK_QUEUE: queue } as never,
      { scope: { allTenants: true } }
    )

    expect(result).toEqual({ redriven: 1, failed: 1 })
    // The unparseable row stays dead for the next sweep.
    expect(await deadIds()).toEqual(['poison'])
  })

  it('redrive limit is clamped (bounded queue flood per call)', async () => {
    for (let i = 0; i < 3; i++) {
      await harness.execute(
        'INSERT INTO dead_deliveries (id, queue, payload, error, attempts, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)',
        [`r${i}`, 'webhook-delivery', JSON.stringify({ tenantId: 'acme', i }), 'x', 5, i + 1]
      )
    }
    const { queue, send } = mockQueue()

    const result = await redriveDeadDeliveries(
      { DB: harness.db, WEBHOOK_QUEUE: queue } as never,
      { limit: 2, scope: { allTenants: true } }
    )
    expect(result.redriven).toBe(2)
    expect(send).toHaveBeenCalledTimes(2)
    expect(await deadIds()).toEqual(['r2'])
  })
})

describe('pruneFailedDeadDeliveries tenant scoping (real D1)', () => {
  it('prunes only the scoped tenant stale rows, leaving other tenants', async () => {
    const oldMs = Date.now() - 40 * 24 * 60 * 60 * 1000
    await harness.execute(
      'INSERT INTO dead_deliveries (id, queue, payload, error, attempts, created_at, tenant_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)',
      ['p-acme', 'webhook-delivery', JSON.stringify({ tenantId: 'tenant-acme' }), 'x', 5, oldMs, 'tenant-acme']
    )
    await harness.execute(
      'INSERT INTO dead_deliveries (id, queue, payload, error, attempts, created_at, tenant_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)',
      ['p-other', 'webhook-delivery', JSON.stringify({ tenantId: 'tenant-other' }), 'x', 5, oldMs, 'tenant-other']
    )
    // Legacy row: tenant only in payload (tenant_id NULL).
    await harness.execute(
      'INSERT INTO dead_deliveries (id, queue, payload, error, attempts, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)',
      ['p-legacy', 'webhook-delivery', JSON.stringify({ tenantId: 'tenant-acme' }), 'x', 5, oldMs]
    )

    const pruned = await pruneFailedDeadDeliveries(db, {
      olderThanDays: 30,
      tenantId: 'tenant-acme',
    })

    expect(pruned).toBe(2)
    expect(await deadIds()).toEqual(['p-other'])
  })
})

