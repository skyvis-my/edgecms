/**
 * C2-CMD-CAPS defect 2: transaction fan-out must be bounded.
 *
 * handleTransaction (src/commands/engine.ts:1369-1441) validated every
 * sub-envelope's SHAPE (and denied nesting / unknown types / actor spoofing) but
 * never `commands.length`, then ran one full executeCommand-sized unit of work per
 * item in the saga loop (:1474-1505). `packages/schemas/src/commands.ts:174`
 * declared `commands: Type.Array(commandEnvelope)` with no maxItems and the HTTP
 * route types payload as a free-form record (commands.controller.ts:105), so a
 * single POST could ask for 1000 sequential D1 round-trips inside one Workers
 * request. A wall-clock/CPU abort mid-saga permanently commits a torn prefix —
 * the saga has no rollback (documented at engine.ts:1279-1286) and the tail never
 * gets an audit row.
 *
 * Real D1, real handlers: the RED assertion is structural (sub-commands actually
 * wrote rows), not a mock call count.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { eq } from 'drizzle-orm'
import { createDb, type Database } from '@/database/db'
import { collections, entries, processedCommands } from '@/database/schema'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import type { CommandContext } from '@/commands/engine'
import { TRANSACTION_MAX_COMMANDS, executeCommand } from '../../commands/engine'
import { eventBus } from '@/webhooks/event-bus'

const TENANT = 't1'
const run = executeCommand
const NOW = '2026-01-01T00:00:00.000Z'
const USER = 'user1'
/** Pinned to the engine constant so the cap cannot drift out of this test silently. */
const CAP = TRANSACTION_MAX_COMMANDS

let harness: RealD1Harness
let db: Database
let ctx: CommandContext

async function seedEntry(id: string) {
  await db.insert(entries).values({
    id,
    collectionId: 'c1',
    slug: `post-${id}`,
    status: 'draft',
    data: { title: { en: 'Original' } },
    version: 1,
    createdAt: NOW,
    updatedAt: NOW,
    tenantId: TENANT,
  })
}

async function readEntry(id: string) {
  const rows = await db.select().from(entries).where(eq(entries.id, id)).limit(1)
  return rows[0]
}

function subCommands(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    type: 'updateEntry' as const,
    payload: { entryId: 'e1', data: { title: { en: `tx-${index}` } } },
    actor: { userId: USER, source: 'admin' as const },
    timestamp: NOW,
  }))
}

async function subCommandAuditRows() {
  const rows = await db
    .select({ id: processedCommands.id, type: processedCommands.commandType })
    .from(processedCommands)
  return rows.filter((row) => row.type !== 'transaction').length
}

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  await db.insert(collections).values({
    id: 'c1',
    tenantId: TENANT,
    name: 'Posts',
    slug: 'posts',
    fields: [{ name: 'title', type: 'text', required: false, localizable: true }],
    supportedLocales: ['en'],
    createdAt: NOW,
    updatedAt: NOW,
  })
  await seedEntry('e1')
  ctx = {
    db,
    actor: { userId: USER, source: 'admin' },
    actorRole: 'admin',
    tenantScope: TENANT,
    syncChannel: TENANT,
    waitUntil: (promise: Promise<unknown>) => {
      void promise.catch(() => undefined)
    },
  } as CommandContext
  vi.spyOn(eventBus, 'emit').mockImplementation(async () => {})
})

afterEach(() => {
  harness?.close()
})

describe('transaction command cap (real D1)', () => {
  it('sets the cap at the batch convention (100 = MAX_PUSH_COMMANDS = ENTRY_BATCH_MAX_IDS)', () => {
    expect(TRANSACTION_MAX_COMMANDS).toBe(100)
  })

  it('rejects a 1000-command transaction with one VALIDATION_ERROR and writes no entry rows', async () => {
    const before = await readEntry('e1')

    const result = await run(ctx, {
      type: 'transaction',
      payload: { commands: subCommands(CAP * 10) },
      actor: { userId: USER, source: 'admin' },
      timestamp: NOW,
    })

    expect(result.status).toBe('failed')
    expect(result.error?.code).toBe('VALIDATION_ERROR')
    expect(result.error?.message).toContain(String(CAP))

    const after = await readEntry('e1')
    expect(after?.version).toBe(before?.version)
    expect(after?.data).toEqual({ title: { en: 'Original' } })
    // Nothing executed: not one sub-command reached the audit ledger.
    expect(await subCommandAuditRows()).toBe(0)
  })

  it('accepts a transaction of exactly the cap', async () => {
    const result = await run(ctx, {
      type: 'transaction',
      payload: { commands: subCommands(CAP) },
      actor: { userId: USER, source: 'admin' },
      timestamp: NOW,
    })

    expect(result.status).toBe('success')
    expect(await readEntry('e1')).toBeDefined()
  })

  it('reports the cap through the same error for a dry-run transaction', async () => {
    const result = await run(ctx, {
      type: 'transaction',
      payload: { commands: subCommands(CAP + 1) },
      actor: { userId: USER, source: 'admin' },
      timestamp: NOW,
      dryRun: true,
    })

    expect(result.status).toBe('failed')
    expect(result.error?.code).toBe('VALIDATION_ERROR')
    expect(await subCommandAuditRows()).toBe(0)
  })
})
