/**
 * c4-ITEM2 (MEDIUM) — an immediate publish/unpublish must de-arm the Durable
 * Object scheduler, not just rewrite the status column.
 *
 * `handleUnpublishNow` accepted `scheduled -> draft` (lifecycle.service.ts:21)
 * and wrote only `{status:'draft'}`: no publishAt clear, no DO cancel, no
 * cancelled intent. The sweeper then hits its superseded branch
 * (schedule-intents.repository.ts:344-349) and marks the intent done WITHOUT a
 * DO cancel, so reconciliation forgets the row while the DO queue keeps it —
 * and `draft -> published` is valid, so the entry publishes itself days later
 * attributed to system/scheduler.
 *
 * `handlePublishNow` had the same arm-then-override shape for `scheduled`
 * entries (publishAt kept, publish transition left armed).
 *
 * The fix reuses the durable-cancel pair that `handleCancelSchedule` already
 * performs, so the cancelled intents survive a lost DO call.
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
vi.mock('@/ai/rag.service', () => ({
  ragService: {
    indexPublishedEntry: vi.fn().mockResolvedValue(true),
    removeEntryVectors: vi.fn().mockResolvedValue(true),
  },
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

const { handlePublishNow, handleUnpublishNow } = await import(
  `../../../commands/handlers/publishing-handlers?bypass=${Date.now()}`
)

import { entriesService } from '@/entries/entries.service'
import * as schedulerService from '@/scheduling/scheduler.service'
import * as lifecycleService from '@/scheduling/lifecycle.service'
import { scheduleIntentsRepository } from '@/scheduling/schedule-intents.repository'

const mockEntries = entriesService as unknown as {
  findById: ReturnType<typeof vi.fn>
  update: ReturnType<typeof vi.fn>
}
const mockScheduler = schedulerService as unknown as {
  cancelSchedule: ReturnType<typeof vi.fn>
}
const mockLifecycle = lifecycleService as unknown as {
  validateTransition: ReturnType<typeof vi.fn>
}
const mockIntents = scheduleIntentsRepository as unknown as {
  upsertIntent: ReturnType<typeof vi.fn>
  markDone: ReturnType<typeof vi.fn>
}

const SCHEDULED_AT = '2026-10-20T00:00:00.000Z'

function makeCtx(): CommandContext {
  return {
    db: {} as unknown as Database,
    env: { PUBLISH_SCHEDULER: { idFromName: vi.fn(), get: vi.fn() } } as unknown as Env,
    actor: { userId: 'u1', source: 'admin' },
    tenantScope: 't1',
  } as unknown as CommandContext
}

function stubEntry(row: Record<string, unknown>, target: string) {
  mockEntries.findById.mockResolvedValue({ success: true, data: row as unknown })
  mockLifecycle.validateTransition.mockReturnValue({ valid: true })
  mockEntries.update.mockResolvedValue({ success: true, data: { ...row, status: target } })
}

describe('publishing handlers de-arm the scheduler (c4 item 2)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockScheduler.cancelSchedule.mockResolvedValue(undefined)
    mockIntents.upsertIntent.mockResolvedValue(undefined)
    mockIntents.markDone.mockResolvedValue(undefined)
  })

  it('unpublishNow from scheduled clears the timestamps and cancels both DO transitions', async () => {
    const ctx = makeCtx()
    stubEntry(
      { id: 'e1', collectionId: 'c1', status: 'scheduled', publishAt: SCHEDULED_AT },
      'draft'
    )

    const result = await handleUnpublishNow(ctx, { entryId: 'e1' })

    expect(result.success).toBe(true)
    expect(mockEntries.update).toHaveBeenCalledWith(
      ctx.db,
      'e1',
      { status: 'draft', publishAt: null, unpublishAt: null },
      'u1',
      undefined,
      't1'
    )
    expect(mockScheduler.cancelSchedule).toHaveBeenCalledWith(ctx.env, 'e1', 'publish', {
      tenantScope: 't1',
    })
    expect(mockScheduler.cancelSchedule).toHaveBeenCalledWith(ctx.env, 'e1', 'unpublish', {
      tenantScope: 't1',
    })
    expect(mockIntents.markDone).toHaveBeenCalledWith(ctx.db, 'e1', 'publish')
    expect(mockIntents.markDone).toHaveBeenCalledWith(ctx.db, 'e1', 'unpublish')
  })

  it('records cancelled intents BEFORE the DO call so a lost cancel is replayed', async () => {
    const ctx = makeCtx()
    stubEntry(
      { id: 'e1', collectionId: 'c1', status: 'scheduled', publishAt: SCHEDULED_AT },
      'draft'
    )

    await handleUnpublishNow(ctx, { entryId: 'e1' })

    const cancelled = mockIntents.upsertIntent.mock.calls
      .map((call) => call[1] as { transitionType: string; status: string; scheduledAt: unknown })
      .filter((i) => i.status === 'cancelled')
    expect(cancelled.map((i) => i.transitionType).sort()).toEqual(['publish', 'unpublish'])
    expect(cancelled.every((i) => i.scheduledAt === null)).toBe(true)
    // The intent must be durable before the best-effort DO call.
    expect(
      mockIntents.upsertIntent.mock.invocationCallOrder[0]
    ).toBeLessThan(mockScheduler.cancelSchedule.mock.invocationCallOrder[0] as number)
  })

  it('keeps the unpublish successful but flags schedulerSyncRequired when the DO cancel is lost', async () => {
    const ctx = makeCtx()
    stubEntry(
      { id: 'e1', collectionId: 'c1', status: 'scheduled', publishAt: SCHEDULED_AT },
      'draft'
    )
    mockScheduler.cancelSchedule.mockRejectedValue(new Error('DO unreachable'))

    const result = await handleUnpublishNow(ctx, { entryId: 'e1' })

    expect(result.success).toBe(true)
    expect(result.data).toMatchObject({ schedulerSyncRequired: true })
    // Intents stay open for the sweeper.
    expect(mockIntents.markDone).not.toHaveBeenCalled()
  })

  it('publishNow from scheduled de-arm too (symmetric arm-then-override)', async () => {
    const ctx = makeCtx()
    stubEntry(
      { id: 'e1', collectionId: 'c1', status: 'scheduled', publishAt: SCHEDULED_AT },
      'published'
    )

    const result = await handlePublishNow(ctx, { entryId: 'e1' })

    expect(result.success).toBe(true)
    expect(mockEntries.update).toHaveBeenCalledWith(
      ctx.db,
      'e1',
      { status: 'published', publishAt: null, unpublishAt: null },
      'u1',
      undefined,
      't1'
    )
    expect(mockScheduler.cancelSchedule).toHaveBeenCalledWith(ctx.env, 'e1', 'publish', {
      tenantScope: 't1',
    })
  })

  it('unpublishNow from published with a queued unpublish also de-arms', async () => {
    const ctx = makeCtx()
    stubEntry(
      { id: 'e1', collectionId: 'c1', status: 'published', unpublishAt: SCHEDULED_AT },
      'draft'
    )

    await handleUnpublishNow(ctx, { entryId: 'e1' })

    expect(mockScheduler.cancelSchedule).toHaveBeenCalledTimes(2)
    expect(mockEntries.update).toHaveBeenCalledWith(
      ctx.db,
      'e1',
      { status: 'draft', publishAt: null, unpublishAt: null },
      'u1',
      undefined,
      't1'
    )
  })

  it('never spends DO round-trips when the entry carries no schedule', async () => {
    const ctx = makeCtx()
    stubEntry({ id: 'e1', collectionId: 'c1', status: 'published', publishAt: null }, 'draft')

    await handleUnpublishNow(ctx, { entryId: 'e1' })

    expect(mockScheduler.cancelSchedule).not.toHaveBeenCalled()
    expect(mockIntents.upsertIntent).not.toHaveBeenCalled()
    expect(mockEntries.update).toHaveBeenCalledWith(
      ctx.db,
      'e1',
      { status: 'draft' },
      'u1',
      undefined,
      't1'
    )
  })

  it('does not de-arm when the status write itself failed', async () => {
    const ctx = makeCtx()
    mockEntries.findById.mockResolvedValue({
      success: true,
      data: { id: 'e1', collectionId: 'c1', status: 'scheduled', publishAt: SCHEDULED_AT },
    })
    mockLifecycle.validateTransition.mockReturnValue({ valid: true })
    mockEntries.update.mockResolvedValue({
      success: false,
      error: { code: 'VERSION_CONFLICT', message: 'stale' },
    })

    const result = await handleUnpublishNow(ctx, { entryId: 'e1' })

    expect(result.success).toBe(false)
    expect(mockScheduler.cancelSchedule).not.toHaveBeenCalled()
    expect(mockIntents.upsertIntent).not.toHaveBeenCalled()
  })
})
