/**
 * r10u — the AI command plane must keep `content:<tenant>:<entry>` in Vectorize
 * in step with what D1 actually holds.
 *
 * Two live gaps this file pins:
 *
 * F1 (delete leaks). `entriesService.deleteById` only runs publishing effects —
 * including the RAG teardown at publishing-effects.ts:283-285 — when the caller
 * passes an `effects` object. The REST controller does; `handleDeleteEntry` did
 * not, and `runPublishingEffects` bails at `if (!effects) return`. Entries are
 * HARD-deleted (entries.repository.ts `deleteById`), so the row is gone while its
 * vector survives carrying the deleted document's title + 300-char snippet, in a
 * shared production index, with no reclaim path (no reconciliation sweep exists).
 *
 * F2 (data edit serves pre-edit text). The lifecycle guard in `handleUpdateEntry`
 * only evaluates `if (status !== undefined)`, so a data-only edit of a row that is
 * ALREADY published passes untouched and the only deferred work was
 * `enforceRetention`. The vector keeps the old title/snippet, and because the row
 * is still `published`, `retainStillPublished` (rag.service.ts) cannot filter it —
 * `searchRag` happily serves text the author already removed. Same gap in
 * `handleBulkUpdate` and `handleUpdateSingleton`.
 *
 * The fix is NOT "pass effects to deleteById/update": `runPublishingEffects` also
 * writes sync change-logs, purges cache tags and emits webhooks, which the command
 * engine owns. Enabling the whole pipeline would double-fire them. Narrow, direct
 * deferred RAG calls only — the same shape `handleUnpublishNow` already uses.
 */
import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import type { CommandContext } from '../../../commands/engine'

vi.mock('@/entries/entries.service', () => ({
  entriesService: {
    create: vi.fn(),
    update: vi.fn(),
    deleteById: vi.fn(),
    findById: vi.fn(),
    findAll: vi.fn(),
  },
}))
vi.mock('@/ai/rag.service', () => ({
  ragService: {
    indexPublishedEntry: vi.fn(),
    removeEntryVectors: vi.fn(),
  },
}))
vi.mock('@/versioning/retention.service', () => ({
  retentionService: { enforceRetention: vi.fn().mockResolvedValue([]) },
}))
vi.mock('@/scheduling/lifecycle.service', () => ({
  validateTransition: vi.fn().mockReturnValue({ valid: true }),
}))

const {
  handleBulkUpdate,
  handleDeleteEntry,
  RAG_BULK_REINDEX_MAX,
  handleUpdateEntry,
  handleUpdateSingleton,
} = await import(`../../../commands/handlers/entry-handlers?bypass=${Date.now()}`)

import { entriesService } from '@/entries/entries.service'
import { ragService } from '@/ai/rag.service'
import { ENTRY_BATCH_MAX_IDS } from '@/entries/entries.repository'

const mockService = entriesService as unknown as {
  create: ReturnType<typeof vi.fn>
  update: ReturnType<typeof vi.fn>
  deleteById: ReturnType<typeof vi.fn>
  findById: ReturnType<typeof vi.fn>
  findAll: ReturnType<typeof vi.fn>
}
const mockRag = ragService as unknown as {
  indexPublishedEntry: ReturnType<typeof vi.fn>
  removeEntryVectors: ReturnType<typeof vi.fn>
}

/**
 * `scheduleDeferredWork` detaches with `void` when no `waitUntil` exists, which
 * makes the assertion racy. A real ExecutionContext makes the deferred leg
 * awaitable, exactly as in production.
 */
function ctxWithWaitUntil(tenantScope?: string): {
  ctx: CommandContext
  settled: () => Promise<void>
} {
  const pending: Promise<unknown>[] = []
  const ctx: CommandContext = {
    db: {} as unknown as Database,
    env: { ASSET_VECTORS: {} } as unknown as Env,
    actor: { userId: 'user1', source: 'admin' },
    tenantScope,
    executionCtx: { waitUntil: (p: Promise<unknown>) => void pending.push(p) },
  }
  return { ctx, settled: () => Promise.allSettled(pending).then(() => undefined) }
}

