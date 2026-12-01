/**
 * R6-E-D: the command ledger's mutual-exclusion guarantee.
 *
 * The engine pre-reserves an idempotency slot ('pending') before any handler
 * runs so a double-submitted mutation (retry, duplicate offline-queue replay,
 * concurrent identical request) cannot execute twice. That guarantee rests on
 * the reservation being an operation that FAILS when the slot is already taken.
 * Before this fix it was not: `commandsRepository.insertProcessedCommand` emitted
 * `ON CONFLICT DO UPDATE` for every write, including the 'pending' reservation,
 * so two concurrent reservations both "succeeded", `slotReserved` was true for
 * every racer, and the `catch` block in engine.ts that is documented to return
 * CONCURRENT_REQUEST was unreachable.
 *
 * These tests run against real SQLite through the same D1 surface production
 * uses (`createRealD1` -> `createDb`), because the property under test is a
 * primary-key constraint violation. No mock double can express it: a hand-rolled
 * in-memory store has no constraint to violate, which is exactly why the dead
 * guard survived every existing suite.
 *
 * Handlers are mocked so the only real database writes are ledger rows: the RED
 * assertion is "the mutation handler ran twice", not a DB side-effect artifact
 * (e.g. a slug collision inside createEntry).
 */
import { afterEach, beforeEach, describe, expect, it, mock, vi } from 'bun:test'
import { eq } from 'drizzle-orm'
import { isUniqueConstraintViolation } from '@/webhooks/outbox.repository'
import { createDb, type Database } from '@/database/db'
import { processedCommands } from '@/database/schema'
import type { CommandContext } from '@/commands/engine'
import type { CommandEnvelope } from '@edgecms/schemas/commands'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'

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

const { executeCommand } = await import(`../../commands/engine?bypass=${Date.now()}`)
const { commandsRepository } = await import('../../commands/commands.repository')

const mockCreateEntry = handleCreateEntry as unknown as ReturnType<typeof vi.fn>

const TENANT = 'tenant-1'
const NOW = '2026-12-01T00:00:00.000Z'

let harness: RealD1Harness
let db: Database

function reserveParams(commandId: string, tenantScope: string | null) {
  return {
    db,
    commandId,
    envelope: {
      type: 'createEntry',
      payload: { collectionId: 'c1', data: { title: 'Race' } },
      actor: { userId: 'user-1', source: 'admin' },
      timestamp: NOW,
    } as CommandEnvelope,
    tenantScope,
    executedAt: NOW,
  }
}

async function ledgerRows(id: string) {
  return db.select().from(processedCommands).where(eq(processedCommands.id, id))
}

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  vi.restoreAllMocks()
  vi.spyOn(eventBus, 'emit').mockImplementation(async () => {})
})

afterEach(() => {
  harness?.close()
})

describe('reserveCommandSlot: reservation is an exclusive claim (real D1 PK)', () => {
  it('rejects a second reservation of a slot that already exists', async () => {
    await commandsRepository.reserveCommandSlot(reserveParams(`${TENANT}:idem_dup`, TENANT))

    // Pre-fix, the reservation path used ON CONFLICT DO UPDATE, so this resolved
    // and both writers believed they held the slot.
    const error = await commandsRepository
      .reserveCommandSlot(reserveParams(`${TENANT}:idem_dup`, TENANT))
      .then(() => null, (err: unknown) => err as Error)

    expect(error).toBeInstanceOf(Error)
    // Drizzle wraps driver failures: the top-level message is "Failed query: ..."
    // and the SQLite constraint text sits on the cause chain, which is why the
    // engine classifies with isUniqueConstraintViolation (walks causes) instead of
    // matching `error.message`.
    expect(isUniqueConstraintViolation(error!)).toBe(true)
    expect(String((error as unknown as { cause?: Error })?.cause?.message)).toMatch(
      /SQLITE_CONSTRAINT|UNIQUE constraint failed/i
    )

    const rows = await ledgerRows(`${TENANT}:idem_dup`)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.status).toBe('pending')
  })

  it('gives exactly one winner when two reservations race', async () => {
    const settled = await Promise.allSettled([
      commandsRepository.reserveCommandSlot(reserveParams(`${TENANT}:idem_race`, TENANT)),
      commandsRepository.reserveCommandSlot(reserveParams(`${TENANT}:idem_race`, TENANT)),
    ])

    const winners = settled.filter((s) => s.status === 'fulfilled')
    const losers = settled.filter((s) => s.status === 'rejected')
    expect(winners).toHaveLength(1)
    expect(losers).toHaveLength(1)
    expect(isUniqueConstraintViolation((losers[0] as PromiseRejectedResult).reason)).toBe(true)
    expect(await ledgerRows(`${TENANT}:idem_race`)).toHaveLength(1)
  })

  it('does not make two tenants sharing a key contend, but does exclude a repeat in one tenant', async () => {
    const a = `${TENANT}:idem_shared`
    const b = 'tenant-2:idem_shared'
    await expect(commandsRepository.reserveCommandSlot(reserveParams(a, TENANT))).resolves.toBeUndefined()
    await expect(commandsRepository.reserveCommandSlot(reserveParams(b, 'tenant-2'))).resolves.toBeUndefined()

    // Same tenant, same key -> conflict. The id carries the scope prefix, so the
    // PK arbitrates per tenant and never across tenants.
    const repeat = await commandsRepository
      .reserveCommandSlot(reserveParams(a, TENANT))
      .then(() => null, (err: unknown) => err as Error)
    expect(repeat).toBeInstanceOf(Error)
    expect(isUniqueConstraintViolation(repeat!)).toBe(true)
  })

  it('still finalizes a held reservation and keeps the first terminal outcome', async () => {
    await commandsRepository.reserveCommandSlot(reserveParams(`${TENANT}:idem_finalize`, TENANT))

    await commandsRepository.insertProcessedCommand({
      ...reserveParams(`${TENANT}:idem_finalize`, TENANT),
      status: 'success',
      result: { entryId: 'e-1', version: 2 },
    })
    // A replay whose reservation failed must not rewrite the recorded success.
    await commandsRepository.insertProcessedCommand({
      ...reserveParams(`${TENANT}:idem_finalize`, TENANT),
      status: 'failed',
      result: { error: { code: 'VERSION_CONFLICT' } },
    })

    const rows = await ledgerRows(`${TENANT}:idem_finalize`)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.status).toBe('success')
    expect(JSON.stringify(rows[0]?.result)).toContain('"version":2')
  })
})

