/**
 * ROUND 5 WAVE E / LANE e4 — a replayed /push must not double-apply, and the
 * push cap must not multiply with the transaction cap.
 *
 * Leg 1: the push body declared only type/payload/actor/timestamp/
 * optimisticVersion/dryRun/transactionId and the handler read no
 * `Idempotency-Key` header, so every envelope reached the engine keyless. The
 * engine's only dedup is `envelope.idempotencyKey || ctx.idempotencyKey`
 * (engine.ts:1002); with no key it mints a random commandId (engine.ts:1004)
 * and skips the reserve/guard block entirely. An offline client whose push
 * RESPONSE was lost therefore re-ran all 100 commands, and the duplicate
 * change_log rows fanned out to every other device's /pull.
 *
 * Leg 2: `type` was a bare t.String(), so `type: 'transaction'` was accepted and
 * dispatched to handleTransaction, whose own TRANSACTION_MAX_COMMANDS = 100
 * multiplied against the outer MAX_PUSH_COMMANDS = 100 — up to ~10,000
 * sequential mutations in one Worker invocation, which D1 cannot roll back when
 * the wall-clock aborts it mid-saga (engine.ts:181-183).
 *
 * Everything here runs on real SQLite (test-utils/real-d1) through the real
 * controller and the real engine: a mock chain cannot prove a dedup, only that
 * a mock was called. Row counts — not status codes — are the assertions.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'
import { createDb, type Database } from '@/database/db'
import { auditLog, changeLog, collections, entries, processedCommands, user } from '@/database/schema'
import { eventBus } from '@/webhooks/event-bus'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { logger } from '@/observability/logger'

const TENANT = 'tenant-e4'
const USER = 'user-e4'
const NOW = '2026-01-01T00:00:00.000Z'

const kvStub = {
  get: async () => null,
  put: async () => {},
  delete: async () => {},
  list: async () => ({ keys: [] }),
} as unknown as KVNamespace

let harness: RealD1Harness
let db: Database
const dbHolder = { db: null as Database | null }

vi.mock('cloudflare:workers', () => ({ env: {} }))
vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia().macro({
    auth: {
      derive() {
        return { user: { id: USER, role: 'admin', email: 'admin@e4.test' } }
      },
    },
  }),
}))
vi.mock('@/tenants/tenant-context', () => ({
  resolveRequestMembershipRole: async () => undefined,
  hasTenantContext: (ctx: Record<string, unknown> | null) => {
    if (!ctx || typeof ctx !== 'object') return false
    ctx.tenant = { tenant: { id: TENANT, slug: 'e4', name: 'E4', status: 'active' } }
    return true
  },
  getTenantContext: (ctx: { tenant: unknown }) => ctx.tenant,
  resolveTenantBindings: () => ({ db: dbHolder.db, kv: kvStub, r2: {} as R2Bucket }),
}))
vi.mock('@/sync/sync-events', () => ({
  subscribeSyncEvents: () => () => {},
  publishSyncEvent: () => {},
}))

const { syncController, MAX_PUSH_COMMANDS } = await import('../../sync/sync.controller')
const { IDEMPOTENCY_KEY_MAX_LENGTH } = await import('../../shared/utils/idempotency-key')

/** Pinned to the route constant so the cap cannot drift out of this test silently. */
const CAP = MAX_PUSH_COMMANDS

const app = new Elysia().use(syncController)

type PushResult = {
  index: number
  status: string
  replayed?: boolean
  data?: Record<string, unknown>
  error?: { code?: string; message?: string }
}
type PushBody = {
  success?: boolean
  data?: { results?: PushResult[] }
  error?: { code?: string; message?: string }
}

async function push(
  commands: unknown[],
  headers: Record<string, string> = {}
): Promise<{ status: number; body: PushBody; results: PushResult[] }> {
  const response = await app.handle(
    new Request('http://localhost/api/admin/sync/push', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ commands }),
    })
  )
  const body = (await response.json()) as PushBody
  return { status: response.status, body, results: body.data?.results ?? [] }
}

function createCommand(slug: string, title: string) {
  return {
    type: 'createEntry',
    payload: { collectionId: 'c1', slug, data: { title: { en: title } } },
    timestamp: NOW,
  }
}

