/**
 * D5: a `dryRun: true` transaction must be a preview, not a mutation.
 *
 * `dryRun` was honoured only inside `executeSingleCommand` (engine.ts:1107), but
 * `executeCommand` routes `type === 'transaction'` to `handleTransaction`
 * (engine.ts:1632), which never read the parent flag: sub-envelopes were built as
 * `{ ...candidate, actor: envelope.actor }` (:1475) and
 * `{ ...subEnvelope, transactionId, idempotencyKey, previewReceipt: undefined }`
 * (:1522) — neither spread carries `dryRun`. Every sub therefore took the normal
 * execution pathway, the saga recorded `status = 'success'` (:1542), and the
 * caller was told a preview succeeded. The reachable boundary is
 * `POST /api/commands` (commands.controller.ts:103 accepts 'transaction', :154
 * forwards `body.dryRun`), i.e. an operator pressing "preview" on a multi-step
 * change applied it for real.
 *
 * Real D1, real handlers: the assertions read rows, not mock call counts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { eq, sql } from 'drizzle-orm'
import { createDb, type Database } from '@/database/db'
import {
  auditLog,
  collections,
  entries,
  entryVersions,
  processedCommands,
} from '@/database/schema'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import type { CommandContext } from '@/commands/engine'
import { executeCommand } from '../../commands/engine'
import { eventBus } from '@/webhooks/event-bus'
import {
  __resetPreviewReceiptStoreForTests,
  createPreviewReceipt,
  getPreviewReceipt,
} from '@/ai/preview-receipt.service'
import type { CommandEnvelope } from '@edgecms/schemas/commands'

const TENANT = 't1'
const NOW = '2026-01-01T00:00:00.000Z'
const USER = 'user1'
const ORIGINAL = { title: { en: 'Original' } }

let harness: RealD1Harness
let db: Database
let ctx: CommandContext

function sub(
  overrides: Partial<CommandEnvelope> & { type: CommandEnvelope['type'] }
): CommandEnvelope {
  return {
    actor: { userId: USER, source: 'admin' },
    timestamp: NOW,
    ...overrides,
  } as CommandEnvelope
}

function transactionEnvelope(
  commands: CommandEnvelope[],
  overrides: Partial<CommandEnvelope> = {}
): CommandEnvelope {
  return {
    type: 'transaction',
    payload: { commands },
    actor: { userId: USER, source: 'admin' },
    timestamp: NOW,
    ...overrides,
  } as CommandEnvelope
}

async function readEntry(id: string) {
  const rows = await db.select().from(entries).where(eq(entries.id, id)).limit(1)
  return rows[0]
}

async function versionRowCount(entryId: string) {
  const rows = await db
    .select({ count: sql<number>`count(*)` })
    .from(entryVersions)
    .where(eq(entryVersions.entryId, entryId))
  return Number(rows[0]?.count ?? 0)
}

async function ledgerRows() {
  return db
    .select({
      id: processedCommands.id,
      type: processedCommands.commandType,
      status: processedCommands.status,
    })
    .from(processedCommands)
}

async function transactionLedgerRows() {
  return (await ledgerRows()).filter((row) => row.type === 'transaction')
}

async function auditRowCount() {
  const rows = await db.select({ count: sql<number>`count(*)` }).from(auditLog)
  return Number(rows[0]?.count ?? 0)
}

/** A two-step plan: edit e1 then publish e2. Both are real mutations. */
function mutationPlan() {
  return [
    sub({ type: 'updateEntry', payload: { entryId: 'e1', data: { title: { en: 'Rewritten' } } } }),
    sub({ type: 'publishNow', payload: { entryId: 'e2' } }),
  ]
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
  for (const [id, status] of [
    ['e1', 'draft'],
    ['e2', 'draft'],
  ] as const) {
    await db.insert(entries).values({
      id,
      collectionId: 'c1',
      slug: `post-${id}`,
      status,
      data: ORIGINAL,
      version: 1,
      createdAt: NOW,
      updatedAt: NOW,
      tenantId: TENANT,
    })
  }
  ctx = {
    db,
    actor: { userId: USER, source: 'admin' },
    actorRole: 'admin',
    tenantScope: TENANT,
    syncChannel: TENANT,
    executionCtx: { waitUntil: (promise: Promise<unknown>) => void promise.catch(() => undefined) },
  } as CommandContext
  __resetPreviewReceiptStoreForTests()
  vi.spyOn(eventBus, 'emit').mockImplementation(async () => {})
})

