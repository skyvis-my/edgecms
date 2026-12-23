import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'
import type { EntryRow } from '@/entries/entries.repository'
import type { Env } from '@/env'
import type { CommandContext, CommandHandlerResult } from '../../../commands/engine'

vi.mock('@/entries/entries.service', () => ({
  entriesService: {
    findById: vi.fn(),
    update: vi.fn(),
  },
}))

vi.mock('@/scheduling/scheduler.service', () => ({
  notifySchedule: vi.fn(),
  cancelSchedule: vi.fn(),
}))

vi.mock('@/scheduling/lifecycle.service', () => ({
  validateTransition: vi.fn(),
}))

vi.mock('@/collections/collections.repository', () => ({
  collectionsRepository: {
    findById: vi.fn(),
  },
}))

vi.mock('@/observability/logger', () => ({
  logger: {
    error: vi.fn(),
  },
}))

import { entriesService } from '@/entries/entries.service'
import { collectionsRepository } from '@/collections/collections.repository'
import { logger } from '@/observability/logger'
import * as lifecycleService from '@/scheduling/lifecycle.service'
import * as schedulerService from '@/scheduling/scheduler.service'

const { handleSchedulePublish, handleScheduleUnpublish, handleCancelSchedule } = (await import(`../../../commands/handlers/scheduling-handlers`)) as any

const mockEntriesService = entriesService as unknown as {
  findById: ReturnType<typeof vi.fn>
  update: ReturnType<typeof vi.fn>
}

const mockSchedulerService = schedulerService as unknown as {
  notifySchedule: ReturnType<typeof vi.fn>
  cancelSchedule: ReturnType<typeof vi.fn>
}

const mockCollectionsRepository = collectionsRepository as unknown as {
  findById: ReturnType<typeof vi.fn>
}

const mockLifecycleService = lifecycleService as unknown as {
  validateTransition: ReturnType<typeof vi.fn>
}
const mockLogger = logger as unknown as {
  error: ReturnType<typeof vi.fn>
}

function expectSingleEntryAudit(
  result: CommandHandlerResult,
  entryId: string,
  action: string,
  changes: Record<string, unknown>
) {
  expect(result.success).toBe(true)
  expect(result.auditEntries).toHaveLength(1)
  expect(result.auditEntries?.[0]).toMatchObject({
    entityType: 'entry',
    entityId: entryId,
    action,
    changes,
  })
}