async function countRows() {
  const [entryRows, ledgerRows, changeRows] = await Promise.all([
    db.select({ id: entries.id }).from(entries),
    db
      .select({ id: processedCommands.id, status: processedCommands.status })
      .from(processedCommands),
    db.select({ id: changeLog.id }).from(changeLog),
  ])
  return {
    entries: entryRows.length,
    ledger: Object.fromEntries(ledgerRows.map((row) => [row.id, row.status])),
    ledgerCount: ledgerRows.length,
    changeLog: changeRows.length,
  }
}

/** Keeps the replay strictly after the original execution in wall-clock terms. */
async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 5))
}

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  dbHolder.db = db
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
  await db.insert(entries).values({
    id: 'e1',
    collectionId: 'c1',
    slug: 'seeded',
    status: 'draft',
    data: { title: { en: 'Seeded' } },
    version: 1,
    createdAt: NOW,
    updatedAt: NOW,
    tenantId: TENANT,
  })
  // Root landing r5: `source: 'sync'` is now executor-RBAC-gated (it carries an
  // authenticated human's userId, not a machine identity), so the push caller
  // needs a persisted role the way every real device user does. Fixture only —
  // no assertion in this file was changed.
  await db.insert(user).values({
    id: USER,
    name: 'E4 Device User',
    email: 'e4-device@edgecms.test',
    role: 'owner',
    emailVerified: true,
    createdAt: new Date(NOW),
    updatedAt: new Date(NOW),
  })
  vi.spyOn(eventBus, 'emit').mockImplementation(async () => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  harness?.close()
  dbHolder.db = null
})

describe('POST /api/admin/sync/push replay safety (real D1)', () => {
  it('applies a keyed push once and replays it without writing a second row', async () => {
    const commands = [createCommand('post-a', 'Title A'), createCommand('post-b', 'Title B')]

    const first = await push(commands, { 'Idempotency-Key': 'batch-1' })
    expect(first.status).toBe(200)
    expect(first.results.map((r) => r.status)).toEqual(['success', 'success'])
    // Applied now, not replayed.
    expect(first.results.every((r) => r.replayed === undefined)).toBe(true)
    const afterFirst = await countRows()
    expect(afterFirst.entries).toBe(3)
    expect(afterFirst.ledgerCount).toBe(2)
    const firstIds = first.results.map((r) => r.data?.id)

    // The response was lost in transit and the client re-pushes the same body.
    await settle()
    const second = await push(commands, { 'Idempotency-Key': 'batch-1' })

    expect(second.status).toBe(200)
    expect(second.results.map((r) => r.status)).toEqual(['success', 'success'])
    expect(second.results.map((r) => r.replayed)).toEqual([true, true])
    // The cached outcome, not a second entry.
    expect(second.results.map((r) => r.data?.id)).toEqual(firstIds)

    const afterSecond = await countRows()
    expect(afterSecond.entries).toBe(3)
    expect(afterSecond.ledgerCount).toBe(2)
    // No duplicate fan-out for other devices' /pull.
    expect(afterSecond.changeLog).toBe(afterFirst.changeLog)
  })

  it('writes the same tenant-namespaced processed_commands row shape as POST /api/admin/commands', async () => {
    await push([createCommand('post-a', 'Title A'), createCommand('post-b', 'Title B')], {
      'Idempotency-Key': 'batch-7',
    })

    const rows = await db.select({ id: processedCommands.id }).from(processedCommands)
    expect(rows.map((row) => row.id).sort()).toEqual([
      `${TENANT}:idem_batch-7:0`,
      `${TENANT}:idem_batch-7:1`,
    ])
  })

  it('honours a per-command idempotencyKey in the body when no header is sent', async () => {
    const commands = [
      { ...createCommand('post-a', 'Title A'), idempotencyKey: 'device-1-cmd-1' },
      { ...createCommand('post-b', 'Title B'), idempotencyKey: 'device-1-cmd-2' },
    ]

    const first = await push(commands)
    expect(first.status).toBe(200)
    expect(first.results.map((r) => r.replayed)).toEqual([undefined, undefined])

    await settle()
    const second = await push(commands)
    expect(second.results.map((r) => r.replayed)).toEqual([true, true])

    const after = await countRows()
    expect(after.entries).toBe(3)
    expect(after.ledger).toEqual({
      [`${TENANT}:idem_device-1-cmd-1`]: 'success',
      [`${TENANT}:idem_device-1-cmd-2`]: 'success',
    })
  })

  it('leaves keyless clients exactly as they were: no error, and each push applies', async () => {
    const commands = [createCommand('post-a', 'Title A')]

    const first = await push(commands)
    const second = await push(commands)

    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect(second.results[0]?.status).toBe('success')
    // No key means no dedup contract was offered, so nothing may claim one.
    expect(first.results[0]?.replayed).toBeUndefined()
    expect(second.results[0]?.replayed).toBeUndefined()
    // Pre-existing behaviour preserved (both applied) — the fix is opt-in per client.
    const after = await countRows()
    expect(after.entries).toBe(3)
    // Keyless commands still get their random-uuid audit rows, never an
    // `idem_` slot: no dedup was promised, so none is silently switched on.
    expect(after.ledgerCount).toBe(2)
    expect(Object.keys(after.ledger).some((id) => id.includes('idem_'))).toBe(false)
  })

  it('marks a replayed failure as replayed instead of a fresh failure', async () => {
    const commands = [
      { type: 'updateEntry', payload: { entryId: 'missing-1', data: {} }, timestamp: NOW },
    ]

    const first = await push(commands, { 'Idempotency-Key': 'batch-fail' })
    expect(first.results[0]?.status).toBe('failed')
    expect(first.results[0]?.replayed).toBeUndefined()

    await settle()
    const second = await push(commands, { 'Idempotency-Key': 'batch-fail' })

    expect(second.results[0]?.status).toBe('failed')
    expect(second.results[0]?.replayed).toBe(true)
    expect(second.results[0]?.error?.code).toBe(first.results[0]?.error?.code)
  })
})

