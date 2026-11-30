import { beforeEach, describe, expect, it, mock, vi } from 'bun:test'
import { processedCommands } from '@/database/schema'
import type { Database } from '@/database/db'
import type { EntryRow } from '@/entries/entries.repository'
import type { CommandContext } from '../../commands/engine'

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

mock.module('@/cache/invalidation.service', () => ({
  extractCacheTagsFromCommand: vi.fn().mockReturnValue([]),
  invalidateByTags: vi.fn().mockResolvedValue({ invalidatedKeys: [] }),
}))

mock.module('@/sync/sync-events', () => ({ publishSyncEvent: vi.fn() }))
mock.module('@/plugins/plugin-registry', () => ({ pluginRegistry: { execute: vi.fn() } }))

// NOTE: diff.service is intentionally NOT mocked here — the bound under test
// lives in the real preview path.
mock.module('@/entries/entries.repository', () => ({
  entriesRepository: { findById: vi.fn(), findByIds: vi.fn(), findAll: vi.fn() },
  ENTRY_BATCH_MAX_IDS: 100,
}))

import { entriesRepository } from '@/entries/entries.repository'
import { handleBulkUpdate } from '@/commands/handlers/entry-handlers'
import { eventBus } from '@/webhooks/event-bus'

const { executeCommand } = await import(`../../commands/engine?bypass=${Date.now()}`)

const mockFindById = entriesRepository.findById as unknown as ReturnType<typeof vi.fn>
const mockFindByIds = entriesRepository.findByIds as unknown as ReturnType<typeof vi.fn>
const mockBulkUpdate = handleBulkUpdate as unknown as ReturnType<typeof vi.fn>

function scalarValues(node: unknown): unknown[] {
  const out: unknown[] = []
  const seen = new Set<unknown>()
  const walk = (current: unknown) => {
    if (!current || typeof current !== 'object' || seen.has(current)) return
    seen.add(current)
    const record = current as Record<string, unknown>
    if ('value' in record && !Array.isArray(record.value)) {
      out.push(record.value)
      return
    }
    if (Array.isArray(record.queryChunks)) {
      for (const chunk of record.queryChunks) walk(chunk)
    }
  }
  walk(node)
  return out
}

/** processed_commands double so the idempotency reservation is observable. */
function makeStoreDb() {
  const rows = new Map<string, Record<string, unknown>>()
  const db = {
    select: vi.fn(() => {
      let predicate: unknown
      const chain: Record<string, unknown> = {
        from: () => chain,
        where: (p: unknown) => {
          predicate = p
          return chain
        },
        limit: async () => {
          const values = scalarValues(predicate)
          for (const row of rows.values()) {
            if (String(row.id) !== String(values[0])) continue
            if (values.length > 1 && String(row.tenantScope ?? '') !== String(values[1])) continue
            return [row]
          }
          return []
        },
      }
      return chain
    }),
    insert: vi.fn((table: unknown) => ({
      values: (v: Record<string, unknown>) => {
        const tracked = table === processedCommands
        const key = String(v.id ?? '')
        if (tracked && !rows.has(key)) rows.set(key, { ...v })
        const builder = Promise.resolve([]) as Promise<unknown[]> & {
          onConflictDoUpdate?: (args: {
            target: unknown
            set: Record<string, unknown>
          }) => Promise<unknown[]>
        }
        if (tracked) {
          builder.onConflictDoUpdate = async ({ set }) => {
            rows.set(key, { ...v, ...rows.get(key), ...set })
            return []
          }
        }
        return builder
      },
    })),
  } as unknown as Database
  return { db, rows }
}

function makeCtx() {
  const store = makeStoreDb()
  const ctx: CommandContext = {
    db: store.db,
    actor: { userId: 'user1', source: 'admin' },
    tenantScope: 'tenant-a',
    syncChannel: 'tenant-a',
    // Fixture flag only (see engine.test.ts:94-103): skips the role lookup this
    // double cannot serve.
    trustedInternal: true,
  }
  return { ctx, rows: store.rows }
}

function bulkEnvelope(entryIds: string[], overrides: Record<string, unknown> = {}) {
  return {
    type: 'bulkUpdate',
    payload: { entryIds, updates: { status: 'published' } },
    actor: { userId: 'user1', source: 'admin' },
    timestamp: new Date().toISOString(),
    ...overrides,
  } as never
}

function draftEntries(ids: string[]): EntryRow[] {
  return ids.map((id) => ({ id, status: 'draft', slug: `s-${id}`, data: {} }) as unknown as EntryRow)
}

