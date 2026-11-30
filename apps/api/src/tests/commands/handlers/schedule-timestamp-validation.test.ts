/**
 * c4-ITEM4a (MEDIUM) — an unparseable schedule timestamp must be rejected by the
 * schedule commands, not stored.
 *
 * `publishAt`/`unpublishAt` arrive unvalidated: packages/schemas gives date
 * strings no format, commands.controller.ts bounds the body as
 * `Record(String, Unknown)`, and the handlers cast `as { publishAt: string }`.
 * The DO refuses a bad value at /add (publish-scheduler.do.ts) but the command
 * still reported success because the notify is detached and swallowed, and the
 * intent row kept the garbage: markFailed only pushes nextAttemptAt, `attempts`
 * is uncapped and claimPending orders by createdAt, so a poison row permanently
 * occupies one of the sweeper's 50 slots for every tenant.
 */
import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import type { CommandContext } from '../../../commands/engine'

vi.mock('@/entries/entries.service', () => ({
  entriesService: { findById: vi.fn(), update: vi.fn() },
}))
vi.mock('@/scheduling/scheduler.service', () => ({
  notifySchedule: vi.fn(),
  cancelSchedule: vi.fn(),
}))
vi.mock('@/scheduling/lifecycle.service', () => ({ validateTransition: vi.fn() }))
vi.mock('@/collections/collections.repository', () => ({
  collectionsRepository: { findById: vi.fn() },
}))
vi.mock('@/scheduling/schedule-intents.repository', () => ({
  scheduleIntentsRepository: {
    upsertIntent: vi.fn(),
    markDone: vi.fn(),
    markFailed: vi.fn(),
    claimPending: vi.fn(),
  },
}))
vi.mock('@/observability/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}))

const { handleSchedulePublish, handleScheduleUnpublish } = await import(
  `../../../commands/handlers/scheduling-handlers?bypass=${Date.now()}`
)

import { entriesService } from '@/entries/entries.service'
import * as schedulerService from '@/scheduling/scheduler.service'
import * as lifecycleService from '@/scheduling/lifecycle.service'
import { scheduleIntentsRepository } from '@/scheduling/schedule-intents.repository'
import { logger } from '@/observability/logger'

const mockEntries = entriesService as unknown as {
  findById: ReturnType<typeof vi.fn>
  update: ReturnType<typeof vi.fn>
}
const mockScheduler = schedulerService as unknown as {
  notifySchedule: ReturnType<typeof vi.fn>
}
const mockLifecycle = lifecycleService as unknown as {
  validateTransition: ReturnType<typeof vi.fn>
}
const mockIntents = scheduleIntentsRepository as unknown as {
  upsertIntent: ReturnType<typeof vi.fn>
}
const mockLogger = logger as unknown as { warn: ReturnType<typeof vi.fn> }

const GARBAGE_VALUES: Array<[string, unknown]> = [
  ['non-date string', 'tomorrow-ish'],
  ['empty string', ''],
  ['missing', undefined],
  ['wrong type (number)', 1764892800000],
  ['overflow year', '+275761-01-01T00:00:00.000Z'],
]

function makeCtx(): CommandContext {
  return {
    db: {} as unknown as Database,
    env: { PUBLISH_SCHEDULER: { idFromName: vi.fn(), get: vi.fn() } } as unknown as Env,
    actor: { userId: 'u1', source: 'admin' },
    tenantScope: 't1',
  } as unknown as CommandContext
}

function stubHappyPath(status: string) {
  mockEntries.findById.mockResolvedValue({
    success: true,
    data: { id: 'e1', collectionId: 'c1', status },
  })
  mockLifecycle.validateTransition.mockReturnValue({ valid: true })
  mockEntries.update.mockResolvedValue({ success: true, data: { id: 'e1', status } })
  mockScheduler.notifySchedule.mockResolvedValue(undefined)
  mockIntents.upsertIntent.mockResolvedValue(undefined)
}

describe('schedule handlers reject an unparseable timestamp (c4 item 4)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    stubHappyPath('draft')
  })

  it.each(GARBAGE_VALUES)(
    'schedulePublish rejects %s with nothing written and no DO notify',
    async (_label, publishAt) => {
      const ctx = makeCtx()

      const result = await handleSchedulePublish(ctx, { entryId: 'e1', publishAt })

      expect(result.success).toBe(false)
      expect(result.error?.code).toBe('VALIDATION_ERROR')
      expect(mockEntries.findById).not.toHaveBeenCalled()
      expect(mockEntries.update).not.toHaveBeenCalled()
      expect(mockIntents.upsertIntent).not.toHaveBeenCalled()
      expect(mockScheduler.notifySchedule).not.toHaveBeenCalled()
      expect(mockLogger.warn).toHaveBeenCalledWith(
        'schedule_publish_at_invalid',
        expect.objectContaining({ entryId: 'e1' })
      )
    }
  )

  it.each(GARBAGE_VALUES)(
    'scheduleUnpublish rejects %s with nothing written and no DO notify',
    async (_label, unpublishAt) => {
      stubHappyPath('published')
      const ctx = makeCtx()

      const result = await handleScheduleUnpublish(ctx, { entryId: 'e1', unpublishAt })

      expect(result.success).toBe(false)
      expect(result.error?.code).toBe('VALIDATION_ERROR')
      expect(mockEntries.findById).not.toHaveBeenCalled()
      expect(mockEntries.update).not.toHaveBeenCalled()
      expect(mockIntents.upsertIntent).not.toHaveBeenCalled()
      expect(mockScheduler.notifySchedule).not.toHaveBeenCalled()
      expect(mockLogger.warn).toHaveBeenCalledWith(
        'schedule_unpublish_at_invalid',
        expect.objectContaining({ entryId: 'e1' })
      )
    }
  )

  it('still accepts a real ISO timestamp (the guard is not a blanket refusal)', async () => {
    const ctx = makeCtx()

    const result = await handleSchedulePublish(ctx, {
      entryId: 'e1',
      publishAt: '2026-10-20T00:00:00.000Z',
    })

    expect(result.success).toBe(true)
    expect(mockScheduler.notifySchedule).toHaveBeenCalled()
    expect(mockIntents.upsertIntent).toHaveBeenCalledTimes(1)
  })

  it('never defaults a missing timestamp to now or a shared bucket', async () => {
    const ctx = makeCtx()

    const result = await handleSchedulePublish(ctx, { entryId: 'e1' })

    expect(result.success).toBe(false)
    expect(mockEntries.update).not.toHaveBeenCalled()
  })
})