describe('POST /api/admin/sync/push cap composition (real D1)', () => {
  function transactionSubs(count: number) {
    return Array.from({ length: count }, (_, index) => ({
      type: 'updateEntry',
      payload: { entryId: 'e1', data: { title: { en: `sub-${index}` } } },
    }))
  }

  it('rejects 100 x transaction(100 subs) with one 400 and zero rows written', async () => {
    const commands = Array.from({ length: CAP }, () => ({
      type: 'transaction',
      payload: { commands: transactionSubs(CAP) },
      timestamp: NOW,
    }))

    const before = await countRows()
    const response = await push(commands, { 'Idempotency-Key': 'batch-tx' })
    const after = await countRows()

    expect(response.status).toBe(400)
    expect(response.body.success).toBe(false)
    expect(response.body.error?.code).toBe('VALIDATION_ERROR')
    // Nothing was reserved or executed: the whole batch is rejected up front,
    // so no sub-transaction may have written a mutation or an audit row.
    expect(after.entries).toBe(before.entries)
    expect(after.ledgerCount).toBe(0)
    expect(after.changeLog).toBe(before.changeLog)
  })

  it('rejects a mixed batch before the valid command in it executes', async () => {
    const before = await countRows()
    const response = await push([
      createCommand('post-a', 'Title A'),
      { type: 'transaction', payload: { commands: transactionSubs(1) }, timestamp: NOW },
    ])
    const after = await countRows()

    expect(response.status).toBe(400)
    expect(response.body.error?.code).toBe('VALIDATION_ERROR')
    // Names the offending command and the endpoint that does accept it.
    expect(response.body.error?.message).toContain('index 1')
    expect(response.body.error?.message).toContain('POST /api/admin/commands')
    expect(after.entries).toBe(before.entries)
    expect(after.ledgerCount).toBe(0)
  })

  it('still accepts a 100-command non-transaction batch and still caps the batch size', async () => {
    const commands = Array.from({ length: CAP }, (_, index) =>
      createCommand(`post-${index}`, `Title ${index}`)
    )
    const ok = await push(commands, { 'Idempotency-Key': 'batch-full' })
    expect(ok.status).toBe(200)
    expect(ok.results.filter((r) => r.status === 'success')).toHaveLength(CAP)

    const tooMany = await push([...commands, createCommand('post-overflow', 'Overflow')], {
      'Idempotency-Key': 'batch-overflow',
    })
    expect(tooMany.status).toBe(400)
    expect(tooMany.body.error?.code).toBe('VALIDATION_ERROR')
    expect(tooMany.body.error?.message).toContain('Too many commands')
  })
})