describe('command-plane entry handlers: Vectorize parity (r10u F1/F2)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockRag.indexPublishedEntry.mockResolvedValue(true)
    mockRag.removeEntryVectors.mockResolvedValue(true)
    mockService.findById.mockResolvedValue({
      success: false,
      error: { code: 'NOT_FOUND', message: 'Entry not found' },
    })
  })

  describe('F1 handleDeleteEntry tears the content vector down', () => {
    it('reclaims content:<tenant>:<entry> after a committed hard delete', async () => {
      const { ctx, settled } = ctxWithWaitUntil('tenant-a')
      mockService.deleteById.mockResolvedValue({ success: true, data: { id: 'e1' } })

      const result = await handleDeleteEntry(ctx, { entryId: 'e1' })
      await settled()

      expect(result.success).toBe(true)
      expect(mockRag.removeEntryVectors).toHaveBeenCalledTimes(1)
      expect(mockRag.removeEntryVectors).toHaveBeenCalledWith(
        ctx.db,
        ctx.env,
        'e1',
        'tenant-a'
      )
    })

    it('passes the unscoped global tenant when the command carries no tenant scope', async () => {
      const { ctx, settled } = ctxWithWaitUntil(undefined)
      mockService.deleteById.mockResolvedValue({ success: true, data: { id: 'e9' } })

      await handleDeleteEntry(ctx, { entryId: 'e9' })
      await settled()

      expect(mockRag.removeEntryVectors).toHaveBeenCalledWith(ctx.db, ctx.env, 'e9', undefined)
    })

    it('does not touch the index when the delete did not commit', async () => {
      const { ctx, settled } = ctxWithWaitUntil('tenant-a')
      mockService.deleteById.mockResolvedValue({
        success: false,
        error: { code: 'NOT_FOUND', message: "Entry 'e1' not found" },
      })

      const result = await handleDeleteEntry(ctx, { entryId: 'e1' })
      await settled()

      expect(result.success).toBe(false)
      expect(mockRag.removeEntryVectors).not.toHaveBeenCalled()
    })

    it('teardown is best-effort: a throwing removeEntryVectors never fails the committed delete', async () => {
      const { ctx, settled } = ctxWithWaitUntil('tenant-a')
      mockService.deleteById.mockResolvedValue({ success: true, data: { id: 'e1' } })
      mockRag.removeEntryVectors.mockRejectedValue(new Error('vectorize unavailable'))

      const result = await handleDeleteEntry(ctx, { entryId: 'e1' })
      await settled()

      expect(result.success).toBe(true)
    })

    it('does not pass publishing effects to deleteById (engine owns change-log/webhook/cache)', async () => {
      const { ctx, settled } = ctxWithWaitUntil('tenant-a')
      mockService.deleteById.mockResolvedValue({ success: true, data: { id: 'e1' } })

      await handleDeleteEntry(ctx, { entryId: 'e1' })
      await settled()

      expect(mockService.deleteById).toHaveBeenCalledWith(ctx.db, 'e1', 'tenant-a')
      expect(mockService.deleteById.mock.calls[0]?.length).toBe(3)
    })
  })

  describe('F2 handleUpdateEntry reindexes a published row after a data edit', () => {
    it('reindexes when the committed row is published and the payload carries no status', async () => {
      const { ctx, settled } = ctxWithWaitUntil('tenant-a')
      mockService.findById.mockResolvedValue({
        success: true,
        data: { id: 'e1', status: 'published', data: { title: 'Old' } },
      })
      mockService.update.mockResolvedValue({
        success: true,
        data: { id: 'e1', status: 'published', data: { title: 'New' }, version: 2 },
      })

      const result = await handleUpdateEntry(ctx, { entryId: 'e1', data: { title: 'New' } })
      await settled()

      expect(result.success).toBe(true)
      expect(mockRag.indexPublishedEntry).toHaveBeenCalledTimes(1)
      expect(mockRag.indexPublishedEntry).toHaveBeenCalledWith(
        ctx.db,
        ctx.env,
        'e1',
        'tenant-a'
      )
    })

    it('reindexes on a same-status published write (status === beforeStatus is not a transition)', async () => {
      const { ctx, settled } = ctxWithWaitUntil('tenant-a')
      mockService.findById.mockResolvedValue({
        success: true,
        data: { id: 'e1', status: 'published' },
      })
      mockService.update.mockResolvedValue({
        success: true,
        data: { id: 'e1', status: 'published', version: 3 },
      })

      const result = await handleUpdateEntry(ctx, { entryId: 'e1', status: 'published' })
      await settled()

      expect(result.success).toBe(true)
      expect(mockRag.indexPublishedEntry).toHaveBeenCalledWith(ctx.db, ctx.env, 'e1', 'tenant-a')
    })

    it('never indexes a draft row (drafts are not in the content namespace)', async () => {
      const { ctx, settled } = ctxWithWaitUntil('tenant-a')
      mockService.findById.mockResolvedValue({
        success: true,
        data: { id: 'e1', status: 'draft' },
      })
      mockService.update.mockResolvedValue({
        success: true,
        data: { id: 'e1', status: 'draft', version: 2 },
      })

      const result = await handleUpdateEntry(ctx, { entryId: 'e1', data: { title: 'WIP' } })
      await settled()

      expect(result.success).toBe(true)
      expect(mockRag.indexPublishedEntry).not.toHaveBeenCalled()
    })

    it('does not index when the write failed', async () => {
      const { ctx, settled } = ctxWithWaitUntil('tenant-a')
      mockService.findById.mockResolvedValue({
        success: true,
        data: { id: 'e1', status: 'published' },
      })
      mockService.update.mockResolvedValue({
        success: false,
        error: { code: 'VERSION_CONFLICT', message: 'stale' },
      })

      const result = await handleUpdateEntry(ctx, { entryId: 'e1', data: { title: 'X' } })
      await settled()

      expect(result.success).toBe(false)
      expect(mockRag.indexPublishedEntry).not.toHaveBeenCalled()
    })

    it('falls back to the pre-read status when the driver returns a row without one', async () => {
      const { ctx, settled } = ctxWithWaitUntil('tenant-a')
      mockService.findById.mockResolvedValue({
        success: true,
        data: { id: 'e1', status: 'published' },
      })
      mockService.update.mockResolvedValue({ success: true, data: { id: 'e1', version: 2 } })

      await handleUpdateEntry(ctx, { entryId: 'e1', data: { title: 'New' } })
      await settled()

      expect(mockRag.indexPublishedEntry).toHaveBeenCalledWith(ctx.db, ctx.env, 'e1', 'tenant-a')
    })
  })

  describe('F2 handleUpdateSingleton reindexes a published singleton', () => {
    it('reindexes when the existing singleton row is published', async () => {
      const { ctx, settled } = ctxWithWaitUntil('tenant-a')
      mockService.findAll.mockResolvedValue({
        success: true,
        data: { entries: [{ id: 's1', status: 'published' }], total: 1, page: 1, perPage: 1 },
      })
      mockService.update.mockResolvedValue({
        success: true,
        data: { id: 's1', status: 'published', version: 2 },
      })

      const result = await handleUpdateSingleton(ctx, {
        collectionId: 'c1',
        data: { title: 'Updated' },
      })
      await settled()

      expect(result.success).toBe(true)
      expect(mockRag.indexPublishedEntry).toHaveBeenCalledWith(ctx.db, ctx.env, 's1', 'tenant-a')
    })

    it('does not index a draft singleton update, and never indexes a fresh create', async () => {
      const { ctx, settled } = ctxWithWaitUntil('tenant-a')
      mockService.findAll.mockResolvedValue({
        success: true,
        data: { entries: [{ id: 's1', status: 'draft' }], total: 1, page: 1, perPage: 1 },
      })
      mockService.update.mockResolvedValue({
        success: true,
        data: { id: 's1', status: 'draft', version: 2 },
      })

      await handleUpdateSingleton(ctx, { collectionId: 'c1', data: { title: 'Draft' } })

      mockService.findAll.mockResolvedValue({
        success: true,
        data: { entries: [], total: 0, page: 1, perPage: 1 },
      })
      mockService.create.mockResolvedValue({
        success: true,
        data: { id: 's2', status: 'draft', version: 1 },
      })
      const created = await handleUpdateSingleton(ctx, { collectionId: 'c1', data: { a: 1 } })
      await settled()

      expect(created.success).toBe(true)
      expect(mockRag.indexPublishedEntry).not.toHaveBeenCalled()
    })
  })

  describe('F2 handleBulkUpdate reindexes published targets, bounded', () => {
    it('reindexes only the published rows of a mixed batch', async () => {
      const { ctx, settled } = ctxWithWaitUntil('tenant-a')
      mockService.update
        .mockResolvedValueOnce({
          success: true,
          data: { id: 'e1', status: 'published', version: 2 },
        })
        .mockResolvedValueOnce({
          success: true,
          data: { id: 'e2', status: 'draft', version: 4 },
        })
        .mockResolvedValueOnce({
          success: true,
          data: { id: 'e3', status: 'published', version: 2 },
        })

      const result = await handleBulkUpdate(ctx, {
        entryIds: ['e1', 'e2', 'e3'],
        updates: { data: { reviewed: true } },
      })
      await settled()

      expect(result.success).toBe(true)
      expect(mockRag.indexPublishedEntry).toHaveBeenCalledTimes(2)
      const indexedIds = mockRag.indexPublishedEntry.mock.calls.map((call) => call[2])
      expect(indexedIds.sort()).toEqual(['e1', 'e3'])
    })

    it('de-duplicates repeated ids so one row is never embedded twice', async () => {
      const { ctx, settled } = ctxWithWaitUntil('tenant-a')
      mockService.update.mockResolvedValue({
        success: true,
        data: { id: 'e1', status: 'published', version: 2 },
      })

      const result = await handleBulkUpdate(ctx, {
        entryIds: ['e1', 'e1', 'e1'],
        updates: { data: { reviewed: true } },
      })
      await settled()

      expect(result.success).toBe(true)
      expect(mockRag.indexPublishedEntry).toHaveBeenCalledTimes(1)
    })

    it('skips failed legs so only committed rows are reindexed', async () => {
      const { ctx, settled } = ctxWithWaitUntil('tenant-a')
      mockService.update
        .mockResolvedValueOnce({
          success: true,
          data: { id: 'e1', status: 'published', version: 2 },
        })
        .mockResolvedValueOnce({
          success: false,
          error: { code: 'NOT_FOUND', message: 'Entry not found' },
        })

      const result = await handleBulkUpdate(ctx, {
        entryIds: ['e1', 'e2'],
        updates: { data: { reviewed: true } },
      })
      await settled()

      expect(result.success).toBe(true)
      expect(mockRag.indexPublishedEntry).toHaveBeenCalledTimes(1)
      expect(mockRag.indexPublishedEntry.mock.calls[0]?.[2]).toBe('e1')
    })

    it('caps the embedding fan-out at the repository batch convention', async () => {
      expect(RAG_BULK_REINDEX_MAX).toBe(ENTRY_BATCH_MAX_IDS)

      const { ctx, settled } = ctxWithWaitUntil('tenant-a')
      const ids = Array.from({ length: ENTRY_BATCH_MAX_IDS }, (_, i) => `e${i}`)
      mockService.update.mockImplementation((_db: unknown, id: string) =>
        Promise.resolve({ success: true, data: { id, status: 'published', version: 2 } })
      )

      const result = await handleBulkUpdate(ctx, {
        entryIds: ids,
        updates: { data: { reviewed: true } },
      })
      await settled()

      expect(result.success).toBe(true)
      expect(mockRag.indexPublishedEntry).toHaveBeenCalledTimes(ENTRY_BATCH_MAX_IDS)
    })

    it('one throwing leg does not abandon the rest of the batch', async () => {
      const { ctx, settled } = ctxWithWaitUntil('tenant-a')
      mockService.update.mockResolvedValue({
        success: true,
        data: { id: 'x', status: 'published', version: 2 },
      })
      mockRag.indexPublishedEntry
        .mockRejectedValueOnce(new Error('vectorize unavailable'))
        .mockResolvedValue(true)

      const result = await handleBulkUpdate(ctx, {
        entryIds: ['a', 'b'],
        updates: { data: { reviewed: true } },
      })
      await settled()

      expect(result.success).toBe(true)
      expect(mockRag.indexPublishedEntry).toHaveBeenCalledTimes(2)
    })
  })
})
