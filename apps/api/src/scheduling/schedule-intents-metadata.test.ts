/**
 * Regression tests: the schedule-intent sweeper must forward version-bump
 * metadata (collectionSlug + locales) to the scheduler DO.
 *
 * Without it, a sweeper-recovered publish/unpublish executes the transition
 * but the DO skips kvService.incrementVersion — cached public reads stay
 * stale. The live schedule handler already sends this metadata; the sweeper
 * must match it.
 */

import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'
import type { Env } from '@/env'

vi.mock('./scheduler.service', () => ({
  notifySchedule: vi.fn(),
  cancelSchedule: vi.fn(),
}))

vi.mock('@/entries/entries.repository', () => ({
  entriesRepository: { findById: vi.fn() },
}))

vi.mock('@/collections/collections.repository', () => ({
  collectionsRepository: { findById: vi.fn() },
}))

vi.mock('@/observability/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}))

import {
  scheduleIntentsRepository,
  sweepScheduleIntents,
} from './schedule-intents.repository'
import { entriesRepository } from '@/entries/entries.repository'
import { collectionsRepository } from '@/collections/collections.repository'
import * as schedulerService from './scheduler.service'

const mockEntries = entriesRepository as unknown as { findById: ReturnType<typeof vi.fn> }
const mockCollections = collectionsRepository as unknown as { findById: ReturnType<typeof vi.fn> }
const mockScheduler = schedulerService as unknown as {
  notifySchedule: ReturnType<typeof vi.fn>
  cancelSchedule: ReturnType<typeof vi.fn>
}

const INTENT = {
  id: 'i1',
  entryId: 'e1',
  transitionType: 'publish',
  scheduledAt: '2026-12-01T00:00:00.000Z',
  tenantScope: 't1',
  status: 'pending',
  attempts: 0,
  nextAttemptAt: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
}

describe('sweeper metadata forwarding', () => {
  const env = { PUBLISH_SCHEDULER: {} } as unknown as Env
  const db = {} as Database

  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(scheduleIntentsRepository, 'claimPending').mockResolvedValue([INTENT] as never)
    vi.spyOn(scheduleIntentsRepository, 'markDone').mockResolvedValue(undefined)
    mockEntries.findById.mockResolvedValue({
      id: 'e1',
      collectionId: 'col-1',
      status: 'scheduled',
      publishAt: '2026-12-01T00:00:00.000Z',
      unpublishAt: null,
    })
    mockCollections.findById.mockResolvedValue({
      id: 'col-1',
      slug: 'posts',
      supportedLocales: ['en', 'fr'],
      tenantId: 't1',
    })
    mockScheduler.notifySchedule.mockResolvedValue(undefined)
  })

  it('forwards collectionSlug, locales and tenantScope to notifySchedule', async () => {
    const result = await sweepScheduleIntents(db, env, { tenantScope: 't1' })

    expect(result.notified).toBe(1)
    expect(mockCollections.findById).toHaveBeenCalledWith(db, 'col-1', 't1')
    expect(mockScheduler.notifySchedule).toHaveBeenCalledWith(
      env,
      'e1',
      'publish',
      '2026-12-01T00:00:00.000Z',
      { collectionSlug: 'posts', locales: ['en', 'fr'], tenantScope: 't1' }
    )
  })

  it('still re-notifies with tenantScope when the collection lookup fails', async () => {
    mockCollections.findById.mockRejectedValue(new Error('D1 down'))

    const result = await sweepScheduleIntents(db, env)

    expect(result.notified).toBe(1)
    expect(mockScheduler.notifySchedule).toHaveBeenCalledWith(
      env,
      'e1',
      'publish',
      '2026-12-01T00:00:00.000Z',
      { tenantScope: 't1' }
    )
  })

  it('omits locale metadata when the collection has no supported locales', async () => {
    mockCollections.findById.mockResolvedValue({ id: 'col-1', slug: 'pages', supportedLocales: [] })

    await sweepScheduleIntents(db, env)

    expect(mockScheduler.notifySchedule).toHaveBeenCalledWith(
      env,
      'e1',
      'publish',
      '2026-12-01T00:00:00.000Z',
      { collectionSlug: 'pages', tenantScope: 't1' }
    )
  })
})