describe('POST /api/admin/sync/push idempotency-key length bound (real D1)', () => {
  // Root landing r5: the key is caller-controlled text that becomes part of a
  // `processed_commands` primary key, and no layer bounded it — the body field
  // had only `minLength`, and headers never reach a schema at all.
  it('refuses an over-long Idempotency-Key header before executing any command', async () => {
    const before = await countRows()
    const res = await push([createCommand('post-bound', 'Bound')], {
      'Idempotency-Key': 'x'.repeat(IDEMPOTENCY_KEY_MAX_LENGTH + 1),
    })
    expect(res.status).toBe(400)
    expect(res.body.error?.code).toBe('VALIDATION_ERROR')
    expect(res.body.error?.message).toContain('too long')
    const after = await countRows()
    // Refused, not silently executed keyless: no entry, no ledger row, no fan-out.
    expect(after.entries).toBe(before.entries)
    expect(after.ledgerCount).toBe(0)
    expect(after.changeLog).toBe(before.changeLog)
  })

  it('refuses an over-long per-command body idempotencyKey at the schema', async () => {
    const before = await countRows()
    const res = await push([
      { ...createCommand('post-body-bound', 'Body Bound'), idempotencyKey: 'y'.repeat(IDEMPOTENCY_KEY_MAX_LENGTH + 1) },
    ])
    expect(res.status).toBe(422)
    const after = await countRows()
    expect(after.entries).toBe(before.entries)
    expect(after.ledgerCount).toBe(0)
  })

  it('still dedups a push whose key sits exactly at the bound', async () => {
    const atCap = 'k'.repeat(IDEMPOTENCY_KEY_MAX_LENGTH)
    const first = await push([createCommand('post-cap', 'At Cap')], { 'Idempotency-Key': atCap })
    expect(first.status).toBe(200)
    expect(first.results.map((r) => r.status)).toEqual(['success'])
    await settle()
    const second = await push([createCommand('post-cap', 'At Cap')], { 'Idempotency-Key': atCap })
    expect(second.results.map((r) => r.replayed)).toEqual([true])
    const rows = await countRows()
    expect(rows.ledgerCount).toBe(1)
    expect(rows.entries).toBe(2)
    // The bound is what it protects: the stored id stays within the namespace
    // prefix + cap + the per-command index suffix.
    const idSuffixOverhead = ':idem_'.length + ':0'.length
    expect(Object.keys(rows.ledger).every((id) => id.length <= TENANT.length + idSuffixOverhead + IDEMPOTENCY_KEY_MAX_LENGTH)).toBe(true)
  })
})

describe('POST /api/admin/sync/push ledger finalization is batched (real D1)', () => {
  // Root landing r5: recordCommand built a bare INSERT for processed_commands,
  // but executeSingleCommand had already reserved that same id as 'pending'. So
  // the branch documented as "the atomic commit of processed_commands + audit +
  // webhook outbox" conflicted on EVERY keyed command, logged one warn per
  // command, and fell through to sequential inserts. These assertions pin the
  // batch path actually running.
  it('finalizes the pending reservation without a batch fallback, keeping audit atomicity', async () => {
    const warns: string[] = []
    const spy = vi.spyOn(logger, 'warn').mockImplementation((msg: string) => {
      warns.push(msg)
    })

    const res = await push([createCommand('post-atomic', 'Atomic')], {
      'Idempotency-Key': 'batch-atomic',
    })
    expect(res.status).toBe(200)
    expect(res.results.map((r) => r.status)).toEqual(['success'])
    spy.mockRestore()

    expect(warns).not.toContain('command_record_batch_fallback')
    // The reservation row became the terminal row: one row, 'success', with the
    // handler result written into it.
    const rows = await countRows()
    expect(rows.ledgerCount).toBe(1)
    expect(Object.values(rows.ledger)).toEqual(['success'])
    const audit = await db.select().from(auditLog)
    expect(audit.length).toBeGreaterThan(0)
    expect(audit.every((row) => row.commandId === `${TENANT}:idem_batch-atomic:0`)).toBe(true)
  })
})
