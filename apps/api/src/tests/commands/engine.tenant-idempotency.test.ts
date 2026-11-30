import { beforeEach, describe, expect, it, mock, vi } from 'bun:test'
import { processedCommands } from '@/database/schema'
import type { Database } from '@/database/db'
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

mock.module('@/commands/diff.service', () => ({
  computeDiff: vi.fn().mockResolvedValue([]),
}))

mock.module('@/cache/invalidation.service', () => ({
  extractCacheTagsFromCommand: vi.fn().mockReturnValue([]),
  invalidateByTags: vi.fn().mockResolvedValue({ invalidatedKeys: [] }),
}))

mock.module('@/sync/sync-events', () => ({
  publishSyncEvent: vi.fn(),
}))

mock.module('@/plugins/plugin-registry', () => ({
  pluginRegistry: { execute: vi.fn() },
}))

import { handleCreateEntry } from '../../commands/handlers/entry-handlers'
import { eventBus } from '@/webhooks/event-bus'

const { executeCommand } = await import(`../../commands/engine?bypass=${Date.now()}`)

const mockCreateEntry = handleCreateEntry as unknown as ReturnType<typeof vi.fn>

type StoredRow = Record<string, unknown>

/**
 * Collect the bound parameter values of a drizzle WHERE predicate, in order.
 * `eq(id, X)` yields [X]; `and(eq(id, X), eq(tenantScope, Y))` yields [X, Y]
 * with the params nested one level deeper, so the walk must be recursive —
 * that nesting is exactly what makes the tenant predicate observable here.
 * Drizzle StringChunks also carry a `value` (an array of literal SQL text), so
 * only scalar values are treated as bound parameters.
 */
function boundValues(predicate: unknown): unknown[] {
  const out: unknown[] = []
  const seen = new Set<unknown>()
  const walk = (node: unknown) => {
    if (!node || typeof node !== 'object' || seen.has(node)) return
    seen.add(node)
    const record = node as Record<string, unknown>
    if ('value' in record && !Array.isArray(record.value)) {
      out.push(record.value)
      return
    }
    if (Array.isArray(record.queryChunks)) {
      for (const chunk of record.queryChunks) walk(chunk)
    }
  }
  walk(predicate)
  return out
}

/**
 * In-memory processed_commands store that actually applies the WHERE
 * predicate, so a lookup that forgot its tenant clause returns the other
 * tenant's row (the defect) instead of silently passing.
 */
