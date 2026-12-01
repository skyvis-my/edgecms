/**
 * Regression tests: schedule-intent claims must be ATOMIC leases.
 *
 * Plain SELECT claims let the cron sweep and the admin sweep endpoint
 * claim the same open intent and double-notify the scheduler DO. The lease
 * is a single UPDATE ... RETURNING that pushes nextAttemptAt forward while
 * preserving status (pending vs cancelled), so a second concurrent claimer
 * sees no due intents. Tenant scoping must hold on the atomic path too.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import type { Env } from '@/env'
import { createRealD1, type RealD1Harness } from '../../test-utils/real-d1'
import {
  scheduleIntentsRepository,
  SCHEDULE_INTENT_CLAIM_LEASE_MS,
  sweepScheduleIntents,
} from './schedule-intents.repository'

let harness: RealD1Harness
let db: Database

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
})

afterEach(() => {
  harness?.close()
})

async function seedIntent(
  entryId: string,
  transitionType: 'publish' | 'unpublish',
  tenantScope: string,
  status: 'pending' | 'cancelled' = 'pending'
) {
  await scheduleIntentsRepository.upsertIntent(db, {
    entryId,
    transitionType,
    scheduledAt: status === 'cancelled' ? null : '2026-12-01T00:00:00.000Z',
    tenantScope,
    status,
  })
}

describe('schedule-intent atomic lease claims (real D1)', () => {
  it('two concurrent claimers never double-process an intent (one winner)', async () => {
    await seedIntent('entry-a', 'publish', 'global')
    await seedIntent('entry-b', 'publish', 'global')

    const [first, second] = await Promise.all([
      scheduleIntentsRepository.claimPending(db, 20),
      scheduleIntentsRepository.claimPending(db, 20),
    ])

    const all = [...first, ...second].map((r) => r.entryId)
    expect(all.sort()).toEqual(['entry-a', 'entry-b'])
    expect(new Set(all).size).toBe(2)
    expect(first.length === 0 || second.length === 0).toBe(true)
  })

  it('preserves status and leases via nextAttemptAt; expired lease is reclaimed', async () => {
    await seedIntent('entry-c', 'publish', 'global', 'cancelled')
    const claimed = await scheduleIntentsRepository.claimPending(db, 20)
    expect(claimed).toHaveLength(1)
    expect(claimed[0]!.status).toBe('cancelled')
    const leaseExpiry = Date.parse(claimed[0]!.nextAttemptAt as string)
    expect(leaseExpiry).toBeGreaterThanOrEqual(Date.now() + SCHEDULE_INTENT_CLAIM_LEASE_MS - 5_000)

    expect(await scheduleIntentsRepository.claimPending(db, 20)).toEqual([])

    await harness.execute(
      'UPDATE schedule_intents SET next_attempt_at = ?1 WHERE entry_id = ?2',
      [new Date(Date.now() - 1000).toISOString(), 'entry-c']
    )
    const reclaimed = await scheduleIntentsRepository.claimPending(db, 20)
    expect(reclaimed.map((r) => r.entryId)).toEqual(['entry-c'])
  })

  it('tenant scoping holds on the atomic lease path', async () => {
    await seedIntent('entry-acme', 'publish', 'tenant-acme')
    await seedIntent('entry-other', 'publish', 'tenant-other')

    const claimed = await scheduleIntentsRepository.claimPending(db, 20, 'tenant-acme')
    expect(claimed.map((r) => r.entryId)).toEqual(['entry-acme'])
    // The other tenant's intent was NOT leased by the scoped claim.
    const other = await scheduleIntentsRepository.claimPending(db, 20, 'tenant-other')
    expect(other.map((r) => r.entryId)).toEqual(['entry-other'])
  })

  it('markDone removes the intent from future claims', async () => {
    await seedIntent('entry-done', 'publish', 'global')
    await scheduleIntentsRepository.claimPending(db, 20)
    await scheduleIntentsRepository.markDone(db, 'entry-done', 'publish')
    expect(await scheduleIntentsRepository.claimPending(db, 20)).toEqual([])
  })
})

/** Raw row read (bypasses the repository) to assert surviving state. */
async function readIntent(entryId: string, transitionType: 'publish' | 'unpublish') {
  const res = await harness.execute(
    'SELECT status, attempts, next_attempt_at, scheduled_at FROM schedule_intents WHERE entry_id = ?1 AND transition_type = ?2',
    [entryId, transitionType]
  )
  const row = res.rows[0]
  if (!row) return null
  const out: Record<string, unknown> = {}
  res.columns.forEach((col, i) => {
    out[col] = row[i]
  })
  return out as {
    status: string
    attempts: number
    next_attempt_at: string | null
    scheduled_at: string | null
  }
}

