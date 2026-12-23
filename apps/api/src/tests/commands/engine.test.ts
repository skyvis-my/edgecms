import { afterEach, beforeEach, describe, expect, it, mock, vi } from 'bun:test'
import type { Database } from '@/database/db'
import type { VerifyReceiptResult } from '@/ai/preview-receipt.service'
import type { CommandEnvelope, CommandResult } from '@edgecms/schemas/commands'
import type { AuditEntry, CommandContext } from '../../commands/engine'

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
  handleSchedulePublish: vi.fn(),
  handleScheduleUnpublish: vi.fn(),
  handleCancelSchedule: vi.fn(),
}))

mock.module('@/commands/handlers/relation-handlers', () => ({
  handleLinkRelation: vi.fn(),
  handleUnlinkRelation: vi.fn(),
}))

mock.module('@/commands/diff.service', () => ({
  computeDiff: vi.fn(),
}))

mock.module('@/cache/invalidation.service', () => ({
  extractCacheTagsFromCommand: vi.fn().mockReturnValue([]),
  invalidateByTags: vi.fn().mockResolvedValue({ invalidatedKeys: [] }),
}))

mock.module('@/sync/sync-events', () => ({
  publishSyncEvent: vi.fn(),
}))

mock.module('@/plugins/plugin-registry', () => ({
  pluginRegistry: {
    execute: vi.fn(),
  },
}))

// Custom-role grant lookup (W4-02): 'support-lead' holds a legacy
// TenantAdminApi mutate row (read-honoured gate subject); others get none.
const mockGetEffectivePermissions = vi.fn(async (_db: unknown, _scope: unknown, role: string) =>
  role === 'support-lead'
    ? { success: true as const, data: [{ subject: 'TenantAdminApi', action: 'mutate' }] }
    : { success: true as const, data: [] }
)
mock.module('@/auth/rbac.service', () => ({
  rbacService: { getEffectivePermissions: mockGetEffectivePermissions },
}))

import { extractCacheTagsFromCommand, invalidateByTags } from '@/cache/invalidation.service'
import { pluginRegistry } from '@/plugins/plugin-registry'
import { publishSyncEvent } from '@/sync/sync-events'
import { eventBus } from '@/webhooks/event-bus'
import { computeDiff, type DiffEntry } from '../../commands/diff.service'
import {
  handleBulkUpdate,
  handleCreateEntry,
  handleDeleteEntry,
  handleUpdateEntry,
} from '../../commands/handlers/entry-handlers'
import { handlePublishNow } from '../../commands/handlers/publishing-handlers'
import { handleLinkRelation } from '../../commands/handlers/relation-handlers'

const { executeCommand } = (await import(`../../commands/engine`)) as any

const mockCreateEntry = handleCreateEntry as unknown as ReturnType<typeof mock>
const mockUpdateEntry = handleUpdateEntry as unknown as ReturnType<typeof mock>
const mockDeleteEntry = handleDeleteEntry as unknown as ReturnType<typeof mock>
const mockBulkUpdate = handleBulkUpdate as unknown as ReturnType<typeof mock>
const mockPublishNow = handlePublishNow as unknown as ReturnType<typeof mock>
const mockLinkRelation = handleLinkRelation as unknown as ReturnType<typeof mock>
const mockComputeDiff = computeDiff as unknown as ReturnType<typeof mock>
const mockExtractTags = extractCacheTagsFromCommand as unknown as ReturnType<typeof mock>
const mockInvalidateByTags = invalidateByTags as unknown as ReturnType<typeof mock>
const mockPublishSyncEvent = publishSyncEvent as unknown as ReturnType<typeof mock>
const mockPluginExecute = pluginRegistry.execute as unknown as ReturnType<typeof mock>
let mockEventBusEmit: ReturnType<typeof vi.spyOn>

const TEST_ACTOR = { userId: 'user1', source: 'admin' } as const
const COMMITTED_AT = '2026-06-08T00:00:00.000Z'
const SAMPLE_DIFF = [{ field: 'status', before: null, after: 'draft', action: 'add' }]

type HandlerMock = ReturnType<typeof mock>

function envelope(
  type: CommandEnvelope['type'],
  payload: Record<string, unknown> = {},
  extra: Partial<CommandEnvelope> = {}
): CommandEnvelope {
  return {
    type,
    payload,
    actor: TEST_ACTOR,
    timestamp: new Date().toISOString(),
    ...extra,
  }
}

function mockSuccess(
  handler: HandlerMock,
  data: Record<string, unknown> = {},
  auditEntries: AuditEntry[] = []
) {
  handler.mockResolvedValue({ success: true, data, auditEntries })
}

function mockFailure(handler: HandlerMock, code: string, message: string) {
  handler.mockResolvedValue({ success: false, error: { code, message } })
}

function mockDryRunDiff() {
  mockComputeDiff.mockResolvedValue(SAMPLE_DIFF as unknown as DiffEntry[])
}

const emitMetadata = () => ({
  commandId: 'cmd-uuid',
  actor: TEST_ACTOR,
  syncChannel: 'global',
  outboxEventId: 'cmd-uuid',
})

function expectEmitted(event: string, after: Record<string, unknown>) {
  expect(mockEventBusEmit).toHaveBeenCalledWith(
    event,
    { before: null, after, metadata: emitMetadata() },
    { eventId: 'cmd-uuid' }
  )
}

function committedRecord(
  id: string,
  commandType: CommandEnvelope['type'],
  fields: {
    payload?: Record<string, unknown>
    result?: Record<string, unknown>
    status?: 'success' | 'failed' | 'dry_run'
  } = {}
) {
  return {
    id,
    commandType,
    payload: fields.payload ?? {},
    actor: TEST_ACTOR,
    result: fields.result ?? {},
    status: fields.status ?? 'success',
    tenantScope: null,
    executedAt: COMMITTED_AT,
  }
}

async function stubCommittedCommand(record: ReturnType<typeof committedRecord>) {
  const { commandsRepository } = (await import('../../commands/commands.repository')) as any
  return vi.spyOn(commandsRepository, 'findById').mockResolvedValue(record)
}

