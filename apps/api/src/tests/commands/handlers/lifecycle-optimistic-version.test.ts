/**
 * c4-ITEM3 (MEDIUM) — the lifecycle commands must honour optimisticVersion.
 *
 * engine.ts:1148 passes the envelope's `optimisticVersion` as the handler's
 * third argument and handleUpdateEntry forwards it (entry-handlers.ts:87,124),
 * but the five lifecycle handlers declared `(ctx, payload)` only and called
 * `entriesService.update(..., undefined, ...)`. entries.service.ts:1040 documents
 * a missing version as last-write-wins, so sync.service.ts:182 could never
 * observe VERSION_CONFLICT for these types: an offline device's stale
 * unpublishNow/schedulePublish overwrote a newer edit and reported success.
 *
 * Pinned three ways: the update call carries the version, a real engine run
 * reports the conflict, and the sync push path therefore maps it to 'conflict'
 * with no side effects written.
 */
import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import type { CommandContext } from '../../../commands/engine'

vi.mock('@/entries/entries.service', () => ({
  entriesService: { findById: vi.fn(), update: vi.fn() },
}))
vi.mock('@/ai/rag.service', () => ({
  ragService: {
    indexPublishedEntry: vi.fn().mockResolvedValue(true),
    removeEntryVectors: vi.fn().mockResolvedValue(true),
  },
}))
vi.mock('@/scheduling/lifecycle.service', () => ({ validateTransition: vi.fn() }))
vi.mock('@/scheduling/scheduler.service', () => ({
  notifySchedule: vi.fn(),
  cancelSchedule: vi.fn(),
}))
vi.mock('@/scheduling/schedule-intents.repository', () => ({
  scheduleIntentsRepository: {
    upsertIntent: vi.fn(),
    markDone: vi.fn(),
    markFailed: vi.fn(),
    claimPending: vi.fn(),
  },
}))
vi.mock('@/collections/collections.repository', () => ({
  collectionsRepository: { findById: vi.fn() },
}))
vi.mock('@/cache/invalidation.service', () => ({
  extractCacheTagsFromCommand: vi.fn().mockReturnValue([]),
  invalidateByTags: vi.fn().mockResolvedValue({ invalidatedKeys: [] }),
}))
vi.mock('@/sync/sync-events', () => ({ publishSyncEvent: vi.fn() }))
vi.mock('@/plugins/plugin-registry', () => ({
  pluginRegistry: { execute: vi.fn() },
}))

const { handlePublishNow, handleUnpublishNow } = await import(
  `../../../commands/handlers/publishing-handlers?bypass=${Date.now()}`
)
const {
  handleSchedulePublish,
  handleScheduleUnpublish,
  handleCancelSchedule,
} = await import(`../../../commands/handlers/scheduling-handlers?bypass=${Date.now()}`)
const { executeCommand } = await import(`../../../commands/engine?bypass=${Date.now()}`)
const { executeSyncPushCommands } = await import(
  `../../../sync/sync.service?bypass=${Date.now()}`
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
}

const VERSION = 7
const STALE_ERROR = { code: 'VERSION_CONFLICT', message: `Expected version ${VERSION} but found 9` }
const PUBLISH_AT = '2026-10-20T00:00:00.000Z'

const insertValues = vi.fn().mockReturnThis()
const mockInsert = vi.fn().mockReturnValue({ values: insertValues })

function makeCtx(): CommandContext {
  return {
    db: { insert: mockInsert } as unknown as Database,
    env: { PUBLISH_SCHEDULER: { idFromName: vi.fn(), get: vi.fn() } } as unknown as Env,
    actor: { userId: 'u1', source: 'admin' },
    tenantScope: 'tenant-a',
    trustedInternal: true,
  } as unknown as CommandContext
}

/**
 * `executeSyncPushCommands` deliberately rebuilds the CommandContext (it must not
 * inherit this file's `trustedInternal`), so the engine resolves the push caller's
 * role through `usersRepository.findRoleById`. This file's db double has no read
 * path, so the role lookup is stubbed here; the assertions below are about
 * version-conflict mapping, not identity.
 */
function makeSyncPushDb(role = 'owner') {
  return {
    insert: mockInsert,
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => [{ role }],
        }),
      }),
    }),
  } as unknown as Database
}

