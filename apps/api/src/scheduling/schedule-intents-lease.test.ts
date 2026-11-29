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
import { createRealD1, type RealD1Harness } from '../../test-utils/real-d1'
import {
  scheduleIntentsRepository,
  SCHEDULE_INTENT_CLAIM_LEASE_MS,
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