function makeStoreDb() {
  const rows = new Map<string, StoredRow>()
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
          const values = boundValues(predicate)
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
      values: (v: StoredRow) => {
        const tracked = table === processedCommands
        const key = String(v.id ?? '')
        if (tracked && !rows.has(key)) rows.set(key, { ...v })
        const builder = Promise.resolve([]) as Promise<unknown[]> & {
          onConflictDoUpdate?: (args: { target: unknown; set: StoredRow }) => Promise<unknown[]>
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

function scopedCtx(db: Database, syncChannel: string): CommandContext {
  return {
    db,
    actor: { userId: 'user-1', source: 'admin' },
    syncChannel,
    // Fixture flag only (same contract as engine.test.ts:94-103): skips the
    // role lookup this double cannot serve. RBAC itself is covered elsewhere.
    trustedInternal: true,
  }
}

function envelope(overrides: Record<string, unknown> = {}) {
  return {
    type: 'createEntry',
    payload: { collectionId: 'c1', data: { title: 'Shared key' } },
    actor: { userId: 'user-1', source: 'admin' },
    timestamp: new Date().toISOString(),
    ...overrides,
  } as never
}

describe('command engine tenant-scoped idempotency', () => {
  let store: ReturnType<typeof makeStoreDb>

  beforeEach(() => {
    vi.clearAllMocks()
    store = makeStoreDb()
    vi.spyOn(eventBus, 'emit').mockImplementation(async () => {})
    // Each tenant's handler returns a body only that tenant could produce, so
    // a cross-tenant read shows up as the wrong `owner` value.
    mockCreateEntry.mockImplementation(async (ctx: CommandContext) => ({
      success: true,
      data: { owner: ctx.syncChannel, secret: `secret-of-${ctx.syncChannel}` },
      auditEntries: [],
    }))
  })

  it('executes independently for two tenants sharing an idempotency key and payload', async () => {
    const first = await executeCommand(scopedCtx(store.db, 'tenant-a'), envelope({ idempotencyKey: 'shared-key' }))
    const second = await executeCommand(scopedCtx(store.db, 'tenant-b'), envelope({ idempotencyKey: 'shared-key' }))

    expect(first.status).toBe('success')
    expect(second.status).toBe('success')
    expect(mockCreateEntry).toHaveBeenCalledTimes(2)

    // The defect: the second call replayed tenant-a's stored result body.
    expect(second.data).toEqual({ owner: 'tenant-b', secret: 'secret-of-tenant-b' })
    expect(second.data?.secret).not.toBe('secret-of-tenant-a')
  })

  it('namespaces stored ids so the same key cannot collide across tenants', async () => {
    await executeCommand(scopedCtx(store.db, 'tenant-a'), envelope({ idempotencyKey: 'shared-key' }))
    await executeCommand(scopedCtx(store.db, 'tenant-b'), envelope({ idempotencyKey: 'shared-key' }))

    expect([...store.rows.keys()].sort()).toEqual([
      'tenant-a:idem_shared-key',
      'tenant-b:idem_shared-key',
    ])
    expect(store.rows.get('tenant-a:idem_shared-key')?.result).toEqual({
      owner: 'tenant-a',
      secret: 'secret-of-tenant-a',
    })
  })

  it('treats a key reserved by another tenant as not-found instead of IDEMPOTENCY_CONFLICT', async () => {
    // tenant-b already committed this key with a different command type.
    store.rows.set('idem_probe-key', {
      id: 'idem_probe-key',
      commandType: 'deleteEntry',
      payload: { entryId: 'victim-entry' },
      actor: { userId: 'other', source: 'admin' },
      result: { deleted: 'victim-entry' },
      status: 'success',
      tenantScope: 'tenant-b',
      executedAt: '2026-06-08T00:00:00.000Z',
    })

    const result = await executeCommand(scopedCtx(store.db, 'tenant-a'), envelope({ idempotencyKey: 'probe-key' }))

    expect(result.error?.code).not.toBe('IDEMPOTENCY_CONFLICT')
    expect(result.status).toBe('success')
    expect(mockCreateEntry).toHaveBeenCalledTimes(1)
    // No existence oracle: the other tenant's command type/ids/result never appear.
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain('deleteEntry')
    expect(serialized).not.toContain('victim-entry')
  })

  it('applies the tenant predicate even when the stored id is already namespaced', async () => {
    // Simulates a row carrying the correct namespaced id but a foreign
    // tenantScope column: the lookup must still miss on the predicate alone.
    store.rows.set('tenant-a:idem_prefixed-key', {
      id: 'tenant-a:idem_prefixed-key',
      commandType: 'deleteEntry',
      payload: {},
      actor: { userId: 'other', source: 'admin' },
      result: { leaked: true },
      status: 'success',
      tenantScope: 'tenant-b',
      executedAt: '2026-06-08T00:00:00.000Z',
    })

    const result = await executeCommand(scopedCtx(store.db, 'tenant-a'), envelope({ idempotencyKey: 'prefixed-key' }))

    expect(result.status).toBe('success')
    expect(result.data).toEqual({ owner: 'tenant-a', secret: 'secret-of-tenant-a' })
  })

  it('keeps replay semantics inside a single tenant scope', async () => {
    const ctx = scopedCtx(store.db, 'tenant-a')
    const first = await executeCommand(ctx, envelope({ idempotencyKey: 'replay-key' }))
    const second = await executeCommand(ctx, envelope({ idempotencyKey: 'replay-key' }))

    expect(first.status).toBe('success')
    expect(second.status).toBe('success')
    expect(second.data).toEqual({ owner: 'tenant-a', secret: 'secret-of-tenant-a' })
    expect(mockCreateEntry).toHaveBeenCalledTimes(1)
  })

  it('still reports IDEMPOTENCY_CONFLICT for a same-tenant key reuse with a different type', async () => {
    const ctx = scopedCtx(store.db, 'tenant-a')
    await executeCommand(ctx, envelope({ idempotencyKey: 'reuse-key' }))

    const conflict = await executeCommand(
      ctx,
      envelope({ idempotencyKey: 'reuse-key', type: 'deleteEntry', payload: { entryId: 'e9' } })
    )

    expect(conflict.status).toBe('failed')
    expect(conflict.error?.code).toBe('IDEMPOTENCY_CONFLICT')
    expect(conflict.error?.message).toContain('reuse-key')
  })

  it('leaves non-idempotency-keyed command ids unchanged', async () => {
    const result = await executeCommand(scopedCtx(store.db, 'tenant-a'), envelope())

    expect(result.status).toBe('success')
    expect(result.commandId).not.toContain('idem_')
    expect(result.commandId).not.toContain(':')
  })
})