describe('Scheduling Handlers', () => {
  let mockDb: Database
  let mockEnv: Env
  let ctx: CommandContext

  beforeEach(() => {
    mockDb = {} as Database
    mockEnv = {
      PUBLISH_SCHEDULER: {
        idFromName: vi.fn(),
        get: vi.fn(),
      },
    } as unknown as Env

    ctx = {
      db: mockDb,
      actor: { userId: 'user-123', source: 'admin' },
      env: mockEnv,
    }

    vi.clearAllMocks()
    mockCollectionsRepository.findById.mockResolvedValue({
      id: 'col-1',
      slug: 'posts',
      supportedLocales: ['en'],
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('handleSchedulePublish', () => {
    it('should schedule publish with valid transition from draft to scheduled', async () => {
      const entryId = 'entry-123'
      const publishAt = '2026-12-31T23:59:59Z'

      const mockEntry: EntryRow = {
        id: entryId,
        collectionId: 'col-1',
        slug: 'test-entry',
        status: 'draft',
        data: { title: 'Test' },
        version: 1,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
        publishAt: null,
        unpublishAt: null,
      }

      mockEntriesService.findById.mockResolvedValue({
        success: true,
        data: mockEntry,
      })

      mockLifecycleService.validateTransition.mockReturnValue({ valid: true })

      mockEntriesService.update.mockResolvedValue({
        success: true,
        data: { ...mockEntry, status: 'scheduled', publishAt, version: 2 },
      })

      mockSchedulerService.notifySchedule.mockResolvedValue(undefined)

      const result = await handleSchedulePublish(ctx, { entryId, publishAt })

      expectSingleEntryAudit(result, entryId, 'schedulePublish', {
        status: 'scheduled',
        publishAt,
      })
      expect(entriesService.update).toHaveBeenCalledWith(
        mockDb,
        entryId,
        // R39 P2: handlers canonicalize schedule timestamps to ISO-Z.
        { status: 'scheduled', publishAt: new Date(publishAt).toISOString() },
        'user-123',
        undefined,
        undefined
      )
      expect(schedulerService.notifySchedule).toHaveBeenCalledWith(
        mockEnv,
        entryId,
        'publish',
        new Date(publishAt).toISOString(),
        {
          collectionSlug: 'posts',
          locales: ['en'],
          tenantScope: undefined,
        }
      )
    })

    it('should fail with invalid transition from archived to scheduled', async () => {
      const entryId = 'entry-123'
      const publishAt = '2026-12-31T23:59:59Z'

      const mockEntry: EntryRow = {
        id: entryId,
        collectionId: 'col-1',
        slug: 'test-entry',
        status: 'archived',
        data: { title: 'Test' },
        version: 1,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
        publishAt: null,
        unpublishAt: null,
      }

      mockEntriesService.findById.mockResolvedValue({
        success: true,
        data: mockEntry,
      })

      mockLifecycleService.validateTransition.mockReturnValue({
        valid: false,
        error: "Cannot transition from 'archived' to 'scheduled'",
      })

      const result = await handleSchedulePublish(ctx, { entryId, publishAt })

      expect(result.success).toBe(false)
      expect(result.error?.code).toBe('INVALID_TRANSITION')
      expect(entriesService.update).not.toHaveBeenCalled()
      expect(schedulerService.notifySchedule).not.toHaveBeenCalled()
    })

    it('should fail when entry not found', async () => {
      const entryId = 'nonexistent'
      const publishAt = '2026-12-31T23:59:59Z'

      mockEntriesService.findById.mockResolvedValue({
        success: false,
        error: { code: 'NOT_FOUND', message: 'Entry not found' },
      })

      const result = await handleSchedulePublish(ctx, { entryId, publishAt })

      expect(result.success).toBe(false)
      expect(result.error?.code).toBe('NOT_FOUND')
      expect(entriesService.update).not.toHaveBeenCalled()
    })

    it('should succeed even if scheduler notification fails (non-blocking)', async () => {
      const entryId = 'entry-123'
      const publishAt = '2026-12-31T23:59:59Z'

      const mockEntry: EntryRow = {
        id: entryId,
        collectionId: 'col-1',
        slug: 'test-entry',
        status: 'draft',
        data: { title: 'Test' },
        version: 1,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
        publishAt: null,
        unpublishAt: null,
      }

      mockEntriesService.findById.mockResolvedValue({
        success: true,
        data: mockEntry,
      })

      mockLifecycleService.validateTransition.mockReturnValue({ valid: true })

      mockEntriesService.update.mockResolvedValue({
        success: true,
        data: { ...mockEntry, status: 'scheduled', publishAt, version: 2 },
      })

      mockSchedulerService.notifySchedule.mockRejectedValue(new Error('DO unavailable'))

      const result = await handleSchedulePublish(ctx, { entryId, publishAt })

      expect(result.success).toBe(true)
      expect(mockLogger.error).toHaveBeenCalledWith(
        'scheduler_notification_failed',
        expect.objectContaining({
          error: 'DO unavailable',
        })
      )
    })
  })

  describe('handleScheduleUnpublish', () => {
    it('should schedule unpublish on a published entry', async () => {
      const entryId = 'entry-123'
      const unpublishAt = '2026-12-31T23:59:59Z'

      const mockEntry: EntryRow = {
        id: entryId,
        collectionId: 'col-1',
        slug: 'test-entry',
        status: 'published',
        data: { title: 'Test' },
        version: 1,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
        publishAt: null,
        unpublishAt: null,
      }

      mockEntriesService.findById.mockResolvedValue({
        success: true,
        data: mockEntry,
      })

      mockEntriesService.update.mockResolvedValue({
        success: true,
        data: { ...mockEntry, unpublishAt, version: 2 },
      })

      mockSchedulerService.notifySchedule.mockResolvedValue(undefined)

      const result = await handleScheduleUnpublish(ctx, { entryId, unpublishAt })

      expectSingleEntryAudit(result, entryId, 'scheduleUnpublish', { unpublishAt })
      expect(entriesService.update).toHaveBeenCalledWith(
        mockDb,
        entryId,
        // R39 P2: handlers canonicalize schedule timestamps to ISO-Z.
        { unpublishAt: new Date(unpublishAt).toISOString(), status: 'published' },
        'user-123',
        undefined,
        undefined
      )
      expect(schedulerService.notifySchedule).toHaveBeenCalledWith(
        mockEnv,
        entryId,
        'unpublish',
        new Date(unpublishAt).toISOString(),
        {
          collectionSlug: 'posts',
          locales: ['en'],
          tenantScope: undefined,
        }
      )
    })

    it('should fail when entry is not published', async () => {
      const entryId = 'entry-123'
      const unpublishAt = '2026-12-31T23:59:59Z'

      const mockEntry: EntryRow = {
        id: entryId,
        collectionId: 'col-1',
        slug: 'test-entry',
        status: 'draft',
        data: { title: 'Test' },
        version: 1,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
        publishAt: null,
        unpublishAt: null,
      }

      mockEntriesService.findById.mockResolvedValue({
        success: true,
        data: mockEntry,
      })

      const result = await handleScheduleUnpublish(ctx, { entryId, unpublishAt })

      expect(result.success).toBe(false)
      expect(result.error?.code).toBe('INVALID_TRANSITION')
      expect(result.error?.message).toContain('published entries')
      expect(entriesService.update).not.toHaveBeenCalled()
    })
  })

  describe('handleCancelSchedule', () => {
    it('should cancel scheduled publish and transition to draft', async () => {
      const entryId = 'entry-123'

      const mockEntry: EntryRow = {
        id: entryId,
        collectionId: 'col-1',
        slug: 'test-entry',
        status: 'scheduled',
        data: { title: 'Test' },
        version: 1,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
        publishAt: '2026-12-31T23:59:59Z',
        unpublishAt: null,
      }

      mockEntriesService.findById.mockResolvedValue({
        success: true,
        data: mockEntry,
      })

      mockLifecycleService.validateTransition.mockReturnValue({ valid: true })

      mockEntriesService.update.mockResolvedValue({
        success: true,
        data: { ...mockEntry, status: 'draft', publishAt: null, version: 2 },
      })

      mockSchedulerService.cancelSchedule.mockResolvedValue(undefined)

      const result = await handleCancelSchedule(ctx, { entryId })

      expectSingleEntryAudit(result, entryId, 'cancelSchedule', {
        status: 'draft',
        publishAt: null,
        unpublishAt: null,
      })
      expect(entriesService.update).toHaveBeenCalledWith(
        mockDb,
        entryId,
        { status: 'draft', publishAt: null, unpublishAt: null },
        'user-123',
        undefined,
        undefined
      )
      expect(schedulerService.cancelSchedule).toHaveBeenCalledTimes(2)
    })

    it('should cancel scheduled unpublish without changing published status', async () => {
      const entryId = 'entry-123'

      const mockEntry: EntryRow = {
        id: entryId,
        collectionId: 'col-1',
        slug: 'test-entry',
        status: 'published',
        data: { title: 'Test' },
        version: 1,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
        publishAt: null,
        unpublishAt: '2026-12-31T23:59:59Z',
      }

      mockEntriesService.findById.mockResolvedValue({
        success: true,
        data: mockEntry,
      })

      mockEntriesService.update.mockResolvedValue({
        success: true,
        data: { ...mockEntry, unpublishAt: null, version: 2 },
      })

      mockSchedulerService.cancelSchedule.mockResolvedValue(undefined)

      const result = await handleCancelSchedule(ctx, { entryId })

      expect(result.success).toBe(true)
      expect(result.auditEntries?.[0].changes).toMatchObject({
        publishAt: null,
        unpublishAt: null,
      })
      expect(entriesService.update).toHaveBeenCalledWith(
        mockDb,
        entryId,
        { publishAt: null, unpublishAt: null },
        'user-123',
        undefined,
        undefined
      )
    })
  })
})
