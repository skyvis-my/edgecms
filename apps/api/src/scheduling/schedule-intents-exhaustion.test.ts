/**
 * R7 defect 3 (MEDIUM): no attempts bound on schedule-intent rows.
 *
 * markFailed only pushes `attempts + 1` (which nothing read) and
 * nextAttemptAt = now + 5min FOREVER, and claimPending orders by
 * asc(createdAt) with a bounded limit — so once >= limit permanently-failing
 * old intents accumulate, every newer intent is starved by the same oldest
 * rows (scheduling-handlers.ts:130-134 documents this exact starvation
 * shape for invalid timestamps). Fix: bound the claim on attempts and
 * log/meter the rows that crossed the bound, instead of hiding them.
 *
 * DB: real D1 harness (createRealD1), the schedule-intents lane standard.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import type { Env } from '@/env'
import { getMetric, resetMetrics } from '@/observability/metrics'
import { createRealD1, type RealD1Harness } from '../../test-utils/real-d1'

vi.mock('@/observability/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}))

import { logger } from '@/observability/logger'
import {
  scheduleIntentsRepository,
  SCHEDULE_INTENT_MAX_ATTEMPTS,
  sweepScheduleIntents,
} from './schedule-intents.repository'

const mockLogger = logger as unknown as { error: ReturnType<typeof vi.fn> }

let harness: RealD1Harness
let db: Database

beforeEach(async () => {
  vi.clearAllMocks()
  resetMetrics()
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
  createdAt?: string
): Promise<void> {
  await scheduleIntentsRepository.upsertIntent(db, {
    entryId,
    transitionType,
    scheduledAt: '2026-12-01T00:00:00.000Z',
    tenantScope,
    status: 'pending',
  })
  if (createdAt) {
    await harness.execute('UPDATE schedule_intents SET created_at = ?1 WHERE entry_id = ?2', [
      createdAt,
      entryId,
    ])
  }
}

async function forceAttempts(entryId: string, attempts: number): Promise<void> {
  await harness.execute('UPDATE schedule_intents SET attempts = ?1 WHERE entry_id = ?2', [
    attempts,
    entryId,
  ])
}

describe('claimPending attempts bound', () => {
  it('never claims an open intent whose attempts reached the bound', async () => {
    await seedIntent('entry-poison', 'publish', 'global')
    await forceAttempts('entry-poison', SCHEDULE_INTENT_MAX_ATTEMPTS)

    expect(await scheduleIntentsRepository.claimPending(db, 20)).toEqual([])

    // Below the bound it is still claimable (the bound is a cap, not a kill).
    await forceAttempts('entry-poison', SCHEDULE_INTENT_MAX_ATTEMPTS - 1)
    const claimed = await scheduleIntentsRepository.claimPending(db, 20)
    expect(claimed.map((r) => r.entryId)).toEqual(['entry-poison'])
  })

  it('permanently-failing old intents cannot starve a newer one at limit=1', async () => {
    // The poison row is OLDER (createdAt asc ordering) and over the bound.
    await seedIntent('entry-poison', 'publish', 'global', '2020-01-01T00:00:00.000Z')
    await forceAttempts('entry-poison', SCHEDULE_INTENT_MAX_ATTEMPTS + 5)
    await seedIntent('entry-fresh', 'unpublish', 'global', '2020-06-01T00:00:00.000Z')

    const claimed = await scheduleIntentsRepository.claimPending(db, 1)

    expect(claimed.map((r) => r.entryId)).toEqual(['entry-fresh'])
  })
})

describe('exhausted intent observability', () => {
  it('sweep logs and meters rows past the bound that claimPending now skips', async () => {
    await seedIntent('entry-exhausted', 'publish', 'tenant-acme', '2020-01-01T00:00:00.000Z')
    await forceAttempts('entry-exhausted', SCHEDULE_INTENT_MAX_ATTEMPTS)
    // The exhausted report is gated on claimed > 0 (idle sweeps skip the
    // scan); seed one claimable intent so the sweep reports.
    await seedIntent('entry-claimable', 'publish', 'tenant-acme', '2020-02-01T00:00:00.000Z')
    const env = { PUBLISH_SCHEDULER: {} } as unknown as Env

    const result = await sweepScheduleIntents(db, env)

    expect(result.claimed).toBe(1)
    const exhausted = mockLogger.error.mock.calls.filter((c) => c[0] === 'schedule_intent_exhausted')
    expect(exhausted).toHaveLength(1)
    expect(exhausted[0]?.[1]).toEqual(
      expect.objectContaining({
        entryId: 'entry-exhausted',
        transitionType: 'publish',
        tenantScope: 'tenant-acme',
        attempts: SCHEDULE_INTENT_MAX_ATTEMPTS,
      })
    )
    expect(
      getMetric('schedule_intents_exhausted_total', { transition_type: 'publish' })
    ).toBeGreaterThanOrEqual(1)
  })

  it('findExhaustedOpen returns only open rows at/above the bound, capped', async () => {
    await seedIntent('entry-open-exhausted', 'publish', 'global')
    await forceAttempts('entry-open-exhausted', SCHEDULE_INTENT_MAX_ATTEMPTS)
    await seedIntent('entry-done', 'publish', 'global')
    await forceAttempts('entry-done', SCHEDULE_INTENT_MAX_ATTEMPTS)
    await harness.execute("UPDATE schedule_intents SET status = 'done' WHERE entry_id = ?1", [
      'entry-done',
    ])
    await seedIntent('entry-young', 'unpublish', 'global')

    const rows = await scheduleIntentsRepository.findExhaustedOpen(db, 10)

    expect(rows.map((r) => r.entryId)).toEqual(['entry-open-exhausted'])
  })
})
