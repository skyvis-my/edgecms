import { beforeEach, describe, expect, it, mock, vi } from 'bun:test'
import type { Database } from '@/database/db'
import type { CommandEnvelope } from '@edgecms/schemas/commands'
import type { CommandContext } from '@/commands/engine'

// Mock handler modules so the engine runs without a real database.
mock.module('@/commands/handlers/entry-handlers', () => ({
  handleCreateEntry: vi.fn(),
  handleUpdateEntry: vi.fn(),
  handleDeleteEntry: vi.fn(),
  handleBulkUpdate: vi.fn(),
  handleUpdateSingleton: vi.fn(),
}))

mock.module('@/commands/handlers/publishing-handlers', () => ({
  handlePublishNow: vi.fn(),
  handleUnpublishNow: vi.fn(),
}))

mock.module('@/commands/handlers/relation-handlers', () => ({
  handleLinkRelation: vi.fn(),
  handleUnlinkRelation: vi.fn(),
}))

mock.module('@/commands/handlers/scheduling-handlers', () => ({
  handleSchedulePublish: vi.fn(),
  handleScheduleUnpublish: vi.fn(),
  handleCancelSchedule: vi.fn(),
}))

mock.module('@/commands/diff.service', () => ({
  computeDiff: vi.fn().mockResolvedValue([]),
}))

mock.module('@/cache/invalidation.service', () => ({
  extractCacheTagsFromCommand: vi.fn().mockResolvedValue([]),
  invalidateByTags: vi.fn().mockResolvedValue({ invalidatedKeys: [] }),
}))

mock.module('@/sync/sync-events', () => ({
  publishSyncEvent: vi.fn(),
}))

mock.module('@/plugins/plugin-registry', () => ({
  pluginRegistry: { execute: vi.fn() },
}))

import { handleCreateEntry } from '@/commands/handlers/entry-handlers'
import { eventBus } from '@/webhooks/event-bus'
import {
  createPreviewReceipt,
  markPreviewReceiptConsumed,
  __resetPreviewReceiptStoreForTests,
} from '@/ai/preview-receipt.service'

const { executeCommand } = await import(`@/commands/engine?bypass=${Date.now()}`)
const mockCreateEntry = handleCreateEntry as unknown as ReturnType<typeof vi.fn>

describe('engine mandatory preview receipt for AI-originated commands', () => {
  let ctx: CommandContext
  const insertValues = vi.fn().mockReturnThis()
  const mockInsert = vi.fn().mockReturnValue({ values: insertValues })

  const aiEnvelope = (overrides: Partial<CommandEnvelope> = {}): CommandEnvelope => ({
    type: 'createEntry',
    payload: { collectionId: 'c1', data: { title: 'AI write' } },
    actor: { userId: 'user1', source: 'ai' },
    timestamp: new Date().toISOString(),
    ...overrides,
  })

  beforeEach(() => {
    vi.clearAllMocks()
    __resetPreviewReceiptStoreForTests()
    vi.spyOn(eventBus, 'emit').mockImplementation(async () => {})
    mockCreateEntry.mockResolvedValue({
      success: true,
      data: { id: 'e1' },
      auditEntries: [],
    })
    ctx = {
      db: { insert: mockInsert } as unknown as Database,
      actor: { userId: 'user1', source: 'ai' },
      // R2-D4: this suite exercises preview-receipt behavior, not RBAC. The
      // insert-only test double cannot resolve actor identity, so the flow
      // must OPT IN explicitly (the engine no longer infers trust from a
      // missing db.select).
      trustedInternal: true,
    }
  })

  it('rejects a non-dry-run AI envelope without a previewReceipt', async () => {
    const result = await executeCommand(ctx, aiEnvelope())
    expect(result.status).toBe('failed')
    expect(result.error?.code).toBe('INVALID_PREVIEW_RECEIPT')
    expect(mockCreateEntry).not.toHaveBeenCalled()
  })

  it('rejects an AI envelope whose receipt does not match the command payload', async () => {
    const receipt = await createPreviewReceipt({
      commands: [aiEnvelope({ payload: { collectionId: 'c1', data: { title: 'Reviewed' } } })],
      userId: 'user1',
    })
    const result = await executeCommand(
      ctx,
      aiEnvelope({ previewReceipt: receipt.receiptId })
    )
    expect(result.status).toBe('failed')
    expect(result.error?.code).toBe('INVALID_PREVIEW_RECEIPT')
    expect(mockCreateEntry).not.toHaveBeenCalled()
  })

  it('rejects a replayed (consumed) receipt', async () => {
    const envelope = aiEnvelope()
    const receipt = await createPreviewReceipt({ commands: [envelope], userId: 'user1' })
    await markPreviewReceiptConsumed(receipt.receiptId)
    const result = await executeCommand(
      ctx,
      aiEnvelope({ previewReceipt: receipt.receiptId })
    )
    expect(result.status).toBe('failed')
    expect(result.error?.code).toBe('INVALID_PREVIEW_RECEIPT')
    expect(mockCreateEntry).not.toHaveBeenCalled()
  })

  it('executes an AI envelope carrying a valid receipt', async () => {
    const envelope = aiEnvelope()
    const receipt = await createPreviewReceipt({ commands: [envelope], userId: 'user1' })
    const result = await executeCommand(
      ctx,
      aiEnvelope({ previewReceipt: receipt.receiptId })
    )
    expect(result.status).toBe('success')
    expect(mockCreateEntry).toHaveBeenCalledTimes(1)
  })

  it('still allows AI dry-run previews without a receipt', async () => {
    const result = await executeCommand(ctx, aiEnvelope({ dryRun: true }))
    expect(result.status).toBe('dry_run')
    expect(mockCreateEntry).not.toHaveBeenCalled()
  })

  it('exempts transaction sub-commands (parent receipt already verified)', async () => {
    const result = await executeCommand(
      ctx,
      aiEnvelope({ transactionId: 'tx-1' })
    )
    expect(result.status).toBe('success')
    expect(mockCreateEntry).toHaveBeenCalledTimes(1)
  })

  it('keeps human/admin command flows working without a receipt', async () => {
    const result = await executeCommand(ctx, {
      ...aiEnvelope(),
      actor: { userId: 'user1', source: 'admin' },
    })
    expect(result.status).toBe('success')
    expect(mockCreateEntry).toHaveBeenCalledTimes(1)
  })

  it('verifies tenant-scoped receipts against ctx.tenantScope when no syncChannel is set', async () => {
    const scopedCtx: CommandContext = { ...ctx, tenantScope: 'tenant-a' }
    const envelope = aiEnvelope()
    const receipt = await createPreviewReceipt({
      commands: [envelope],
      userId: 'user1',
      tenantId: 'tenant-a',
    })
    const result = await executeCommand(
      scopedCtx,
      aiEnvelope({ previewReceipt: receipt.receiptId })
    )
    expect(result.status).toBe('success')

    // A receipt minted for another tenant must not verify.
    __resetPreviewReceiptStoreForTests()
    const otherReceipt = await createPreviewReceipt({
      commands: [envelope],
      userId: 'user1',
      tenantId: 'tenant-b',
    })
    const denied = await executeCommand(
      scopedCtx,
      aiEnvelope({ previewReceipt: otherReceipt.receiptId })
    )
    expect(denied.status).toBe('failed')
    expect(denied.error?.code).toBe('INVALID_PREVIEW_RECEIPT')
  })
})