afterEach(() => {
  harness?.close()
})

describe('dryRun transaction preview must not mutate (real D1)', () => {
  it('leaves every row untouched and reports a non-mutating outcome', async () => {
    const beforeE1 = await readEntry('e1')
    const beforeE2 = await readEntry('e2')
    const versionsBefore = await versionRowCount('e1')
    const auditBefore = await auditRowCount()

    const result = await executeCommand(ctx, transactionEnvelope(mutationPlan(), { dryRun: true }))

    const afterE1 = await readEntry('e1')
    const afterE2 = await readEntry('e2')

    // The defect: e1 was rewritten and e2 published by a "preview".
    expect(afterE1?.data).toEqual(ORIGINAL)
    expect(afterE1?.version).toBe(beforeE1?.version)
    expect(afterE2?.status).toBe(beforeE2?.status)
    expect(await versionRowCount('e1')).toBe(versionsBefore)
    expect(await auditRowCount()).toBe(auditBefore)

    // Honest outcome: neither 'success' (nothing mutated) nor 'failed' (nothing went wrong).
    expect(result.status).toBe('dry_run')
    expect(result.error).toBeUndefined()
  })

  it('does not record the previewed transaction as a successful mutation', async () => {
    await executeCommand(ctx, transactionEnvelope(mutationPlan(), { dryRun: true }))

    const txRows = await transactionLedgerRows()
    expect(txRows).toHaveLength(1)
    expect(txRows[0]?.status).toBe('dry_run')
    expect((await ledgerRows()).filter((r) => r.status === 'success')).toHaveLength(0)
  })

  it('aggregates each sub diff so the operator sees what WOULD change', async () => {
    const result = await executeCommand(ctx, transactionEnvelope(mutationPlan(), { dryRun: true }))

    const fields = (result.diff ?? []).map((d) => String(d.field))
    expect(fields.some((f) => f.includes('title'))).toBe(true)
    expect(fields.some((f) => f.includes('status'))).toBe(true)

    const subs = (result.data as { subResults?: { status: string; diff?: unknown[] }[] }).subResults
    expect(subs?.map((s) => s.status)).toEqual(['dry_run', 'dry_run'])
  })

  it('a sub cannot opt out of the parent preview with its own dryRun:false', async () => {
    const before = await readEntry('e1')
    const result = await executeCommand(
      ctx,
      transactionEnvelope(
        [
          sub({
            type: 'updateEntry',
            payload: { entryId: 'e1', data: { title: { en: 'Rewritten' } } },
            dryRun: false,
          }),
        ],
        { dryRun: true }
      )
    )

    expect(result.status).toBe('dry_run')
    expect((await readEntry('e1'))?.data).toEqual(before?.data)
  })

  it('mints a preview receipt that still verifies on the later dryRun:false execution', async () => {
    const preview = await executeCommand(ctx, transactionEnvelope(mutationPlan(), { dryRun: true }))

    expect(typeof preview.previewReceipt).toBe('string')
    const receipt = await getPreviewReceipt(preview.previewReceipt!, undefined, TENANT)
    expect(receipt).not.toBeNull()
    // A preview must not burn the receipt it hands back for execution.
    expect(receipt?.consumedAt).toBeUndefined()
    expect((await readEntry('e1'))?.data).toEqual(ORIGINAL)

    const execute = await executeCommand(
      ctx,
      transactionEnvelope(mutationPlan(), {
        dryRun: false,
        previewReceipt: preview.previewReceipt,
      })
    )

    expect(execute.status).toBe('success')
    expect((await readEntry('e1'))?.data).toEqual({ title: { en: 'Rewritten' } })
    expect((await readEntry('e2'))?.status).toBe('published')
  })

  it('still executes and reports success when dryRun is absent', async () => {
    const result = await executeCommand(ctx, transactionEnvelope(mutationPlan()))

    expect(result.status).toBe('success')
    expect((await readEntry('e1'))?.data).toEqual({ title: { en: 'Rewritten' } })
    expect((await readEntry('e2'))?.status).toBe('published')
    expect((await transactionLedgerRows())[0]?.status).toBe('success')
  })

  it('keeps the D3 pin: an unrequested sub dryRun cannot make an executed transaction succeed', async () => {
    const result = await executeCommand(
      ctx,
      transactionEnvelope([
        sub({ type: 'updateEntry', payload: { entryId: 'e1', data: { title: { en: 'Rewritten' } } } }),
        sub({ type: 'publishNow', payload: { entryId: 'e2' }, dryRun: true }),
      ])
    )

    expect(result.status).toBe('failed')
    expect(result.error?.code).toBe('TRANSACTION_FAILED')
    expect((await readEntry('e2'))?.status).toBe('draft')
  })

  it('reports a previewed sub failure without claiming mutations were persisted', async () => {
    // 101 ids breaks the preview bound, so the saga stops on a 'failed' sub.
    const oversized = Array.from({ length: 101 }, (_, i) => `e${i}`)

    const result = await executeCommand(
      ctx,
      transactionEnvelope([sub({ type: 'bulkUpdate', payload: { entryIds: oversized, updates: { status: 'published' } } })], { dryRun: true })
    )

    const message = result.error?.message ?? ''
    expect(result.status).toBe('failed')
    expect(message).not.toContain('were persisted')
    expect((await readEntry('e1'))?.data).toEqual(ORIGINAL)
  })

  it('replays an idempotency-keyed preview from the ledger without re-running subs', async () => {
    const first = await executeCommand(
      ctx,
      transactionEnvelope(mutationPlan(), { dryRun: true, idempotencyKey: 'preview-1' })
    )
    expect(first.status).toBe('dry_run')

    const second = await executeCommand(
      ctx,
      transactionEnvelope(mutationPlan(), { dryRun: true, idempotencyKey: 'preview-1' })
    )

    // The slot must be terminal (never 'pending'/'CONCURRENT_REQUEST') and the
    // cached outcome must carry the same preview, not a claim of success.
    expect(second.status).toBe('dry_run')
    expect(second.diff).toEqual(first.diff)
    expect(second.previewReceipt).toBe(first.previewReceipt)
    expect((await readEntry('e1'))?.data).toEqual(ORIGINAL)
  })

  it('never spends a caller-supplied receipt on a preview', async () => {
    const staged = transactionEnvelope(mutationPlan())
    const receipt = await createPreviewReceipt({
      commands: [staged],
      userId: USER,
      tenantId: TENANT,
    })

    const preview = await executeCommand(
      ctx,
      transactionEnvelope(mutationPlan(), { dryRun: true, previewReceipt: receipt.receiptId })
    )

    expect(preview.status).toBe('dry_run')
    expect((await getPreviewReceipt(receipt.receiptId, undefined, TENANT))?.consumedAt).toBeUndefined()
    expect((await readEntry('e1'))?.data).toEqual(ORIGINAL)

    // The same receipt is still usable for the real execution afterwards.
    const execute = await executeCommand(
      ctx,
      transactionEnvelope(mutationPlan(), { dryRun: false, previewReceipt: receipt.receiptId })
    )
    expect(execute.status).toBe('success')
    expect((await readEntry('e1'))?.data).toEqual({ title: { en: 'Rewritten' } })
  })
})
