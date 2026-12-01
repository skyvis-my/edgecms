/**
 * R6-E-W: stale-slot takeover for the command idempotency ledger.
 *
 * R6-D made `reserveCommandSlot` a plain INSERT so mutual exclusion is real.
 * The consequence: a `pending` row orphaned by a crashed invocation used to
 * wedge its idempotency key forever -- every retry answers CONCURRENT_REQUEST.
 * These tests pin the fix: a retry may take over a `pending` row older than
 * COMMAND_IDEMPOTENCY_STALE_LEASE_MS, and ONLY such a row, via a
 * single-statement CAS (UPDATE ... WHERE id AND status='pending' AND
 * executedAt=<fence token> AND executedAt<cutoff RETURNING id) so simultaneous
 * claimers of one stale slot yield exactly one winner.
 *
 * Like D's reservation file, everything runs against REAL SQLite through
 * `createRealD1` -> `createDb`: the properties under test are constraint and
 * atomic-UPDATE semantics a mock store cannot express. Handlers are mocked so
 * the only real writes are ledger rows and "the handler ran twice" is the RED
 * signal.
 */
import { afterEach, beforeEach, describe, expect, it, mock, vi } from 'bun:test'
import { eq } from 'drizzle-orm'
import { createDb, type Database } from '@/database/db'
import { processedCommands } from '@/database/schema'
import { logger } from '@/observability/logger'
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
const {
  commandsRepository,
  COMMAND_IDEMPOTENCY_STALE_LEASE_MS,
} = await import(`../../commands/commands.repository?bypass=${Date.now()}`)

const mockCreateEntry = handleCreateEntry as unknown as ReturnType<typeof vi.fn>

const TENANT = 'tenant-1'
const NOW = '2026-12-01T00:00:00.000Z'
const STALE_MS = COMMAND_IDEMPOTENCY_STALE_LEASE_MS + 60_000 // lease + margin
const staleStamp = () => new Date(Date.now() - STALE_MS).toISOString()
const freshStamp = () => new Date(Date.now() - 1_000).toISOString()

let harness: RealD1Harness
let db: Database
let warnSpy: ReturnType<typeof vi.spyOn>

function takeoverEvents(): Array<[string, Record<string, unknown> | undefined]> {
  const calls = warnSpy.mock.calls as Array<[string, Record<string, unknown> | undefined]>
  return calls.filter((call) => call[0] === 'command_stale_slot_taken_over')
}

function envelope(overrides: Record<string, unknown> = {}): CommandEnvelope {
  return {
    type: 'createEntry',
    payload: { collectionId: 'c1', data: { title: 'Stale' } },
    actor: { userId: 'user-1', source: 'admin' },
    timestamp: NOW,
    ...overrides,
  } as CommandEnvelope
}

function ctx(): CommandContext {
  return {
    db,
    actor: { userId: 'user-1', source: 'admin' },
    actorRole: 'admin',
    tenantScope: TENANT,
    syncChannel: TENANT,
  } as CommandContext
}

async function seedPending(commandId: string, executedAt: string, env: CommandEnvelope = envelope()) {
  await commandsRepository.reserveCommandSlot({
    db,
    commandId,
    envelope: env,
    tenantScope: TENANT,
    executedAt,
  })
}

async function seedTerminal(
  commandId: string,
  status: 'success' | 'failed' | 'dry_run',
  executedAt: string,
  result: Record<string, unknown> | null
) {
  await commandsRepository.insertProcessedCommand({
    db,
    commandId,
    envelope: envelope(),
    status,
    tenantScope: TENANT,
    result,
    executedAt,
  })
}

async function ledgerRow(commandId: string) {
  const rows = await db.select().from(processedCommands).where(eq(processedCommands.id, commandId))
  return rows[0] ?? null
}

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  vi.restoreAllMocks()
  vi.spyOn(eventBus, 'emit').mockImplementation(async () => {})
  warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
  mockCreateEntry.mockClear()
  mockCreateEntry.mockImplementation(async () => ({
    success: true,
    data: { id: 'entry-takeover', title: 'Stale' },
    auditEntries: [],
  }))
})

afterEach(() => {
  harness?.close()
})