/**
 * Regression tests: completion writes must be fenced by the claim lease.
 *
 * claimPending() is an atomic lease (nextAttemptAt pushed to the future), but
 * markDone/markFailed used to match on (entryId, transitionType) alone: a user
 * cancel/reschedule landing WHILE an intent was in flight got silently
 * overwritten by the sweeper's stale completion. With a fence, a stale
 * writer's UPDATE matches zero rows, reports applied=false, and the newer
 * user state survives untouched (no status flip, no attempts++).
 */
describe('schedule-intent completion fence (real D1)', () => {
  it('fenced markDone loses to a cancel that lands mid-lease; the cancel survives', async () => {
    await seedIntent('entry-fence-cancel', 'publish', 'global')
    const claimed = await scheduleIntentsRepository.claimPending(db, 20)
    expect(claimed).toHaveLength(1)
    const claimToken = claimed[0]!.nextAttemptAt
    expect(typeof claimToken).toBe('string') // the lease token claimPending wrote

    // User cancels while the intent is in flight (same write as the cancel handler).
    await scheduleIntentsRepository.upsertIntent(db, {
      entryId: 'entry-fence-cancel',
      transitionType: 'publish',
      scheduledAt: null,
      tenantScope: 'global',
      status: 'cancelled',
    })

    const applied = await scheduleIntentsRepository.markDone(
      db,
      'entry-fence-cancel',
      'publish',
      claimToken
    )

    expect(applied).toBe(false)
    const row = await readIntent('entry-fence-cancel', 'publish')
    expect(row!.status).toBe('cancelled') // NOT resurrected to 'done'
    expect(row!.attempts).toBe(0) // stale writer must not bump attempts
  })

  it('fenced markFailed cannot erase a reschedule that landed mid-lease', async () => {
    await seedIntent('entry-fence-resched', 'publish', 'global')
    const claimed = await scheduleIntentsRepository.claimPending(db, 20)
    const claimToken = claimed[0]!.nextAttemptAt

    // User reschedules while the intent is in flight.
    await scheduleIntentsRepository.upsertIntent(db, {
      entryId: 'entry-fence-resched',
      transitionType: 'publish',
      scheduledAt: '2027-01-15T00:00:00.000Z',
      tenantScope: 'global',
      status: 'pending',
    })

    const applied = await scheduleIntentsRepository.markFailed(
      db,
      'entry-fence-resched',
      'publish',
      claimToken
    )

    expect(applied).toBe(false)
    const row = await readIntent('entry-fence-resched', 'publish')
    expect(row!.status).toBe('pending')
    expect(row!.scheduled_at).toBe('2027-01-15T00:00:00.000Z') // new time survives
    expect(row!.next_attempt_at).toBeNull() // stale backoff did NOT overwrite the fresh row
    expect(row!.attempts).toBe(0)
  })

  it('fenced markFailed loses to a NEW lease from a reclaiming sweeper', async () => {
    await seedIntent('entry-fence-reclaim', 'publish', 'global')
    const first = await scheduleIntentsRepository.claimPending(db, 20)
    const staleToken = first[0]!.nextAttemptAt
    // Simulate lease expiry + a second worker reclaiming the same intent.
    await harness.execute(
      'UPDATE schedule_intents SET next_attempt_at = ?1 WHERE entry_id = ?2',
      [new Date(Date.now() + 600_000).toISOString(), 'entry-fence-reclaim']
    )

    const applied = await scheduleIntentsRepository.markDone(
      db,
      'entry-fence-reclaim',
      'publish',
      staleToken
    )

    expect(applied).toBe(false)
    const row = await readIntent('entry-fence-reclaim', 'publish')
    expect(row!.status).toBe('pending') // second worker still owns it
  })

  it('the claimer that still holds the lease completes normally (applied=true)', async () => {
    await seedIntent('entry-fence-owner', 'publish', 'global')
    const claimed = await scheduleIntentsRepository.claimPending(db, 20)
    const claimToken = claimed[0]!.nextAttemptAt

    const applied = await scheduleIntentsRepository.markDone(
      db,
      'entry-fence-owner',
      'publish',
      claimToken
    )

    expect(applied).toBe(true)
    const row = await readIntent('entry-fence-owner', 'publish')
    expect(row!.status).toBe('done')
    expect(row!.attempts).toBe(1)
    expect(row!.next_attempt_at).toBeNull()
  })

  it('unfenced markDone keeps legacy command-path semantics (no claim held)', async () => {
    // scheduling-handlers calls markDone without a claim (it never claimed);
    // those writes must still land even while a sweeper lease is active.
    await seedIntent('entry-fence-legacy', 'publish', 'global')
    await scheduleIntentsRepository.claimPending(db, 20)

    const applied = await scheduleIntentsRepository.markDone(db, 'entry-fence-legacy', 'publish')

    expect(applied).toBe(true)
    const row = await readIntent('entry-fence-legacy', 'publish')
    expect(row!.status).toBe('done')
  })
})