// Models a duplicate arriving first, missing the row, then finding it on retry.
async function stubCommittedCommandAfterMiss(record: ReturnType<typeof committedRecord>) {
  const { commandsRepository } = (await import('../../commands/commands.repository')) as any
  let findCount = 0
  return vi.spyOn(commandsRepository, 'findById').mockImplementation(async () => {
    findCount += 1
    return findCount === 1 ? null : record
  })
}

async function stubProcessedCommandCollision() {
  const { commandsRepository } = (await import('../../commands/commands.repository')) as any
  return vi
    .spyOn(commandsRepository, 'reserveCommandSlot')
    .mockRejectedValue(new Error('UNIQUE constraint failed: processed_commands.id'))
}

async function stubReceiptVerificationFailure(
  error: NonNullable<VerifyReceiptResult['error']> = 'RECEIPT_ALREADY_USED',
  message = 'Preview receipt already executed'
) {
  const receiptModule = (await import('@/ai/preview-receipt.service')) as any
  return vi
    .spyOn(receiptModule, 'verifyPreviewReceipt')
    .mockResolvedValue({ valid: false, error, message })
}

describe('executeCommand', () => {
  let ctx: CommandContext
  const insertValues = vi.fn().mockReturnThis()
  const mockInsert = vi.fn().mockReturnValue({ values: insertValues })

  const run = (command: CommandEnvelope, context: CommandContext = ctx): Promise<CommandResult> =>
    executeCommand(context, command)

  function attachKV(): KVNamespace {
    const kv = {} as KVNamespace
    ctx.kv = kv
    return kv
  }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(crypto, 'randomUUID').mockReturnValue(
      'cmd-uuid' as `${string}-${string}-${string}-${string}-${string}`
    )
    mockEventBusEmit = vi.spyOn(eventBus, 'emit').mockImplementation(async () => {})

    ctx = {
      db: {
        insert: mockInsert,
      } as unknown as Database,
      actor: { userId: 'user1', source: 'admin' },
      // Executor gate (MAIN port): boundary-resolved role for the fake harness.
      actorRole: 'admin',
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('handler routing', () => {
    it('routes createEntry to handleCreateEntry', async () => {
      mockSuccess(mockCreateEntry, { id: 'e1' })

      const result = await run(envelope('createEntry', { collectionId: 'c1', data: {} }))

      expect(result.status).toBe('success')
      expect(mockCreateEntry).toHaveBeenCalledWith(ctx, { collectionId: 'c1', data: {} }, undefined)
    })

    it('routes publishNow to handlePublishNow', async () => {
      mockSuccess(mockPublishNow, { id: 'e1', status: 'published' })

      const result = await run(envelope('publishNow', { entryId: 'e1' }))

      expect(result.status).toBe('success')
      expect(mockPublishNow).toHaveBeenCalled()
    })

    it('returns failed for unknown command type', async () => {
      const result = await run(envelope('unknownCommand' as CommandEnvelope['type']))

      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('UNKNOWN_COMMAND')
    })
  })

  describe('plugin hooks', () => {
    it('executes beforeCommand and afterCommand hooks with command metadata', async () => {
      mockSuccess(mockCreateEntry, { id: 'e1' })

      const result = await run(
        envelope('createEntry', { collectionId: 'c1', data: {} }),
        {
          ...ctx,
          tenantScope: 'tenant-1',
          requestMeta: {
            requestId: 'req-1',
            pathname: '/api/admin/commands',
            method: 'POST',
          },
        }
      )

      expect(result.status).toBe('success')
      expect(mockPluginExecute).toHaveBeenNthCalledWith(
        1,
        'beforeCommand',
        expect.objectContaining({
          requestId: 'req-1',
          pathname: '/api/admin/commands',
          method: 'POST',
          tenantScope: 'tenant-1',
          commandType: 'createEntry',
          actorSource: 'admin',
        })
      )
      expect(mockPluginExecute).toHaveBeenNthCalledWith(
        2,
        'afterCommand',
        expect.objectContaining({
          requestId: 'req-1',
          commandType: 'createEntry',
          commandStatus: 'success',
          commandId: 'cmd-uuid',
        })
      )
    })

    it('continues command execution when plugin hook throws', async () => {
      mockPluginExecute.mockRejectedValueOnce(new Error('Plugin failed'))
      mockSuccess(mockCreateEntry, { id: 'e1' })

      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const result = await run(envelope('createEntry', { collectionId: 'c1', data: {} }))

      expect(result.status).toBe('success')
      {
        const entry = consoleSpy.mock.calls
          .map((c: any[]) => { try { return JSON.parse(String(c[0])) } catch { return null } })
          .find((e: any) => e?.message === 'plugin_hook_failed')
        expect(entry).toMatchObject({
          hook: 'beforeCommand',
          error: 'Plugin failed',
        })
      }
      consoleSpy.mockRestore()
    })
  })

  describe('dry-run mode', () => {
    it('computes diff without executing handler', async () => {
      mockDryRunDiff()

      const result = await run(
        envelope('createEntry', { collectionId: 'c1', data: {} }, { dryRun: true })
      )

      expect(result.status).toBe('dry_run')
      expect(result.diff).toBeDefined()
      expect(mockCreateEntry).not.toHaveBeenCalled()
    })

    it('returns failed on dry-run error', async () => {
      mockComputeDiff.mockRejectedValue(new Error('Diff computation failed'))

      const result = await run(envelope('createEntry', {}, { dryRun: true }))

      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('DRY_RUN_ERROR')
    })
  })

  describe('handler result handling', () => {
    it('returns success with data on successful handler', async () => {
      mockSuccess(mockCreateEntry, { id: 'e1', slug: 'test' }, [
        { entityType: 'entry', entityId: 'e1', action: 'create' },
      ])

      const result = await run(envelope('createEntry', { collectionId: 'c1', data: {} }))

      expect(result.status).toBe('success')
      expect(result.data).toEqual({ id: 'e1', slug: 'test' })
    })

    it('returns failed when handler reports failure', async () => {
      mockFailure(mockCreateEntry, 'NOT_FOUND', 'Collection not found')

      const result = await run(envelope('createEntry', { collectionId: 'bad', data: {} }))

      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('NOT_FOUND')
    })

    it('returns failed with INTERNAL_ERROR on handler exception', async () => {
      mockCreateEntry.mockRejectedValue(new Error('Unexpected DB error'))

      const result = await run(envelope('createEntry'))

      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('INTERNAL_ERROR')
    })
  })

  describe('cache invalidation', () => {
    it('triggers cache invalidation when KV is available and command succeeds', async () => {
      const mockKV = attachKV()
      mockSuccess(mockCreateEntry, { id: 'e1' })
      mockExtractTags.mockReturnValue(['collection:c1'])
      mockInvalidateByTags.mockResolvedValue({ invalidatedKeys: ['key1'] })

      await run(envelope('createEntry', { collectionId: 'c1', data: {} }))

      expect(mockExtractTags).toHaveBeenCalled()
      expect(mockInvalidateByTags).toHaveBeenCalledWith(ctx.db, mockKV, ['collection:c1'])
    })

    it('does not trigger cache invalidation without KV', async () => {
      ctx.kv = undefined
      mockSuccess(mockCreateEntry, { id: 'e1' })

      await run(envelope('createEntry'))

      expect(mockInvalidateByTags).not.toHaveBeenCalled()
    })

    it('passes updateEntry payload with only entryId to async tag extractor', async () => {
      const mockKV = attachKV()
      mockSuccess(mockUpdateEntry, { id: 'e1' })
      mockExtractTags.mockReturnValue(['collection:c1', 'entry:e1'])

      await run(envelope('updateEntry', { entryId: 'e1', data: { title: 'Updated' } }))

      expect(mockExtractTags).toHaveBeenCalledWith(
        ctx.db,
        'updateEntry',
        expect.objectContaining({ entryId: 'e1' }),
        undefined
      )
      expect(mockInvalidateByTags).toHaveBeenCalledWith(ctx.db, mockKV, [
        'collection:c1',
        'entry:e1',
      ])
    })

    it('passes bulkUpdate entryIds payload through to tag extractor', async () => {
      attachKV()
      mockSuccess(mockBulkUpdate, { updated: [], errors: [], totalUpdated: 0, totalFailed: 0 })
      mockExtractTags.mockReturnValue(['entry:e1', 'entry:e2', 'collection:c1'])

      await run(envelope('bulkUpdate', { entryIds: ['e1', 'e2'], updates: { status: 'published' } }))

      expect(mockExtractTags).toHaveBeenCalledWith(
        ctx.db,
        'bulkUpdate',
        expect.objectContaining({ entryIds: ['e1', 'e2'] }),
        undefined
      )
    })

    it('passes tenant sync channel to async tag extractor', async () => {
      const mockKV = attachKV()
      ctx.syncChannel = 'tenant-1'
      mockSuccess(mockUpdateEntry, { id: 'e1' })
      mockExtractTags.mockReturnValue(['collection:c1', 'entry:e1'])

      await run(envelope('updateEntry', { entryId: 'e1', data: { title: 'Updated' } }))

      expect(mockExtractTags).toHaveBeenCalledWith(
        ctx.db,
        'updateEntry',
        expect.objectContaining({ entryId: 'e1' }),
        'tenant-1'
      )
      expect(mockInvalidateByTags).toHaveBeenCalledWith(ctx.db, mockKV, [
        'collection:c1',
        'entry:e1',
      ])
    })
  })

  describe('transaction handling', () => {
    it('executes sub-commands sequentially', async () => {
      mockSuccess(mockCreateEntry, { id: 'e1' })
      mockSuccess(mockUpdateEntry, { id: 'e1' })

      const result = await run(
        envelope('transaction', {
          commands: [
            envelope('createEntry', { collectionId: 'c1', data: {} }),
            envelope('updateEntry', { entryId: 'e1', data: { title: 'Updated' } }),
          ],
        })
      )

      expect(result.type).toBe('transaction')
      expect(result.status).toBe('success')
    })

    it('stops on first failure in transaction', async () => {
      mockFailure(mockCreateEntry, 'NOT_FOUND', 'Collection not found')

      const result = await run(
        envelope('transaction', {
          commands: [
            envelope('createEntry', { collectionId: 'bad', data: {} }),
            envelope('updateEntry', { entryId: 'e1', data: {} }),
          ],
        })
      )

      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('TRANSACTION_FAILED')
      expect(mockUpdateEntry).not.toHaveBeenCalled()
    })

    it('rejects transaction without commands array', async () => {
      const result = await run(envelope('transaction'))

      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('VALIDATION_ERROR')
    })

    it('rejects transaction with empty commands array', async () => {
      const result = await run(envelope('transaction', { commands: [] }))

      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('VALIDATION_ERROR')
      expect(mockCreateEntry).not.toHaveBeenCalled()
    })

    it('fails fast when transaction contains unknown command type', async () => {
      mockSuccess(mockCreateEntry, { id: 'e1' })

      const result = await run(
        envelope('transaction', {
          commands: [
            envelope('createEntry', { collectionId: 'c1', data: {} }),
            envelope('unknownCommand' as CommandEnvelope['type']),
          ],
        })
      )

      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('VALIDATION_ERROR')
      expect(mockCreateEntry).not.toHaveBeenCalled()
    })

    it('rejects transactions exceeding TRANSACTION_MAX_COMMANDS before executing', async () => {
      mockSuccess(mockCreateEntry, { id: 'e1' })
      const commands = Array.from({ length: 101 }, () =>
        envelope('createEntry', { collectionId: 'c1', data: {} })
      )

      const result = await run(envelope('transaction', { commands }))

      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('VALIDATION_ERROR')
      expect(result.error?.message).toContain('exceeds maximum of 100')
      expect(mockCreateEntry).not.toHaveBeenCalled()
    })

    it('rejects malformed sub-envelopes before executing', async () => {
      mockSuccess(mockCreateEntry, { id: 'e1' })

      const result = await run(
        envelope('transaction', {
          commands: [envelope('createEntry', { collectionId: 'c1', data: {} }), null],
        })
      )

      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('VALIDATION_ERROR')
      expect(result.error?.message).toContain('Invalid command envelope at index 1')
      expect(mockCreateEntry).not.toHaveBeenCalled()
    })

    it('denies sub-commands claiming a foreign actor (identity spoofing)', async () => {
      mockSuccess(mockCreateEntry, { id: 'e1' })
      const spoofed = envelope(
        'createEntry',
        { collectionId: 'c1', data: {} },
        { actor: { userId: 'system', source: 'sync' } }
      )

      const result = await run(envelope('transaction', { commands: [spoofed] }))

      expect(result.status).toBe('failed')
      expect(result.error?.message).toContain('does not match the transaction actor')
      expect(mockCreateEntry).not.toHaveBeenCalled()
    })

    it('executor gate denies viewer principals on sync/admin sources (fail-closed)', async () => {
      mockSuccess(mockCreateEntry, { id: 'e1' })
      const viewerCtx: CommandContext = { ...ctx, actorRole: 'viewer' }

      const syncResult = await executeCommand(
        viewerCtx,
        envelope(
          'createEntry',
          { collectionId: 'c1', data: {} },
          { actor: { userId: 'viewer-1', source: 'sync' } }
        )
      )
      expect(syncResult.status).toBe('failed')
      expect(syncResult.error?.code).toBe('FORBIDDEN')
      expect(syncResult.error?.message).toContain("Role 'viewer' is not allowed")
      expect(mockCreateEntry).not.toHaveBeenCalled()

      const adminResult = await executeCommand(
        viewerCtx,
        envelope(
          'createEntry',
          { collectionId: 'c1', data: {} },
          { actor: { userId: 'viewer-1', source: 'admin' } }
        )
      )
      expect(adminResult.status).toBe('failed')
      expect(adminResult.error?.code).toBe('FORBIDDEN')
      expect(mockCreateEntry).not.toHaveBeenCalled()
    })

    it('executor gate denies actorless gated sources (round-2 deny regression pin)', async () => {
      mockSuccess(mockCreateEntry, { id: 'e1' })

      for (const source of ['admin', 'sync', 'ai'] as const) {
        const result = await executeCommand(
          ctx,
          envelope(
            'createEntry',
            { collectionId: 'c1', data: {} },
            { actor: { userId: '', source } }
          )
        )
        expect(result.status).toBe('failed')
        expect(result.error?.code).toBe('FORBIDDEN')
        expect(result.error?.message).toContain('Actor userId is required')
      }
      expect(mockCreateEntry).not.toHaveBeenCalled()
    })

    it('executor gate ignores a forged top-level transactionId on actorless envelopes', async () => {
      mockSuccess(mockCreateEntry, { id: 'e1' })

      const result = await executeCommand(
        ctx,
        envelope(
          'createEntry',
          { collectionId: 'c1', data: {} },
          { actor: { userId: '', source: 'admin' }, transactionId: 'tx-forged' }
        )
      )

      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('FORBIDDEN')
      expect(mockCreateEntry).not.toHaveBeenCalled()
    })

    it('executor gate exempts machine sources (scheduler) from role checks', async () => {
      mockSuccess(mockCreateEntry, { id: 'e1' })
      const viewerCtx: CommandContext = { ...ctx, actorRole: 'viewer' }

      const result = await executeCommand(
        viewerCtx,
        envelope(
          'createEntry',
          { collectionId: 'c1', data: {} },
          { actor: { userId: 'system', source: 'scheduler' } }
        )
      )
      expect(result.status).toBe('success')
      expect(mockCreateEntry).toHaveBeenCalled()
    })

    it('executor gate allows tenant owner/editor membership roles bound to the tenant scope (W4-02)', async () => {
      mockSuccess(mockCreateEntry, { id: 'e1' })
      for (const actorTenantRole of ['owner', 'editor']) {
        const tenantCtx: CommandContext = {
          ...ctx,
          actorRole: 'viewer',
          tenantScope: 'tenant-1',
          actorTenantId: 'tenant-1',
          actorTenantRole,
        }
        const result = await executeCommand(
          tenantCtx,
          envelope('createEntry', { collectionId: 'c1', data: {} })
        )
        expect(result.status).toBe('success')
      }
      expect(mockCreateEntry).toHaveBeenCalledTimes(2)
    })

    it('executor gate denies a membership role resolved for a different tenant (W4-02)', async () => {
      mockSuccess(mockCreateEntry, { id: 'e1' })
      const tenantCtx: CommandContext = {
        ...ctx,
        actorRole: 'viewer',
        tenantScope: 'tenant-1',
        actorTenantId: 'tenant-2',
        actorTenantRole: 'owner',
      }
      const result = await executeCommand(
        tenantCtx,
        envelope('createEntry', { collectionId: 'c1', data: {} })
      )
      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('FORBIDDEN')
      expect(mockCreateEntry).not.toHaveBeenCalled()
    })

    it('executor gate denies read-only membership roles (W4-02)', async () => {
      mockSuccess(mockCreateEntry, { id: 'e1' })
      for (const actorTenantRole of ['viewer', 'member']) {
        const tenantCtx: CommandContext = {
          ...ctx,
          actorRole: 'viewer',
          tenantScope: 'tenant-1',
          actorTenantId: 'tenant-1',
          actorTenantRole,
        }
        const result = await executeCommand(
          tenantCtx,
          envelope('createEntry', { collectionId: 'c1', data: {} })
        )
        expect(result.status).toBe('failed')
        expect(result.error?.code).toBe('FORBIDDEN')
      }
      expect(mockCreateEntry).not.toHaveBeenCalled()
    })

    it('executor gate allows a custom tenant membership role with a mutate grant (W4-02)', async () => {
      mockSuccess(mockCreateEntry, { id: 'e1' })
      const tenantCtx: CommandContext = {
        ...ctx,
        actorRole: 'viewer',
        tenantScope: 'tenant-1',
        actorTenantId: 'tenant-1',
        actorTenantRole: 'support-lead',
      }
      const result = await executeCommand(
        tenantCtx,
        envelope('createEntry', { collectionId: 'c1', data: {} })
      )
      expect(result.status).toBe('success')
      expect(mockCreateEntry).toHaveBeenCalledTimes(1)
      expect(mockGetEffectivePermissions).toHaveBeenCalledWith(
        expect.anything(),
        'tenant-1',
        'support-lead'
      )
    })

    it('normalizes sub-command actor to the parent transaction actor', async () => {
      mockSuccess(mockCreateEntry, { id: 'e1' })
      const sub = envelope('createEntry', { collectionId: 'c1', data: {} }, { actor: undefined })

      const result = await run(envelope('transaction', { commands: [sub] }))

      expect(result.status).toBe('success')
      expect(mockCreateEntry).toHaveBeenCalledTimes(1)
    })

    it('rejects nested transactions before executing sub-commands', async () => {
      const result = await run(
        envelope('transaction', { commands: [envelope('transaction', { commands: [] })] })
      )

      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('VALIDATION_ERROR')
      expect(mockCreateEntry).not.toHaveBeenCalled()
      expect(mockUpdateEntry).not.toHaveBeenCalled()
    })
  })

  describe('webhook event emission', () => {
    it('does NOT emit events for dry-run commands', async () => {
      mockDryRunDiff()

      await run(envelope('createEntry', { collectionId: 'c1', data: {} }, { dryRun: true }))

      expect(mockEventBusEmit).not.toHaveBeenCalled()
    })

    it('does NOT emit events for failed commands', async () => {
      mockFailure(mockCreateEntry, 'NOT_FOUND', 'Collection not found')

      await run(envelope('createEntry', { collectionId: 'bad', data: {} }))

      expect(mockEventBusEmit).not.toHaveBeenCalled()
    })

    it('emits entry.created event for successful createEntry', async () => {
      mockSuccess(mockCreateEntry, { id: 'e1', collectionId: 'c1' })

      await run(envelope('createEntry', { collectionId: 'c1', data: { title: 'Test' } }))

      expectEmitted('entry.created', { id: 'e1', collectionId: 'c1' })
    })

    it('emits entry.updated event for successful updateEntry', async () => {
      mockSuccess(mockUpdateEntry, { id: 'e1', data: { title: 'Updated' } })

      await run(envelope('updateEntry', { entryId: 'e1', data: { title: 'Updated' } }))

      expectEmitted('entry.updated', { id: 'e1', data: { title: 'Updated' } })
    })

    it('emits entry.deleted event for successful deleteEntry', async () => {
      mockSuccess(mockDeleteEntry, { id: 'e1' })

      await run(envelope('deleteEntry', { entryId: 'e1' }))

      expectEmitted('entry.deleted', { id: 'e1' })
    })

    it('emits entry.published event for successful publishNow', async () => {
      mockSuccess(mockPublishNow, { id: 'e1', status: 'published' })

      await run(envelope('publishNow', { entryId: 'e1' }))

      expectEmitted('entry.published', { id: 'e1', status: 'published' })
    })

    it('emits relation.linked event for successful linkRelation', async () => {
      mockSuccess(mockLinkRelation, { sourceId: 'e1', targetId: 'e2' })

      await run(envelope('linkRelation', { sourceId: 'e1', targetId: 'e2', fieldId: 'author' }))

      expectEmitted('relation.linked', { sourceId: 'e1', targetId: 'e2' })
    })

    it('emits entry.published too for create-as-published (P3-10)', async () => {
      mockSuccess(mockCreateEntry, { id: 'e1', status: 'published' })

      await run(envelope('createEntry', { collectionId: 'c1', status: 'published', data: {} }))

      // Ticket 8: derived event carries its OWN id (`${outboxEventId}:published`)
      // in both the emit option and metadata — never the primary event id.
      expect(mockEventBusEmit).toHaveBeenCalledWith(
        'entry.published',
        {
          before: null,
          after: { id: 'e1', status: 'published' },
          metadata: { ...emitMetadata(), outboxEventId: 'cmd-uuid:published' },
        },
        { eventId: 'cmd-uuid:published' }
      )
    })

    it('does NOT throw if event emission fails', async () => {
      mockSuccess(mockCreateEntry, { id: 'e1' })
      mockEventBusEmit.mockRejectedValue(new Error('Queue unavailable'))

      const result = await run(envelope('createEntry', { collectionId: 'c1', data: {} }))

      expect(result.status).toBe('success')
      expect(mockEventBusEmit).toHaveBeenCalled()
    })
  })

  describe('sync event emission', () => {
    it('emits a sync change event for successful commands with audit entries', async () => {
      mockSuccess(mockCreateEntry, { id: 'e1', slug: 'test' }, [
        { entityType: 'entry', entityId: 'e1', action: 'create' },
      ])

      await run(
        envelope('createEntry', { collectionId: 'c1', data: { title: 'Test' } }),
        { ...ctx, syncChannel: 'tenant-1' }
      )

      expect(mockPublishSyncEvent).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'change' }),
        'tenant-1'
      )
    })

    it('does not emit sync change event when command has no audit entries', async () => {
      mockSuccess(mockCreateEntry, { id: 'e1' })

      await run(envelope('createEntry', { collectionId: 'c1', data: { title: 'Test' } }))

      expect(mockPublishSyncEvent).not.toHaveBeenCalled()
    })
  })

  describe('preview receipt consumption (C-10)', () => {
    it('consumes preview receipt directly inside executeCommand upon mutation success', async () => {
      const receiptModule = (await import('@/ai/preview-receipt.service')) as any
      const markConsumedSpy = vi
        .spyOn(receiptModule, 'markPreviewReceiptConsumed')
        .mockResolvedValue(true)
      const verifyReceiptSpy = vi.spyOn(receiptModule, 'verifyPreviewReceipt').mockResolvedValue({
        valid: true,
        // R8 P1#1 (MAIN parity): positional consumption index 0.
        matchedIndices: [0],
      })

      mockSuccess(mockCreateEntry, { id: 'e1', title: 'Mutated' })

      const result = await run(
        envelope(
          'createEntry',
          { collectionId: 'c1', data: { title: 'Mutated' } },
          { previewReceipt: 'rcpt-valid-1' }
        )
      )

      expect(result.status).toBe('success')
      expect(verifyReceiptSpy).toHaveBeenCalled()
      expect(markConsumedSpy).toHaveBeenCalledWith('rcpt-valid-1', ctx.kv, undefined, [0])

      markConsumedSpy.mockRestore()
      verifyReceiptSpy.mockRestore()
    })

    it('rejects execution when preview receipt verification fails', async () => {
      const verifyReceiptSpy = await stubReceiptVerificationFailure()

      const result = await run(
        envelope(
          'createEntry',
          { collectionId: 'c1', data: { title: 'Replay' } },
          { previewReceipt: 'rcpt-consumed-1' }
        )
      )

      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('INVALID_PREVIEW_RECEIPT')
      expect(mockCreateEntry).not.toHaveBeenCalled()

      verifyReceiptSpy.mockRestore()
    })

    it('verifies a receipt bound to the request tenant scope (MCP/AI on tenant routes)', async () => {
      const receiptModule = (await import('@/ai/preview-receipt.service')) as any
      receiptModule.__resetPreviewReceiptStoreForTests()
      const command = envelope(
        'createEntry',
        { collectionId: 'c1', data: { title: 'Scoped' } },
        { actor: { userId: 'user1', source: 'ai' }, dryRun: true }
      )
      const receipt = await receiptModule.createPreviewReceipt({
        commands: [command],
        userId: 'user1',
        tenantId: 'tenant-1',
      })
      mockSuccess(mockCreateEntry, { id: 'e1' })

      const result = await run(
        { ...command, dryRun: false, previewReceipt: receipt.receiptId },
        { ...ctx, tenantScope: 'tenant-1' }
      )

      expect(result.error?.code).toBeUndefined()
      expect(result.status).toBe('success')
      expect(mockCreateEntry).toHaveBeenCalled()
      const stored = await receiptModule.getPreviewReceipt(receipt.receiptId, undefined, 'tenant-1')
      expect(stored?.consumedAt).toBeDefined()
    })

    it('still refuses a receipt minted for another tenant', async () => {
      const receiptModule = (await import('@/ai/preview-receipt.service')) as any
      receiptModule.__resetPreviewReceiptStoreForTests()
      const command = envelope(
        'createEntry',
        { collectionId: 'c1', data: { title: 'Foreign' } },
        { actor: { userId: 'user1', source: 'ai' }, dryRun: true }
      )
      const receipt = await receiptModule.createPreviewReceipt({
        commands: [command],
        userId: 'user1',
        tenantId: 'tenant-2',
      })

      const result = await run(
        { ...command, dryRun: false, previewReceipt: receipt.receiptId },
        { ...ctx, tenantScope: 'tenant-1' }
      )

      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('INVALID_PREVIEW_RECEIPT')
      expect(mockCreateEntry).not.toHaveBeenCalled()
    })
  })

  describe('durable command idempotency (C-10)', () => {
    it('returns prior committed success result without re-executing mutations', async () => {
      const findByIdSpy = await stubCommittedCommand(
        committedRecord('idem_key-abc', 'createEntry', {
          payload: { collectionId: 'c1', data: { title: 'First' } },
          result: { id: 'e1', title: 'First' },
        })
      )

      const result = await run(
        envelope(
          'createEntry',
          { collectionId: 'c1', data: { title: 'First' } },
          { idempotencyKey: 'key-abc' }
        )
      )

      expect(result.status).toBe('success')
      expect(result.commandId).toBe('idem_key-abc')
      expect(result.data).toEqual({ id: 'e1', title: 'First' })
      expect(mockCreateEntry).not.toHaveBeenCalled()

      findByIdSpy.mockRestore()
    })

    it('returns IDEMPOTENCY_CONFLICT when key is reused with a different command type', async () => {
      const findByIdSpy = await stubCommittedCommand(
        committedRecord('idem_key-abc', 'deleteEntry')
      )

      const result = await run(
        envelope(
          'createEntry',
          { collectionId: 'c1', data: { title: 'Mismatch' } },
          { idempotencyKey: 'key-abc' }
        )
      )

      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('IDEMPOTENCY_CONFLICT')
      expect(mockCreateEntry).not.toHaveBeenCalled()

      findByIdSpy.mockRestore()
    })

    it('returns IDEMPOTENCY_CONFLICT when key is reused with a different payload', async () => {
      const findByIdSpy = await stubCommittedCommand(
        committedRecord('idem_key-abc', 'createEntry', {
          payload: { collectionId: 'c1', data: { title: 'Original' } },
          result: { id: 'e1' },
        })
      )

      const result = await run(
        envelope(
          'createEntry',
          { collectionId: 'c1', data: { title: 'Different Payload' } },
          { idempotencyKey: 'key-abc' }
        )
      )

      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('IDEMPOTENCY_CONFLICT')
      expect(mockCreateEntry).not.toHaveBeenCalled()

      findByIdSpy.mockRestore()
    })

    it('supports durable idempotency retries for transaction commands', async () => {
      const transactionPayload = { commands: [{ type: 'createEntry', payload: { a: 1 } }] }
      const findByIdSpy = await stubCommittedCommand(
        committedRecord('idem_tx-123', 'transaction', {
          payload: transactionPayload,
          result: { subResults: [{ status: 'success' }], totalCommands: 1 },
        })
      )

      const result = await run(
        envelope('transaction', transactionPayload, { idempotencyKey: 'tx-123' })
      )

      expect(result.status).toBe('success')
      expect(result.commandId).toBe('idem_tx-123')
      expect(mockCreateEntry).not.toHaveBeenCalled()

      findByIdSpy.mockRestore()
    })

    it('verifies and rejects transactions with invalid preview receipts', async () => {
      const verifyReceiptSpy = await stubReceiptVerificationFailure()

      const result = await run(
        envelope(
          'transaction',
          { commands: [{ type: 'createEntry', payload: { a: 1 } }] },
          { previewReceipt: 'rcpt-invalid' }
        )
      )

      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('INVALID_PREVIEW_RECEIPT')
      expect(mockCreateEntry).not.toHaveBeenCalled()

      verifyReceiptSpy.mockRestore()
    })

    it('recovers gracefully and returns committed result when concurrent duplicate command hits unique constraint collision on recordCommand', async () => {
      const findByIdSpy = await stubCommittedCommandAfterMiss(
        committedRecord('idem_concurrent-key', 'createEntry', {
          payload: { collectionId: 'c1', data: { title: 'Concurrent' } },
          result: { id: 'e1', title: 'Concurrent' },
        })
      )
      const insertProcessedSpy = await stubProcessedCommandCollision()
      mockSuccess(mockCreateEntry, { id: 'e1', title: 'Concurrent' })

      const result = await run(
        envelope(
          'createEntry',
          { collectionId: 'c1', data: { title: 'Concurrent' } },
          { idempotencyKey: 'concurrent-key' }
        )
      )

      expect(result.status).toBe('success')
      expect(result.commandId).toBe('idem_concurrent-key')
      expect(result.data).toEqual({ id: 'e1', title: 'Concurrent' })

      findByIdSpy.mockRestore()
      insertProcessedSpy.mockRestore()
    })

    it('returns IDEMPOTENCY_CONFLICT when concurrent collision occurs with different payload', async () => {
      const findByIdSpy = await stubCommittedCommandAfterMiss(
        committedRecord('idem_concurrent-conflict', 'createEntry', {
          payload: { collectionId: 'c1', data: { title: 'FirstPayload' } },
          result: { id: 'e1' },
        })
      )
      const insertProcessedSpy = await stubProcessedCommandCollision()
      mockSuccess(mockCreateEntry, { id: 'e2' })

      const result = await run(
        envelope(
          'createEntry',
          { collectionId: 'c1', data: { title: 'DifferentPayload' } },
          { idempotencyKey: 'concurrent-conflict' }
        )
      )

      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('IDEMPOTENCY_CONFLICT')

      findByIdSpy.mockRestore()
      insertProcessedSpy.mockRestore()
    })

    it('returns cached dry_run outcome when idempotency key is reused for dry run', async () => {
      const findByIdSpy = await stubCommittedCommand(
        committedRecord('idem_dry-run-key', 'createEntry', {
          payload: { collectionId: 'c1' },
          result: {
            diff: [{ field: 'status', action: 'add', before: null, after: 'draft' }],
            previewReceipt: 'rcpt-preview-1',
          },
          status: 'dry_run',
        })
      )

      const result = await run(
        envelope('createEntry', { collectionId: 'c1' }, { idempotencyKey: 'dry-run-key', dryRun: true })
      )

      expect(result.status).toBe('dry_run')
      expect(result.commandId).toBe('idem_dry-run-key')
      expect(result.diff).toEqual([
        { field: 'status', action: 'add', before: null, after: 'draft' },
      ])
      expect(result.previewReceipt).toBe('rcpt-preview-1')

      findByIdSpy.mockRestore()
    })
  })

  describe('failed and pending idempotency replay', () => {
    const PAYLOAD = { collectionId: 'c1', data: { title: 'First' } }

    it('replays the stored error for a failed prior execution without re-running the handler', async () => {
      const findByIdSpy = await stubCommittedCommand(
        committedRecord('idem_fail-key', 'createEntry', {
          payload: PAYLOAD,
          result: { error: { code: 'UPSTREAM_REJECTED', message: 'provider said no' } },
          status: 'failed',
        })
      )

      const result = await run(envelope('createEntry', PAYLOAD, { idempotencyKey: 'fail-key' }))

      expect(result.status).toBe('failed')
      expect(result.commandId).toBe('idem_fail-key')
      expect(result.error).toEqual({ code: 'UPSTREAM_REJECTED', message: 'provider said no' })
      expect(mockCreateEntry).not.toHaveBeenCalled()

      findByIdSpy.mockRestore()
    })

    it('falls back to COMMAND_FAILED when the failed record carries no stored error', async () => {
      const findByIdSpy = await stubCommittedCommand(
        committedRecord('idem_fail-bare', 'createEntry', {
          payload: PAYLOAD,
          result: {},
          status: 'failed',
        })
      )

      const result = await run(envelope('createEntry', PAYLOAD, { idempotencyKey: 'fail-bare' }))

      expect(result.status).toBe('failed')
      expect(result.error).toEqual({
        code: 'COMMAND_FAILED',
        message: 'Prior command execution failed',
      })
      expect(mockCreateEntry).not.toHaveBeenCalled()

      findByIdSpy.mockRestore()
    })

    it('returns CONCURRENT_REQUEST while the prior execution is still pending', async () => {
      const pending = {
        ...committedRecord('idem_pend-key', 'createEntry', { payload: PAYLOAD }),
        status: 'pending',
      }
      const findByIdSpy = await stubCommittedCommand(
        pending as unknown as ReturnType<typeof committedRecord>
      )

      const result = await run(envelope('createEntry', PAYLOAD, { idempotencyKey: 'pend-key' }))

      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('CONCURRENT_REQUEST')
      expect(mockCreateEntry).not.toHaveBeenCalled()

      findByIdSpy.mockRestore()
    })

    it('executes normally when the idempotency lookup itself fails', async () => {
      const { commandsRepository } = (await import('../../commands/commands.repository')) as any
      vi.spyOn(commandsRepository, 'findById').mockRejectedValue(new Error('db unavailable'))
      mockSuccess(mockCreateEntry, { id: 'e1' })

      const result = await run(envelope('createEntry', PAYLOAD, { idempotencyKey: 'throws-key' }))

      expect(result.status).toBe('success')
      expect(mockCreateEntry).toHaveBeenCalled()
    })
  })

  describe('executor gate role resolution', () => {
    async function stubUserRole(role: string | null) {
      const { usersRepository } = (await import('@/users/users.repository')) as any
      return vi.spyOn(usersRepository, 'findRoleById').mockResolvedValue(role)
    }

    it('admits editor, superadmin, and owner boundary roles', async () => {
      for (const actorRole of ['editor', 'superadmin', 'owner']) {
        mockSuccess(mockCreateEntry, { id: 'e1' })
        ctx.actorRole = actorRole

        const result = await run(envelope('createEntry', { collectionId: 'c1', data: {} }))

        expect(result.status).toBe('success')
      }
      expect(mockCreateEntry).toHaveBeenCalledTimes(3)
    })

    it('denies member, viewer, and unknown roles', async () => {
      for (const actorRole of ['member', 'viewer', 'unknown']) {
        ctx.actorRole = actorRole

        const result = await run(envelope('createEntry', { collectionId: 'c1', data: {} }))

        expect(result.status).toBe('failed')
        expect(result.error?.code).toBe('FORBIDDEN')
        expect(result.error?.message).toContain(`Role '${actorRole}' is not allowed`)
      }
      expect(mockCreateEntry).not.toHaveBeenCalled()
    })

    it('resolves the persisted role from the DB when no boundary role is set', async () => {
      delete (ctx as Partial<CommandContext>).actorRole
      await stubUserRole('editor')
      mockSuccess(mockCreateEntry, { id: 'e1' })

      const result = await run(envelope('createEntry', { collectionId: 'c1', data: {} }))

      expect(result.status).toBe('success')
      expect(mockCreateEntry).toHaveBeenCalled()
    })

    it('falls back to bootstrap admin for the first user when the DB role is missing', async () => {
      delete (ctx as Partial<CommandContext>).actorRole
      await stubUserRole(null)
      const { usersRepository } = (await import('@/users/users.repository')) as any
      vi.spyOn(usersRepository, 'findFirstUserId').mockResolvedValue('user1')
      mockSuccess(mockCreateEntry, { id: 'e1' })

      const result = await run(envelope('createEntry', { collectionId: 'c1', data: {} }))

      expect(result.status).toBe('success')
    })

    it('denies fail-closed when role resolution throws', async () => {
      delete (ctx as Partial<CommandContext>).actorRole
      const { usersRepository } = (await import('@/users/users.repository')) as any
      vi.spyOn(usersRepository, 'findRoleById').mockRejectedValue(new Error('db unavailable'))

      const result = await run(envelope('createEntry', { collectionId: 'c1', data: {} }))

      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('FORBIDDEN')
      expect(result.error?.message).toBe(
        'Actor role could not be resolved; command execution denied'
      )
      expect(mockCreateEntry).not.toHaveBeenCalled()
    })

    it('honours trustedInternal without consulting the DB', async () => {
      delete (ctx as Partial<CommandContext>).actorRole
      ctx.trustedInternal = true
      const { usersRepository } = (await import('@/users/users.repository')) as any
      const roleSpy = vi
        .spyOn(usersRepository, 'findRoleById')
        .mockRejectedValue(new Error('must not be called'))
      mockSuccess(mockCreateEntry, { id: 'e1' })

      const result = await run(envelope('createEntry', { collectionId: 'c1', data: {} }))

      expect(result.status).toBe('success')
      expect(roleSpy).not.toHaveBeenCalled()
    })
  })

  describe('transaction aggregate budget and sub-envelope hardening', () => {
    const bulkSub = (ids: string[]) => ({
      type: 'bulkUpdate',
      payload: { collectionId: 'c1', entryIds: ids },
    })
    const ids = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => `${prefix}-${i}`)

    it('rejects a transaction whose bulk subs aggregate past 500 targets', async () => {
      const commands = Array.from({ length: 6 }, (_, s) => bulkSub(ids(100, `sub${s}`)))

      const result = await run(envelope('transaction', { commands }))

      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('VALIDATION_ERROR')
      expect(result.error?.message).toBe(
        'Transaction aggregate targets exceeds maximum of 500'
      )
      expect(mockBulkUpdate).not.toHaveBeenCalled()
    })

    it('counts the ids alias toward the aggregate budget', async () => {
      const commands = [
        { type: 'bulkUpdate', payload: { collectionId: 'c1', ids: ids(501, 'alias') } },
      ]

      const result = await run(envelope('transaction', { commands }))

      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('VALIDATION_ERROR')
      expect(result.error?.message).toBe(
        'Transaction aggregate targets exceeds maximum of 500'
      )
      expect(mockBulkUpdate).not.toHaveBeenCalled()
    })

    it('allows a transaction at exactly 500 aggregate targets', async () => {
      mockSuccess(mockBulkUpdate, { updated: 100 })
      const commands = Array.from({ length: 5 }, (_, s) => bulkSub(ids(100, `sub${s}`)))

      const result = await run(envelope('transaction', { commands }))

      expect(result.status).toBe('success')
      expect(mockBulkUpdate).toHaveBeenCalledTimes(5)
    })

    it('rejects a sub-envelope whose actor shape is malformed', async () => {
      const commands = [
        {
          type: 'createEntry',
          payload: { collectionId: 'c1', data: {} },
          actor: { userId: 42, source: 'admin' },
        },
      ]

      const result = await run(envelope('transaction', { commands }))

      expect(result.status).toBe('failed')
      expect(result.error?.code).toBe('VALIDATION_ERROR')
      expect(result.error?.message).toBe('Invalid actor on command envelope at index 0')
      expect(mockCreateEntry).not.toHaveBeenCalled()
    })
  })
})
