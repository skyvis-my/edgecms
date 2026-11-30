/**
 * Regression tests: every `.limit()` on the webhook hot path must receive a
 * bounded, non-negative INTEGER.
 *
 * Premise (verified against the installed drizzle): the SQLite dialect emits the
 * clause only when the value passes
 * `typeof limit === "number" && limit >= 0`
 * (drizzle-orm/sqlite-core/dialect.js:213 and :331), and `offset` is emitted only
 * when truthy (dialect.js:283). So `NaN` (the comparison is false) and any
 * negative number silently produce NO `LIMIT` / NO `OFFSET` — the query is
 * unbounded, and for the outbox that means one sweep leases every pending row in
 * the table.
 *
 * `Math.min(100, Math.max(1, x))` does NOT bound NaN: `Math.max(1, NaN)` is NaN.
 * The repo idiom (entries.repository.ts:102) guards with Number.isFinite first.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { webhooks } from '@/database/schema/webhooks.schema'
import { createDb, type Database } from '@/database/db'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { outboxRepository } from '@/webhooks/outbox.repository'
import { pruneFailedDeadDeliveries } from '@/webhooks/dead-letter.repository'
import { webhooksRepository } from '@/webhooks/webhooks.repository'
import { r2GcRepository, sweepR2GcOutbox } from '@/assets/r2-gc.repository'

let harness: RealD1Harness
let db: Database

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
})

afterEach(() => {
  harness?.close()
})

/** Records the exact value handed to drizzle's `.limit()` / `.offset()`. */
function recordingChain(rows: unknown[] = []) {
  const seen: { limit: unknown[]; offset: unknown[] } = { limit: [], offset: [] }
  const chain: Record<string, unknown> = {
    from: () => chain,
    innerJoin: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: (n: unknown) => {
      seen.limit.push(n)
      return chain
    },
    offset: (n: unknown) => {
      seen.offset.push(n)
      return chain
    },
    all: async () => rows,
  }
  return { orm: { select: () => chain } as unknown as Database, seen }
}

function assertBoundedLimit(value: unknown, max: number): void {
  expect(typeof value).toBe('number')
  expect(Number.isNaN(value)).toBe(false)
  expect(Number.isInteger(value)).toBe(true)
  expect(value as number).toBeGreaterThanOrEqual(0)
  expect(value as number).toBeLessThanOrEqual(max)
}

async function seedWebhook(id: string, createdAt: string) {
  await webhooksRepository.create(db, {
    id,
    tenantId: 'global',
    url: 'https://example.com/hook',
    events: ['entry.created'],
    secret: 'secret-value',
    headers: null,
    enabled: true,
    retryMaxRetries: 5,
    retryBackoff: 'exponential',
    retryTimeout: 30,
    createdAt,
    updatedAt: createdAt,
  })
}

describe('premise: drizzle drops a NaN / negative LIMIT', () => {
  it('only a non-negative number produces a LIMIT clause', async () => {
    for (let i = 0; i < 3; i++) {
      await seedWebhook(`premise-wh-${String(i)}`, new Date(Date.now() - i * 1000).toISOString())
    }
    expect(await db.select({ id: webhooks.id }).from(webhooks).limit(1).all()).toHaveLength(1)
    expect(
      await db.select({ id: webhooks.id }).from(webhooks).limit(Number.NaN).all()
    ).toHaveLength(3)
    expect(
      await db.select({ id: webhooks.id }).from(webhooks).limit(-5).all()
    ).toHaveLength(3)
  })
})