describe('executeCommand idempotency under concurrency (real D1 ledger)', () => {
  let created = 0

  function ctx(): CommandContext {
    return {
      db,
      actor: { userId: 'user-1', source: 'admin' },
      actorRole: 'admin',
      tenantScope: TENANT,
      syncChannel: TENANT,
      waitUntil: (promise: Promise<unknown>) => {
        void promise.catch(() => undefined)
      },
    } as CommandContext
  }

  function envelope(overrides: Record<string, unknown> = {}): CommandEnvelope {
    return {
      type: 'createEntry',
      payload: { collectionId: 'c1', data: { title: 'Race' } },
      actor: { userId: 'user-1', source: 'admin' },
      timestamp: NOW,
      ...overrides,
    } as CommandEnvelope
  }

  beforeEach(() => {
    created = 0
    // mock.module installs a fresh vi.fn() per module, so restoreAllMocks does not
    // reset it; without this the call counts accumulate across tests.
    mockCreateEntry.mockClear()
    mockCreateEntry.mockImplementation(async () => ({
      success: true,
      data: { id: `entry-${++created}`, title: 'Race' },
      auditEntries: [],
    }))
  })

  it('runs the mutation handler exactly once for two concurrent identical commands', async () => {
    const [first, second] = await Promise.all([
      executeCommand(ctx(), envelope({ idempotencyKey: 'concurrent-key' })),
      executeCommand(ctx(), envelope({ idempotencyKey: 'concurrent-key' })),
    ])

    // Pre-fix RED: the reservation upsert never conflicted, both writers executed
    // and the ledger recorded one row for two created entries.
    expect(mockCreateEntry).toHaveBeenCalledTimes(1)

    const createdIds = new Set([first.data?.id, second.data?.id].filter(Boolean))
    expect(createdIds.size).toBe(1)
    expect([...createdIds][0]).toBe('entry-1')

    const refused = [first, second].filter((r) => r.error?.code === 'CONCURRENT_REQUEST')
    expect(refused.length).toBeLessThanOrEqual(1)
    expect([first, second].filter((r) => r.status === 'success')).toHaveLength(refused.length === 1 ? 1 : 2)

    const rows = await ledgerRows(`${TENANT}:idem_concurrent-key`)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.status).toBe('success')
  })

  it('runs the mutation handler exactly once for two concurrent identical transactions', async () => {
    const txEnvelope = () =>
      envelope({
        type: 'transaction',
        idempotencyKey: 'concurrent-tx',
        payload: {
          commands: [
            {
              type: 'createEntry',
              payload: { collectionId: 'c1', data: { title: 'Race' } },
              actor: { userId: 'user-1', source: 'admin' },
              timestamp: NOW,
            },
          ],
        },
      })

    const [first, second] = await Promise.all([
      executeCommand(ctx(), txEnvelope()),
      executeCommand(ctx(), txEnvelope()),
    ])

    expect(mockCreateEntry).toHaveBeenCalledTimes(1)
    expect(first.commandId).toBe(`${TENANT}:idem_concurrent-tx`)
    expect(second.commandId).toBe(`${TENANT}:idem_concurrent-tx`)
    expect(await ledgerRows(`${TENANT}:idem_concurrent-tx`)).toHaveLength(1)
  })

  it('still replays a stored outcome for a sequential retry without re-executing', async () => {
    const first = await executeCommand(ctx(), envelope({ idempotencyKey: 'replay-key' }))
    const second = await executeCommand(ctx(), envelope({ idempotencyKey: 'replay-key' }))

    expect(first.status).toBe('success')
    expect(second.status).toBe('success')
    expect(second.data).toEqual({ id: 'entry-1', title: 'Race' })
    expect(mockCreateEntry).toHaveBeenCalledTimes(1)
  })
})
