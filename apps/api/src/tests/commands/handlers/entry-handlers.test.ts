import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'
import type { CommandContext } from '../../../commands/engine'

vi.mock('@/entries/entries.service', () => ({
  entriesService: {
    create: vi.fn(),
    update: vi.fn(),
    deleteById: vi.fn(),
    findAll: vi.fn(),
  },
}))

import { entriesService } from '@/entries/entries.service'

// Dynamic import to bypass cache/mock from other tests
const {
  handleBulkUpdate,
  handleCreateEntry,
  handleDeleteEntry,
  handleUpdateEntry,
  handleUpdateSingleton,
} = await import(`../../../commands/handlers/entry-handlers?bypass=${Date.now()}`)

const mockService = entriesService as unknown as {
  create: ReturnType<typeof vi.fn>
  update: ReturnType<typeof vi.fn>
  deleteById: ReturnType<typeof vi.fn>
  findAll: ReturnType<typeof vi.fn>
}

describe('entry-handlers', () => {
  let ctx: CommandContext

  beforeEach(() => {
    vi.clearAllMocks()
    ctx = {
      db: {} as unknown as Database,
      actor: { userId: 'user1', source: 'admin' },
    }
  })

  describe('handleCreateEntry', () => {
    it('creates an entry and returns audit entry', async () => {
      mockService.create.mockResolvedValue({
        success: true,
        data: { id: 'e1', slug: 'test', status: 'draft' } as unknown,
      })

      const result = await handleCreateEntry(ctx, {
        collectionId: 'c1',
        data: { title: 'Test' },
      })

      expect(result.success).toBe(true)
      expect(result.auditEntries).toHaveLength(1)
      expect(result.auditEntries?.[0].action).toBe('create')
      expect(result.auditEntries?.[0].entityType).toBe('entry')
    })

    it('returns error when service fails', async () => {
      mockService.create.mockResolvedValue({
        success: false,
        error: { code: 'NOT_FOUND', message: 'Collection not found' },
      })

      const result = await handleCreateEntry(ctx, {
        collectionId: 'bad',
        data: {},
      })

      expect(result.success).toBe(false)
      expect(result.error?.code).toBe('NOT_FOUND')
    })
  })

  describe('handleUpdateEntry', () => {
    it('updates an entry and returns audit entry', async () => {
      mockService.update.mockResolvedValue({
        success: true,
        data: { id: 'e1', version: 2 } as unknown,
      })

      const result = await handleUpdateEntry(ctx, {
        entryId: 'e1',
        data: { title: 'Updated' },
      })

      expect(result.success).toBe(true)
      expect(result.auditEntries).toHaveLength(1)
      expect(result.auditEntries?.[0].action).toBe('update')
    })

    it('performs optimistic version check', async () => {
      mockService.update.mockResolvedValue({
        success: false,
        error: { code: 'VERSION_CONFLICT', message: 'stale version' },
      })

      const result = await handleUpdateEntry(ctx, { entryId: 'e1', data: {} }, 2)

      expect(result.success).toBe(false)
      expect(result.error?.code).toBe('VERSION_CONFLICT')
    })

    it('passes version check when versions match', async () => {
      mockService.update.mockResolvedValue({
        success: true,
        data: { id: 'e1', version: 3 } as unknown,
      })

      const result = await handleUpdateEntry(ctx, { entryId: 'e1', data: { title: 'Test' } }, 2)

      expect(result.success).toBe(true)
      expect(mockService.update).toHaveBeenCalledWith(
        ctx.db,
        'e1',
        { slug: undefined, status: undefined, data: { title: 'Test' } },
        'user1',
        2,
        undefined
      )
    })

    it('returns NOT_FOUND during version check if entry missing', async () => {
      mockService.update.mockResolvedValue({
        success: false,
        error: { code: 'NOT_FOUND', message: 'Entry not found' },
      })

      const result = await handleUpdateEntry(ctx, { entryId: 'missing', data: {} }, 1)

      expect(result.success).toBe(false)
      expect(result.error?.code).toBe('NOT_FOUND')
    })
  })

  describe('handleDeleteEntry', () => {
    it('deletes an entry and returns audit entry', async () => {
      mockService.deleteById.mockResolvedValue({
        success: true,
        data: { id: 'e1' },
      })

      const result = await handleDeleteEntry(ctx, { entryId: 'e1' })

      expect(result.success).toBe(true)
      expect(result.auditEntries).toHaveLength(1)
      expect(result.auditEntries?.[0].action).toBe('delete')
    })

    it('returns error when entry not found', async () => {
      mockService.deleteById.mockResolvedValue({
        success: false,
        error: { code: 'NOT_FOUND', message: 'Entry not found' },
      })

      const result = await handleDeleteEntry(ctx, { entryId: 'missing' })
      expect(result.success).toBe(false)
    })
  })

  describe('tenant isolation', () => {
    it('passes tenant scope to update and delete calls', async () => {
      ctx.tenantScope = 'tenant-a'
      mockService.update.mockResolvedValue({
        success: false,
        error: { code: 'NOT_FOUND', message: "Entry 'e2' not found" },
      })
      mockService.deleteById.mockResolvedValue({
        success: false,
        error: { code: 'NOT_FOUND', message: "Entry 'e2' not found" },
      })

      const updateResult = await handleUpdateEntry(ctx, { entryId: 'e2', data: { title: 'X' } })
      const deleteResult = await handleDeleteEntry(ctx, { entryId: 'e2' })

      expect(updateResult.success).toBe(false)
      expect(deleteResult.success).toBe(false)
      expect(mockService.update).toHaveBeenCalledWith(
        ctx.db,
        'e2',
        { slug: undefined, status: undefined, data: { title: 'X' } },
        'user1',
        undefined,
        'tenant-a'
      )
      expect(mockService.deleteById).toHaveBeenCalledWith(ctx.db, 'e2', 'tenant-a')
    })
  })

  describe('handleBulkUpdate', () => {
    it('updates multiple entries and produces audit entries', async () => {
      mockService.update
        .mockResolvedValueOnce({ success: true, data: { id: 'e1' } as unknown })
        .mockResolvedValueOnce({ success: true, data: { id: 'e2' } as unknown })

      const result = await handleBulkUpdate(ctx, {
        entryIds: ['e1', 'e2'],
        updates: { status: 'published' },
      })

      expect(result.success).toBe(true)
      expect(result.auditEntries).toHaveLength(2)
      expect(result.data?.totalUpdated).toBe(2)
      expect(result.data?.totalFailed).toBe(0)
    })

    it('collects errors for failed entries', async () => {
      mockService.update
        .mockResolvedValueOnce({ success: true, data: { id: 'e1' } as unknown })
        .mockResolvedValueOnce({
          success: false,
          error: { code: 'NOT_FOUND', message: 'Entry not found' },
        })

      const result = await handleBulkUpdate(ctx, {
        entryIds: ['e1', 'e2'],
        updates: { status: 'published' },
      })

      // Partial success
      expect(result.success).toBe(true)
      expect(result.data?.totalUpdated).toBe(1)
      expect(result.data?.totalFailed).toBe(1)
    })

    it('returns failure when all updates fail', async () => {
      mockService.update.mockResolvedValue({
        success: false,
        error: { code: 'NOT_FOUND', message: 'Not found' },
      })

      const result = await handleBulkUpdate(ctx, {
        entryIds: ['e1', 'e2'],
        updates: { status: 'published' },
      })

      expect(result.success).toBe(false)
      expect(result.error?.code).toBe('BULK_UPDATE_FAILED')
    })
  })

  describe('handleUpdateSingleton', () => {
    it('updates existing singleton entry', async () => {
      mockService.findAll.mockResolvedValue({
        success: true,
        data: {
          entries: [{ id: 'e1' } as unknown],
          total: 1,
          page: 1,
          perPage: 1,
        },
      })
      mockService.update.mockResolvedValue({
        success: true,
        data: { id: 'e1' } as unknown,
      })

      const result = await handleUpdateSingleton(ctx, {
        collectionId: 'c1',
        data: { title: 'Updated' },
      })

      expect(result.success).toBe(true)
      expect(result.auditEntries?.[0].action).toBe('update')
    })

    it('creates new singleton entry when none exists', async () => {
      mockService.findAll.mockResolvedValue({
        success: true,
        data: { entries: [], total: 0, page: 1, perPage: 1 },
      })
      mockService.create.mockResolvedValue({
        success: true,
        data: { id: 'e1' } as unknown,
      })

      const result = await handleUpdateSingleton(ctx, {
        collectionId: 'c1',
        data: { title: 'New' },
      })

      expect(result.success).toBe(true)
      expect(result.auditEntries?.[0].action).toBe('create')
    })

    it('returns error when findAll fails', async () => {
      mockService.findAll.mockResolvedValue({
        success: false,
        error: { code: 'NOT_FOUND', message: 'Collection not found' },
      })

      const result = await handleUpdateSingleton(ctx, {
        collectionId: 'bad',
        data: {},
      })

      expect(result.success).toBe(false)
    })
  })
})
