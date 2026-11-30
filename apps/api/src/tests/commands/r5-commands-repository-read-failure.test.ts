/**
 * Round-5 root landing Q4a: a failed ledger READ must not be treated as "no
 * existing row" by the ledger WRITE.
 *
 * `insertProcessedCommand` guards the invariant "keep the first terminal outcome"
 * by looking the row up first (commands.repository.ts:60) and skipping the update
 * when a terminal row with a different status already exists. That lookup is
 * `.catch(() => null)`, so a transient D1 read failure produces exactly the value
 * the guard interprets as "nothing to protect" -- and the ON CONFLICT DO UPDATE
 * then overwrites a recorded success with the retry's outcome.
 *
 * Why this matters on its own and not only together with engine.ts: the engine's
 * `checkIdempotency` swallows the same read failure and re-executes the command
 * (engine.ts:645-647), and the repository-level guard that is supposed to be the
 * backstop depends on the very read that failed. The duplicate side effects
 * (webhooks, change-log rows, cache invalidation) are therefore uncaught, and in
 * addition the ledger itself silently rewrites history.
 *
 * Real SQLite + real migrations: the ON CONFLICT behaviour being asserted cannot
 * be shown with a mock db.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { createDb, type Database } from '@/database/db'
import { commandsRepository } from '@/commands/commands.repository'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'

const EXECUTED_AT = '2026-11-30T00:00:00.000Z'

let harness: RealD1Harness
let db: Database

const envelope = {
  type: 'entry.update' as const,
  payload: { entryId: 'e-1' },
  actor: { userId: 'u-1', source: 'api' },
} as never

async function ledgerRow(): Promise<{ status: string; result: string | null } | undefined> {
  const out = await harness.execute(
    `SELECT status, result FROM processed_commands WHERE id = ?1`,
    ['cmd-ledger']
  )
  const row = out.rows[0]
  if (!row) return undefined
  return { status: row[0] as string, result: (row[1] as string | null) ?? null }
}

async function record(status: 'success' | 'failed', result: Record<string, unknown>) {
  await commandsRepository.insertProcessedCommand({
    db,
    commandId: 'cmd-ledger',
    envelope,
    status,
    tenantScope: 'tenant-1',
    result,
    executedAt: EXECUTED_AT,
  })
}

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
})

afterEach(() => {
  harness.close()
})

describe('processed_commands terminal-outcome guard under read failure', () => {
  it('control: with a working read, a retry cannot replace a recorded success', async () => {
    await record('success', { entryId: 'e-1', version: 2 })
    await record('failed', { code: 'VERSION_CONFLICT' })

    const row = await ledgerRow()
    expect(row?.status).toBe('success')
    expect(row?.result).toContain('"version":2')
  })

  it('control: a pending reservation is still replaceable by its terminal outcome', async () => {
    await commandsRepository.insertProcessedCommand({
      db,
      commandId: 'cmd-pending',
      envelope,
      status: 'pending',
      tenantScope: 'tenant-1',
      result: null,
      executedAt: EXECUTED_AT,
    })
    await commandsRepository.insertProcessedCommand({
      db,
      commandId: 'cmd-pending',
      envelope,
      status: 'success',
      tenantScope: 'tenant-1',
      result: { entryId: 'e-1' },
      executedAt: EXECUTED_AT,
    })

    const out = await harness.execute(`SELECT status FROM processed_commands WHERE id = ?1`, [
      'cmd-pending',
    ])
    expect(out.rows[0]?.[0]).toBe('success')
  })

  it('keeps the recorded success when the existence lookup itself fails', async () => {
    await record('success', { entryId: 'e-1', version: 2 })

    const original = commandsRepository.findById
    commandsRepository.findById = (async () => {
      throw new Error('simulated ledger read failure')
    }) as typeof original
    try {
      await record('failed', { code: 'VERSION_CONFLICT' })
    } finally {
      commandsRepository.findById = original
    }

    // Before the fix this is 'failed': the catch(() => null) made the guard read
    // the failed lookup as an absent row and let ON CONFLICT DO UPDATE win.
    const row = await ledgerRow()
    expect(row?.status).toBe('success')
    expect(row?.result).toContain('"version":2')
  })
})