describe('webhooksRepository clamps what it hands to drizzle', () => {
  it('findAll: NaN, negative, zero, fractional, oversized and absent limits are bounded 1..100', async () => {
    const cases: Array<number | undefined> = [Number.NaN, -5, 0, 2.7, 100_000, undefined]
    for (const limit of cases) {
      const { orm, seen } = recordingChain([])
      await webhooksRepository.findAll(orm, 'global', limit === undefined ? {} : { limit })
      expect(seen.limit).toHaveLength(1)
      assertBoundedLimit(seen.limit[0], 100)
    }
  })

  it('findDeliveries: limit AND offset are bounded in both the tenant-joined and unscoped branch', async () => {
    const cases: Array<{ limit?: number; offset?: number }> = [
      { limit: Number.NaN, offset: Number.NaN },
      { limit: -5, offset: -10 },
      { limit: 2.7, offset: 1.9 },
      { limit: 100_000, offset: 100_000 },
      {},
    ]
    for (const options of cases) {
      const scoped = recordingChain([])
      await webhooksRepository.findDeliveries(scoped.orm, 'wh-1', {
        ...options,
        tenantId: 'tenant-acme',
      })
      const unscoped = recordingChain([])
      await webhooksRepository.findDeliveries(unscoped.orm, 'wh-1', options)

      for (const branch of [scoped, unscoped]) {
        expect(branch.seen.limit.length).toBeGreaterThan(0)
        for (const value of branch.seen.limit) assertBoundedLimit(value, 100)
        expect(branch.seen.offset.length).toBeGreaterThan(0)
        for (const value of branch.seen.offset) assertBoundedLimit(value, Number.MAX_SAFE_INTEGER)
      }
    }
  })
})

describe('outboxRepository.claimPending bounds its claim batch', () => {
  async function seedPending(count: number, prefix: string) {
    for (let i = 0; i < count; i++) {
      await outboxRepository.enqueue(db, {
        eventId: `${prefix}-${String(i).padStart(3, '0')}`,
        eventType: 'entry.created',
        payload: { event: 'entry.created', metadata: { syncChannel: 'global' } },
        tenantScope: 'global',
      })
    }
  }

  it('a NaN limit falls back to the bounded default instead of leasing the whole table', async () => {
    await seedPending(25, 'clamp-nan')
    const claimed = await outboxRepository.claimPending(db, Number.NaN)
    // Pre-fix: `.limit(NaN)` emits no clause, so all 25 due rows are leased.
    expect(claimed.length).toBeGreaterThan(0)
    expect(claimed.length).toBeLessThanOrEqual(20)
  })

  it('a negative limit claims NOTHING instead of everything', async () => {
    await seedPending(5, 'clamp-neg')
    expect(await outboxRepository.claimPending(db, -1)).toEqual([])
  })

  it('a fractional limit is floored and an oversized limit is capped', async () => {
    await seedPending(3, 'clamp-frac')
    // Pre-fix: a fractional value reaches SQLite, which rejects `limit 2.9`
    // outright, so the claim threw instead of bounding.
    expect(await outboxRepository.claimPending(db, 2.9)).toHaveLength(2)
    expect(await outboxRepository.claimPending(db, 100_000)).toHaveLength(1)
  })

  it('limit 0 still means "claim nothing" (relayLimit: 0 light-pass contract)', async () => {
    await seedPending(3, 'clamp-zero')
    expect(await outboxRepository.claimPending(db, 0)).toEqual([])
  })
})

describe('VERIFIED_CLEAN pins: prune limits were already clamped', () => {
  it('pruneSent / pruneFailedDeadDeliveries survive NaN and negative opts without an unbounded DELETE', async () => {
    expect(await outboxRepository.pruneSent(db, { olderThanDays: Number.NaN, limit: Number.NaN })).toBe(
      0
    )
    expect(await pruneFailedDeadDeliveries(db, { olderThanDays: -1, limit: -5 })).toBe(0)
    expect(await pruneFailedDeadDeliveries(db, { limit: Number.NaN })).toBe(0)
  })

  it('r2GcRepository.claimPending receives a clamped limit from its only production caller', async () => {
    const direct = vi.spyOn(r2GcRepository, 'claimPending').mockResolvedValue([])
    const r2 = { delete: vi.fn(async () => undefined) } as unknown as Pick<R2Bucket, 'delete'>
    await sweepR2GcOutbox(db, r2, { limit: Number.NaN })
    // sweepR2GcOutbox:423 clamps NaN to the documented default of 50.
    expect(direct.mock.calls[0]?.[1]).toBe(50)
    direct.mockRestore()
  })
})