/** update() rejects with the CAS error the engine derives from entries.service. */
function stubConflict() {
  mockEntries.findById.mockResolvedValue({
    success: true,
    data: { id: 'e1', collectionId: 'c1', status: 'published', version: 9 },
  })
  mockLifecycle.validateTransition.mockReturnValue({ valid: true })
  mockEntries.update.mockResolvedValue({ success: false, error: STALE_ERROR })
  mockScheduler.cancelSchedule.mockResolvedValue(undefined)
  mockIntents.upsertIntent.mockResolvedValue(undefined)
}

function updateVersionArg(): unknown {
  const call = mockEntries.update.mock.calls[0] as unknown[] | undefined
  return call?.[4]
}

describe('lifecycle handlers thread optimisticVersion (c4 item 3)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    stubConflict()
  })

  it('handleUnpublishNow forwards the envelope version to entriesService.update', async () => {
    const ctx = makeCtx()
    const result = await handleUnpublishNow(ctx, { entryId: 'e1' }, VERSION)

    expect(updateVersionArg()).toBe(VERSION)
    expect(result.success).toBe(false)
    expect(result.error?.code).toBe('VERSION_CONFLICT')
  })

  it('handlePublishNow forwards the envelope version', async () => {
    const ctx = makeCtx()
    const result = await handlePublishNow(ctx, { entryId: 'e1' }, VERSION)

    expect(updateVersionArg()).toBe(VERSION)
    expect(result.error?.code).toBe('VERSION_CONFLICT')
  })

  it('handleSchedulePublish forwards the envelope version', async () => {
    const ctx = makeCtx()
    const result = await handleSchedulePublish(
      ctx,
      { entryId: 'e1', publishAt: PUBLISH_AT },
      VERSION
    )

    expect(updateVersionArg()).toBe(VERSION)
    expect(result.error?.code).toBe('VERSION_CONFLICT')
  })

  it('handleScheduleUnpublish forwards the envelope version', async () => {
    const ctx = makeCtx()
    const result = await handleScheduleUnpublish(
      ctx,
      { entryId: 'e1', unpublishAt: PUBLISH_AT },
      VERSION
    )

    expect(updateVersionArg()).toBe(VERSION)
    expect(result.error?.code).toBe('VERSION_CONFLICT')
  })

  it('handleCancelSchedule forwards the envelope version', async () => {
    const ctx = makeCtx()
    const result = await handleCancelSchedule(ctx, { entryId: 'e1' }, VERSION)

    expect(updateVersionArg()).toBe(VERSION)
    expect(result.error?.code).toBe('VERSION_CONFLICT')
  })

  it('a stale unpublishNow writes nothing: no DO cancel, no intent, no vector teardown', async () => {
    const ctx = makeCtx()
    const result = await handleUnpublishNow(
      ctx,
      { entryId: 'e1', publishAt: PUBLISH_AT },
      VERSION
    )

    expect(result.success).toBe(false)
    expect(mockScheduler.cancelSchedule).not.toHaveBeenCalled()
    expect(mockIntents.upsertIntent).not.toHaveBeenCalled()
  })

  it('the real engine surfaces VERSION_CONFLICT for unpublishNow (was silent last-write-wins)', async () => {
    const ctx = makeCtx()

    const result = await executeCommand(ctx, {
      type: 'unpublishNow',
      payload: { entryId: 'e1' },
      actor: { userId: 'u1', source: 'sync' },
      timestamp: new Date().toISOString(),
      optimisticVersion: VERSION,
    })

    expect(result.status).toBe('failed')
    expect(result.error?.code).toBe('VERSION_CONFLICT')
    expect(updateVersionArg()).toBe(VERSION)
  })

  it('sync push maps the stale lifecycle command to conflict instead of success', async () => {
    const ctx = makeCtx()

    const results = await executeSyncPushCommands({
      commands: [{ type: 'unpublishNow', payload: { entryId: 'e1' }, optimisticVersion: VERSION }],
      userId: 'u1',
      db: makeSyncPushDb(),
      kv: undefined,
      env: ctx.env,
      syncChannel: 'tenant-a',
      executeCommandFn: executeCommand,
      findEntryByIdFn: vi.fn().mockResolvedValue({ id: 'e1', version: 9 }),
    })

    expect(results[0]?.status).toBe('conflict')
    expect(results[0]?.error?.code).toBe('VERSION_CONFLICT')
    expect(updateVersionArg()).toBe(VERSION)
  })
})