describe('takeOverStaleCommandSlot: fenced CAS on real SQLite (repo level)', () => {
  const id = `${TENANT}:idem_repo_stale`

  it('takes over a pending row older than the lease and re-leases it (not resolves it)', async () => {
    await seedPending(id, staleStamp())
    const before = (await ledgerRow(id))!.executedAt

    const won = await commandsRepository.takeOverStaleCommandSlot({
      db,
      commandId: id,
      tenantScope: TENANT,
      staleExecutedAt: before,
    })
    expect(won).toBe(true)

    const after = await ledgerRow(id)
    expect(after).not.toBeNull()
    expect(after!.status).toBe('pending') // re-leased, NOT flipped terminal
    expect(Date.parse(after!.executedAt)).toBeGreaterThan(Date.parse(before))
    expect(commandsRepository.isCommandSlotStale(after!.executedAt)).toBe(false) // fresh to others
  })

  it('refuses a pending row still inside the lease', async () => {
    const stamp = freshStamp()
    await seedPending(id, stamp)

    const won = await commandsRepository.takeOverStaleCommandSlot({
      db,
      commandId: id,
      tenantScope: TENANT,
      staleExecutedAt: stamp,
    })
    expect(won).toBe(false)

    const after = await ledgerRow(id)
    expect(after!.executedAt).toBe(stamp) // untouched
  })

  it('never takes over terminal rows, however old', async () => {
    const cases: Array<['success' | 'failed' | 'dry_run', Record<string, unknown> | null]> = [
      ['success', { id: 'entry-x' }],
      ['failed', { error: { code: 'COMMAND_FAILED', message: 'boom' } }],
      ['dry_run', { diff: [] }],
    ]
    for (const [status, result] of cases) {
      const termId = `${TENANT}:idem_repo_${status}`
      const stamp = staleStamp()
      await seedTerminal(termId, status, stamp, result)
      const won = await commandsRepository.takeOverStaleCommandSlot({
        db,
        commandId: termId,
        tenantScope: TENANT,
        staleExecutedAt: stamp,
      })
      expect(won).toBe(false)
      const after = await ledgerRow(termId)
      expect(after!.status).toBe(status)
      expect(after!.executedAt).toBe(stamp)
    }
  })

  it('refuses a stale row when the fence token no longer matches (stale reader)', async () => {
    await seedPending(id, staleStamp())
    const original = (await ledgerRow(id))!.executedAt
    // Winner re-leases the row...
    await commandsRepository.takeOverStaleCommandSlot({
      db,
      commandId: id,
      tenantScope: TENANT,
      staleExecutedAt: original,
    })
    // ...then a claimer that read the row BEFORE the takeover tries its CAS
    // with the old token: zero rows match, it loses.
    const lost = await commandsRepository.takeOverStaleCommandSlot({
      db,
      commandId: id,
      tenantScope: TENANT,
      staleExecutedAt: original,
    })
    expect(lost).toBe(false)
  })

  it('gives exactly one winner when two claimers CAS the same stale row concurrently', async () => {
    // This is the proof the takeover is not a read-then-blind-write: a blind
    // UPDATE by id would let both callers return true.
    await seedPending(id, staleStamp())
    const token = (await ledgerRow(id))!.executedAt

    const results = await Promise.all([
      commandsRepository.takeOverStaleCommandSlot({
        db,
        commandId: id,
        tenantScope: TENANT,
        staleExecutedAt: token,
      }),
      commandsRepository.takeOverStaleCommandSlot({
        db,
        commandId: id,
        tenantScope: TENANT,
        staleExecutedAt: token,
      }),
    ])

    expect(results.filter((w) => w === true)).toHaveLength(1)
    expect(results.filter((w) => w === false)).toHaveLength(1)
    expect(await db.select().from(processedCommands).where(eq(processedCommands.id, id))).toHaveLength(1)
  })

  it('declines on a scope mismatch and on drivers without update/returning', async () => {
    await seedPending(id, staleStamp())
    const token = (await ledgerRow(id))!.executedAt
    const crossScope = await commandsRepository.takeOverStaleCommandSlot({
      db,
      commandId: id,
      tenantScope: 'tenant-2',
      staleExecutedAt: token,
    })
    expect(crossScope).toBe(false)

    // A driver double that exposes insert but not update must decline (no
    // blind fallback), keeping R6-D's CONCURRENT_REQUEST semantics.
    const insertOnlyDb = {
      insert: () => undefined,
      select: () => undefined,
    } as unknown as Database
    const declined = await commandsRepository.takeOverStaleCommandSlot({
      db: insertOnlyDb,
      commandId: id,
      tenantScope: TENANT,
      staleExecutedAt: token,
    })
    expect(declined).toBe(false)
  })
})

describe('isCommandSlotStale', () => {
  it('classifies age and never treats an unparseable stamp as stale', () => {
    expect(commandsRepository.isCommandSlotStale(staleStamp())).toBe(true)
    expect(commandsRepository.isCommandSlotStale(freshStamp())).toBe(false)
    expect(commandsRepository.isCommandSlotStale('not-a-date')).toBe(false)
    expect(commandsRepository.isCommandSlotStale(null)).toBe(false)
    expect(commandsRepository.isCommandSlotStale(undefined)).toBe(false)
  })
})