describe('dryRun bulkUpdate batch bound', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(eventBus, 'emit').mockImplementation(async () => {})
  })

  it('rejects an over-cap dryRun preview without issuing any entry read', async () => {
    const { ctx, rows } = makeCtx()
    const entryIds = Array.from({ length: 101 }, (_, i) => `e${i}`)

    const result = await executeCommand(ctx, bulkEnvelope(entryIds, { dryRun: true }))

    expect(result.status).toBe('failed')
    expect(result.error?.code).toBe('BAD_REQUEST')
    expect(result.error?.message).toContain('100')
    expect(mockFindByIds).not.toHaveBeenCalled()
    expect(mockFindById).not.toHaveBeenCalled()
    expect(mockBulkUpdate).not.toHaveBeenCalled()
    // An unkeyed preview rejection reserves nothing.
    expect(rows.size).toBe(0)
  })

  it('terminalizes the key instead of leaving it stuck at CONCURRENT_REQUEST', async () => {
    const { ctx } = makeCtx()
    const oversized = Array.from({ length: 101 }, (_, i) => `e${i}`)

    const rejected = await executeCommand(
      ctx,
      bulkEnvelope(oversized, { dryRun: true, idempotencyKey: 'bulk-preview' })
    )
    expect(rejected.error?.code).toBe('BAD_REQUEST')

    const replay = await executeCommand(
      ctx,
      bulkEnvelope(oversized, { dryRun: true, idempotencyKey: 'bulk-preview' })
    )
    expect(replay.error?.code).toBe('BAD_REQUEST')
    expect(replay.error?.code).not.toBe('CONCURRENT_REQUEST')
    expect(mockFindByIds).not.toHaveBeenCalled()
    expect(mockFindById).not.toHaveBeenCalled()
  })

  it('does not poison other keys of the same tenant after an over-cap rejection', async () => {
    const { ctx } = makeCtx()
    const oversized = Array.from({ length: 500 }, (_, i) => `e${i}`)
    await executeCommand(ctx, bulkEnvelope(oversized, { dryRun: true, idempotencyKey: 'bad-key' }))

    mockFindByIds.mockResolvedValue(draftEntries(['e1']))
    const retry = await executeCommand(ctx, bulkEnvelope(['e1'], { dryRun: true, idempotencyKey: 'good-key' }))

    expect(retry.status).toBe('dry_run')
    expect(retry.diff).toEqual([{ field: '[e1].status', before: 'draft', after: 'published', action: 'update' }])
  })

  it('bounds an over-cap dryRun nested in a transaction', async () => {
    const { ctx } = makeCtx()
    const oversized = Array.from({ length: 250 }, (_, i) => `e${i}`)

    const result = await executeCommand(
      ctx,
      {
        type: 'transaction',
        payload: { commands: [bulkEnvelope(oversized, { dryRun: true })] },
        actor: { userId: 'user1', source: 'admin' },
        timestamp: new Date().toISOString(),
      } as never
    )

    expect(mockFindByIds).not.toHaveBeenCalled()
    expect(mockFindById).not.toHaveBeenCalled()
    const subResults = (result.data as { subResults?: { error?: { code: string } }[] } | undefined)?.subResults
    expect(subResults?.[0]?.error?.code).toBe('BAD_REQUEST')
  })

  it('previews an at-cap request from one batched read', async () => {
    const { ctx } = makeCtx()
    const entryIds = Array.from({ length: 100 }, (_, i) => `e${i}`)
    mockFindByIds.mockResolvedValue(draftEntries(entryIds))

    const result = await executeCommand(ctx, bulkEnvelope(entryIds, { dryRun: true }))

    expect(result.status).toBe('dry_run')
    expect(mockFindByIds).toHaveBeenCalledTimes(1)
    expect(mockFindById).not.toHaveBeenCalled()
    expect(result.diff).toHaveLength(100)
    expect(result.diff?.[0]).toEqual({ field: '[e0].status', before: 'draft', after: 'published', action: 'update' })
  })

  it('leaves the executing path on the handler-side cap', async () => {
    const { ctx } = makeCtx()
    const oversized = Array.from({ length: 101 }, (_, i) => `e${i}`)
    mockBulkUpdate.mockResolvedValue({
      success: false,
      error: { code: 'BAD_REQUEST', message: 'entryIds exceeds maximum of 100' },
    })

    const result = await executeCommand(ctx, bulkEnvelope(oversized))

    expect(result.status).toBe('failed')
    expect(mockBulkUpdate).toHaveBeenCalledTimes(1)
    expect(mockFindByIds).not.toHaveBeenCalled()
  })
})