/**
 * Regression tests: the sweeper's MISSING-ENTRY branch must de-arm the
 * Durable Object before settling the intent.
 *
 * The entry row is gone, but the armed transition may still be live inside
 * the tenant's scheduler DO partition — markDone alone settled the intent
 * while leaving a deleted entry's scheduled publish able to fire (and retry
 * against the dead entry until TRANSITION_MAX_RETRIES). "No entry" is NOT
 * "nothing to do". And when the DO cancel FAILS, the intent must stay open
 * (backoff) for the periodic sweep to retry — a failed teardown may never
 * read as settled.
 *
 * DB half: real D1 (matches the lane's standard). DO half: a stub
 * PUBLISH_SCHEDULER namespace capturing the real scheduler.service fetches
 * (/remove POST per attempt) — no module mocking, no real Durable Object.
 */
function fakeSchedulerEnv(opts: { failWith?: number } = {}) {
  const calls: Array<{ path: string; body: Record<string, unknown>; doName: string }> = []
  const env = {
    PUBLISH_SCHEDULER: {
      idFromName: (name: string) => ({ __doName: name }),
      get: (id: { __doName: string }) => ({
        fetch: async (url: string, init?: { body?: unknown }) => {
          calls.push({
            path: new URL(url).pathname,
            body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
            doName: id.__doName,
          })
          if (opts.failWith !== undefined) {
            return new Response('scheduler unavailable', { status: opts.failWith })
          }
          return new Response(JSON.stringify({ ok: true }))
        },
      }),
    },
  } as unknown as Env
  return { env, calls }
}

describe('sweeper missing-entry teardown (real D1 + stubbed DO namespace)', () => {
  it('issues the tenant-partitioned DO cancel before settling an intent whose entry is gone', async () => {
    // No entry row is seeded: entriesRepository.findById genuinely misses.
    await seedIntent('entry-deleted', 'publish', 'tenant-acme')
    const { env, calls } = fakeSchedulerEnv()

    const result = await sweepScheduleIntents(db, env, { tenantScope: 'tenant-acme' })

    const removes = calls.filter((c) => c.path === '/remove')
    expect(removes).toHaveLength(1)
    expect(removes[0]!.body).toEqual({ entryId: 'entry-deleted', transitionType: 'publish' })
    // Teardown must target the intent tenant's DO partition, never global.
    expect(removes[0]!.doName).toBe('tenant-acme')

    expect(result.stale).toBe(1)
    expect(result.failed).toBe(0)
    const row = await readIntent('entry-deleted', 'publish')
    expect(row!.status).toBe('done')
    expect(row!.next_attempt_at).toBeNull()
  })

  it('does NOT settle the intent when the DO cancel fails; row stays open with backoff', async () => {
    await seedIntent('entry-deleted-retry', 'publish', 'tenant-acme')
    // 503: scheduler.service retries (3 attempts) then throws.
    const { env, calls } = fakeSchedulerEnv({ failWith: 503 })

    const result = await sweepScheduleIntents(db, env, { tenantScope: 'tenant-acme' })

    expect(calls.some((c) => c.path === '/remove')).toBe(true)
    expect(result.stale).toBe(0)
    expect(result.cancelled).toBe(0)
    expect(result.failed).toBe(1)
    const row = await readIntent('entry-deleted-retry', 'publish')
    // NOT settled — "could not confirm teardown" must not read as done.
    expect(row!.status).toBe('pending')
    expect(row!.next_attempt_at).not.toBeNull() // fenced markFailed wrote the backoff
    expect(row!.attempts).toBe(1)
  })
})