describe('executeCommand stale-slot recovery (real D1 ledger, engine level)', () => {
  it('takes over an expired pending row: handler runs exactly once and the takeover event fires', async () => {
    const commandId = `${TENANT}:idem_engine-stale`
    const stamp = staleStamp()
    await seedPending(commandId, stamp)

    const result = await executeCommand(ctx(), envelope({ idempotencyKey: 'engine-stale' }))

    // Pre-R6-E-W this returned CONCURRENT_REQUEST forever and never executed.
    expect(result.status).toBe('success')
    expect(mockCreateEntry).toHaveBeenCalledTimes(1)

    const events = takeoverEvents()
    expect(events).toHaveLength(1)
    const fields = events[0]?.[1]
    expect(fields?.commandId).toBe(commandId)
    expect(fields?.tenantScope).toBe(TENANT)
    expect(Number(fields?.staleAgeMs)).toBeGreaterThanOrEqual(COMMAND_IDEMPOTENCY_STALE_LEASE_MS)

    const after = await ledgerRow(commandId)
    expect(after!.status).toBe('success')
  })

  it('keeps CONCURRENT_REQUEST and zero handler calls for a pending row inside the lease', async () => {
    const commandId = `${TENANT}:idem_engine-fresh`
    const stamp = freshStamp()
    await seedPending(commandId, stamp)

    const result = await executeCommand(ctx(), envelope({ idempotencyKey: 'engine-fresh' }))

    expect(result.error?.code).toBe('CONCURRENT_REQUEST')
    expect(mockCreateEntry).not.toHaveBeenCalled()
    expect(takeoverEvents()).toHaveLength(0)
    const after = await ledgerRow(commandId)
    expect(after!.executedAt).toBe(stamp) // holder's row untouched
  })

  it('returns the stored outcome for an old terminal row and never takes it over', async () => {
    const commandId = `${TENANT}:idem_engine-success`
    const stamp = staleStamp()
    await seedTerminal(commandId, 'success', stamp, { id: 'entry-original', title: 'Stale' })

    const result = await executeCommand(ctx(), envelope({ idempotencyKey: 'engine-success' }))

    expect(result.status).toBe('success')
    expect(result.data).toEqual({ id: 'entry-original', title: 'Stale' })
    expect(result.executedAt).toBe(stamp) // the ORIGINAL stamp -> replayed, not re-run
    expect(mockCreateEntry).not.toHaveBeenCalled()
    expect(takeoverEvents()).toHaveLength(0)
    const after = await ledgerRow(commandId)
    expect(after!.executedAt).toBe(stamp)
  })

  it('two simultaneous retries of one stale row: exactly one winner executes', async () => {
    // Fence proof at the engine seam. With a read-then-blind-write both CAS
    // attempts would "succeed" and the handler would run twice.
    const commandId = `${TENANT}:idem_engine-double`
    await seedPending(commandId, staleStamp())

    const [first, second] = await Promise.all([
      executeCommand(ctx(), envelope({ idempotencyKey: 'engine-double' })),
      executeCommand(ctx(), envelope({ idempotencyKey: 'engine-double' })),
    ])

    expect(mockCreateEntry).toHaveBeenCalledTimes(1)
    const statuses = [first, second].map((r) => r.status).sort()
    const codes = [first, second]
      .map((r) => r.error?.code)
      .filter((c): c is string => typeof c === 'string')
    // Winner succeeded; loser never executed: it either saw the still-pending
    // fresh lease (CONCURRENT_REQUEST) or the winner's committed success.
    expect(codes.filter((c) => c === 'CONCURRENT_REQUEST').length).toBeLessThanOrEqual(1)
    expect(statuses).toContain('success')
    expect(takeoverEvents()).toHaveLength(1) // exactly one CAS won
    const rows = await db.select().from(processedCommands).where(eq(processedCommands.id, commandId))
    expect(rows).toHaveLength(1)
    expect(rows[0]!.status).toBe('success')
  })

  it('recovers a wedged transaction slot through the same takeover', async () => {
    const txEnvelope = envelope({
      type: 'transaction',
      idempotencyKey: 'engine-tx-stale',
      payload: {
        commands: [
          {
            type: 'createEntry',
            payload: { collectionId: 'c1', data: { title: 'Stale' } },
            actor: { userId: 'user-1', source: 'admin' },
            timestamp: NOW,
          },
        ],
      },
    })
    const commandId = `${TENANT}:idem_engine-tx-stale`
    await seedPending(commandId, staleStamp(), txEnvelope)

    const result = await executeCommand(ctx(), txEnvelope)

    expect(result.status).toBe('success')
    expect(mockCreateEntry).toHaveBeenCalledTimes(1)
    expect(takeoverEvents()).toHaveLength(1)
    expect((await ledgerRow(commandId))!.status).toBe('success')
  })
})
