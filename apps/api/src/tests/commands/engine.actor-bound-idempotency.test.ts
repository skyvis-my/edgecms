/**
 * ROUND 5 ROOT / Q4d — an idempotency slot belongs to the actor that reserved it.
 *
 * `checkIdempotency` identifies a stored outcome by (tenant-namespaced row id,
 * commandType, JSON payload). It never compared `envelope.actor.userId`, so two users of
 * ONE TENANT who reused a key suppressed each other's mutation and the second caller was
 * handed the first caller's stored `result` in the response body. For `createEntry` that
 * result is an entry id the second user had no business receiving.
 *
 * Latent for as long as `/push` envelopes reached the engine keyless; reachable from the
 * moment lane e4 accepted `Idempotency-Key` / per-command keys (and reachable from a
 * client-derived key, which is what the admin half of that fix is doing). The tenant clause
 * added earlier this round stops cross-tenant reads; this stops intra-tenant ones.
 *
 * Same in-memory store shape as engine.tenant-idempotency.test.ts, because the defect is
 * only observable if the double actually applies the predicate and returns the row.
 */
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

const TENANT = 'tenant-x'

function ctxFor(db: Database, userId: string): CommandContext {
  return {
    db,
    actor: { userId, source: 'admin' },
    syncChannel: TENANT,
    // Fixture flag only: skips the role lookup this double cannot serve.
    trustedInternal: true,
  }
}

function envelope(userId: string, overrides: Record<string, unknown> = {}) {
  return {
    type: 'createEntry',
    payload: { collectionId: 'c1', data: { title: 'Shared key' } },
    actor: { userId, source: 'admin' },
    timestamp: new Date().toISOString(),
    ...overrides,
  } as never
}

describe('actor-bound idempotency inside one tenant', () => {
  let store: ReturnType<typeof makeStoreDb>

  beforeEach(() => {
    vi.clearAllMocks()
    store = makeStoreDb()
    vi.spyOn(eventBus, 'emit').mockImplementation(async () => {})
    // The stored result is something only the reserving user may ever see.
    mockCreateEntry.mockImplementation(async (ctx: CommandContext) => ({
      success: true,
      data: { owner: ctx.actor?.userId, secret: `secret-of-${ctx.actor?.userId}` },
      auditEntries: [],
    }))
  })

  it('refuses a second user who reuses another user\'s key instead of replaying their result', async () => {
    const first = await executeCommand(ctxFor(store.db, 'user-a'), envelope('user-a', { idempotencyKey: 'shared' }))
    expect(first.status).toBe('success')

    const second = await executeCommand(ctxFor(store.db, 'user-b'), envelope('user-b', { idempotencyKey: 'shared' }))

    expect(second.status).toBe('failed')
    expect(second.error?.code).toBe('IDEMPOTENCY_CONFLICT')
    expect(second.error?.message).toContain('shared')
    // The mutation is not re-run for the second caller...
    expect(mockCreateEntry).toHaveBeenCalledTimes(1)
    // ...and their stored outcome never crosses the actor line.
    const serialized = JSON.stringify(second)
    expect(serialized).not.toContain('secret-of-user-a')
    expect(serialized).not.toContain('user-a')
  })

  it('still replays to the same user, which is the whole point of the key', async () => {
    const ctx = ctxFor(store.db, 'user-a')
    const first = await executeCommand(ctx, envelope('user-a', { idempotencyKey: 'replay' }))
    const second = await executeCommand(ctx, envelope('user-a', { idempotencyKey: 'replay' }))

    expect(first.status).toBe('success')
    expect(second.status).toBe('success')
    expect(second.data).toEqual({ owner: 'user-a', secret: 'secret-of-user-a' })
    expect(mockCreateEntry).toHaveBeenCalledTimes(1)
  })

  it('leaves a legacy row with no stored actor replayable rather than wedging the key', async () => {
    store.rows.set(`${TENANT}:idem_legacy`, {
      id: `${TENANT}:idem_legacy`,
      commandType: 'createEntry',
      payload: { collectionId: 'c1', data: { title: 'Shared key' } },
      actor: null,
      result: { owner: 'ghost' },
      status: 'success',
      tenantScope: TENANT,
      executedAt: '2026-06-08T00:00:00.000Z',
    })

    const result = await executeCommand(ctxFor(store.db, 'user-a'), envelope('user-a', { idempotencyKey: 'legacy' }))

    // Pre-existing rows carry no actor; treating "unknown" as a mismatch would
    // permanently poison every key written before this change.
    expect(result.status).toBe('success')
    expect(mockCreateEntry).not.toHaveBeenCalled()
  })

  it('names the actor collision instead of reporting another user\'s in-flight work', async () => {
    // Deterministic stand-in for "user-a reserved this key and is mid-execution":
    // whether a real pending row exists at the instant B reads depends on
    // microtask interleaving, which is the documented fail-open reservation
    // window (Q4a residual), not what this case is about.
    store.rows.set(`${TENANT}:idem_racing`, {
      id: `${TENANT}:idem_racing`,
      commandType: 'createEntry',
      payload: { collectionId: 'c1', data: { title: 'Shared key' } },
      actor: { userId: 'user-a', source: 'admin' },
      result: null,
      status: 'pending',
      tenantScope: TENANT,
      executedAt: '2026-06-08T00:00:00.000Z',
    })

    const second = await executeCommand(ctxFor(store.db, 'user-b'), envelope('user-b', { idempotencyKey: 'racing' }))

    expect(second.status).toBe('failed')
    // The actor gate runs before the pending branch, so B is not told that a
    // tenant-mate is currently processing this key.
    expect(second.error?.code).toBe('IDEMPOTENCY_CONFLICT')
    expect(second.error?.message).toContain('different actor')
    expect(second.error?.message).not.toContain('currently processing')
    expect(JSON.stringify(second)).not.toContain('user-a')
    expect(mockCreateEntry).not.toHaveBeenCalled()
  })
})
