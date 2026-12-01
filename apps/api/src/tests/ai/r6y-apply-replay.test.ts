/**
 * R6-Y — `POST /api/admin/ai-imports/suggestion-sets/:id/apply` must not be able to
 * put the same accepted suggestion on live content twice.
 *
 * What is actually broken (verified against `apps/api/src/ai/imports.service.ts` and
 * the real `apps/api/src/commands/engine.ts`, not asserted from the audit brief):
 *
 *  - The apply cursor (`commandResultJson`, re-read by `priorAppliedResults`) is
 *    written by ONE D1 statement AFTER the execution loop. Every mutation of the
 *    pass is already committed by the time that statement runs, so the cursor is
 *    durable only if the invocation survives long enough to issue it AND that write
 *    succeeds. Test A below reproduces the loss with the write failing, which is the
 *    same observable state as a wall-clock kill / isolate eviction mid-loop (that
 *    variant is not expressible from JS: `executeSingleCommand`'s own `catch (err)`
 *    converts a mid-loop D1 throw — e.g. workerd's "too many subrequests" — into a
 *    `failed` result, so the loop breaks and the cursor still lands. That refinement
 *    of the brief's mechanism is recorded in the lane report.)
 *  - The envelopes `buildCommandPayloads` produces carry no `idempotencyKey`, so
 *    `engine.ts:1203` mints `crypto.randomUUID()` command ids and the
 *    `processed_commands` ledger cannot recognise the replay. Lost cursor + fresh ids
 *    = the already-applied prefix runs a second time and the user gets duplicate
 *    entries for a normal "it errored, let me click Apply again".
 *
 * The fix under test: each applied command gets a server-derived key of
 * `ai-import:<suggestionSetId>:<suggestionId>` so the ledger's terminal `success`
 * row answers the replay with the cached outcome and the handler never re-runs.
 * Identity is per ROW, not per content (two accepted rows with identical values must
 * both create their entry) and not per position (indices shift when a row is rejected
 * between passes, which would silently skip a never-applied row).
 *
 * Harness: real SQLite via `createRealD1`, real `executeCommand`, real handlers, real
 * `processed_commands` ledger. The D1 handle is wrapped in a counting (and, for test A,
 * failing) proxy so the assertions are on rows the platform would have written, never
 * on mock call counts.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { eq, like } from 'drizzle-orm'
import { createDb, type Database } from '@/database/db'
import {
  aiImportBatches,
  aiSuggestionSets,
  aiSuggestions,
  collections,
  entries,
  processedCommands,
  user,
} from '@/database/schema'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import type { CommandEnvelope } from '@edgecms/schemas/commands'
import { IDEMPOTENCY_KEY_MAX_LENGTH } from '@/shared/utils/idempotency-key'

const TENANT = 'r6y-tenant'
const BATCH = 'r6y-batch-1'
const SET = 'r6y-set-1'
const USER = 'r6y-user-1'
const COL = 'r6y-col-1'
const NOW = '2026-01-01T00:00:00.000Z'
const stamp = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString()

const { aiImportService, MAX_APPLIED_SUGGESTIONS } = await import(
  `../../ai/imports.service?lane=r6y&bypass=${Date.now()}`
)
const { aiImportsRepository } = await import(`../../ai/imports.repository?lane=r6y&bypass=${Date.now()}`)

type Counters = {
  d1Calls: number
  batchCalls: number
  batchStatements: number
  kvGet: number
  kvPut: number
  kvDelete: number
  kvList: number
}

const TERMINALS = new Set(['all', 'first', 'run', 'raw'])

/**
 * Wrap a D1Database so every statement is counted and (optionally) refused.
 * `refuse` sees the SQL text, so a caller can fail exactly one write.
 */
function instrumentD1(inner: D1Database, c: Counters, refuse?: (sql: string) => boolean): D1Database {
  const gate = (sql: string) => {
    c.d1Calls += 1
    if (process.env.R6Y_DEBUG) console.log('R6Y-SQL ' + sql.slice(0, 90))
    if (refuse?.(sql)) {
      throw new Error('r6y-simulated-d1-failure')
    }
  }
  const wrapStmt = (stmt: unknown, sql: string): unknown =>
    new Proxy(stmt as object, {
      get(target, prop, recv) {
        const fn = (target as Record<string, unknown>)[prop as string]
        if (prop === 'bind') {
          return (...args: unknown[]) => wrapStmt((fn as (...a: unknown[]) => unknown).apply(target, args), sql)
        }
        if (typeof prop === 'string' && TERMINALS.has(prop) && typeof fn === 'function') {
          return async (...args: unknown[]) => {
            gate(sql)
            return (fn as (...a: unknown[]) => unknown).apply(target, args)
          }
        }
        return Reflect.get(target, prop, recv)
      },
    })

  return new Proxy(inner, {
    get(target, prop, recv) {
      if (prop === 'prepare') {
        return (sql: string) => wrapStmt((target as unknown as { prepare: (s: string) => unknown }).prepare(sql), sql)
      }
      if (prop === 'batch') {
        return async (queries: unknown[]) => {
          c.batchCalls += 1
          c.batchStatements += Array.isArray(queries) ? queries.length : 0
          gate('batch')
          return (target as unknown as { batch: (q: unknown[]) => Promise<unknown> }).batch(queries)
        }
      }
      return Reflect.get(target, prop, recv)
    },
  }) as D1Database
}

/** In-memory KV with the shape the engine/receipt code uses, plus op counters. */
function makeKv(c: Counters): KVNamespace {
  const store = new Map<string, string>()
  return {
    async get(key: string) {
      c.kvGet += 1
      return store.get(String(key)) ?? null
    },
    async put(key: string, value: string) {
      c.kvPut += 1
      store.set(String(key), String(value))
    },
    async delete(key: string) {
      c.kvDelete += 1
      store.delete(String(key))
    },
    async list() {
      c.kvList += 1
      return { keys: [], list_complete: true, cacheStatus: null }
    },
  } as unknown as KVNamespace
}

function counters(): Counters {
  return { d1Calls: 0, batchCalls: 0, batchStatements: 0, kvGet: 0, kvPut: 0, kvDelete: 0, kvList: 0 }
}

function totals(c: Counters) {
  return {
    d1RoundTrips: c.d1Calls + c.batchCalls,
    d1Statements: c.d1Calls + c.batchStatements,
    kvOps: c.kvGet + c.kvPut + c.kvDelete + c.kvList,
    subrequests: c.d1Calls + c.batchCalls + c.kvGet + c.kvPut + c.kvDelete + c.kvList,
  }
}

let harness: RealD1Harness
let db: Database
let counted: Counters
let countedKv: KVNamespace

async function seedCollection(tenantId: string, id = COL) {
  await db.insert(collections).values({
    id,
    tenantId,
    name: 'Products',
    slug: `products-${id}`,
    fields: [{ name: 'title', type: 'text', required: false, localizable: false }],
    supportedLocales: ['en'],
    defaultLocale: 'en',
    createdAt: new Date(NOW),
    updatedAt: new Date(NOW),
  } as never)
}

async function seedSuggestion(input: {
  id: string
  title: string
  set?: string
  tenant?: string
  status?: 'accepted' | 'rejected' | 'pending'
  minute?: number
}) {
  await db.insert(aiSuggestions).values({
    id: input.id,
    suggestionSetId: input.set ?? SET,
    tenantId: input.tenant ?? TENANT,
    status: input.status ?? 'accepted',
    operation: 'create_entry',
    targetCollectionId: COL,
    targetCollectionSlug: `products-${COL}`,
    fieldPath: 'title',
    locale: 'en',
    sourceLocale: 'en',
    suggestedValueJson: { title: input.title },
    confidence: 90,
    citationsJson: [],
    createdAt: stamp(input.minute ?? 10),
    updatedAt: stamp(input.minute ?? 10),
  } as never)
}

async function seedBatchAndSet(input: { id?: string; batch?: string; tenant?: string } = {}) {
  const tenantId = input.tenant ?? TENANT
  await db.insert(aiImportBatches).values({
    id: input.batch ?? BATCH,
    tenantId,
    createdByUserId: USER,
    status: 'ready_for_review',
    intent: 'import product copy',
    targetCollectionSlug: `products-${COL}`,
    sourceCount: 1,
    createdAt: stamp(0),
    updatedAt: stamp(0),
  } as never)
  await db.insert(aiSuggestionSets).values({
    id: input.id ?? SET,
    batchId: input.batch ?? BATCH,
    tenantId,
    status: 'ready',
    model: 'deterministic-mvp',
    createdAt: stamp(0),
    updatedAt: stamp(0),
  } as never)
}

/** Live entries the apply pass created for the seeded collection. */
async function entryCount(collectionId = COL) {
  const rows = await db.select({ id: entries.id }).from(entries).where(eq(entries.collectionId, collectionId))
  return rows.length
}

async function entryTitles(collectionId = COL) {
  const rows = await db.select({ data: entries.data }).from(entries).where(eq(entries.collectionId, collectionId))
  return rows.map((row) => String((row.data as { title?: string })?.title ?? ''))
}

async function readSet(setId = SET, tenantId = TENANT) {
  return aiImportsRepository.findSuggestionSet(db, setId, tenantId)
}

beforeEach(async () => {
  harness = await createRealD1()
  counted = counters()
  countedKv = makeKv(counters())
  db = createDb(instrumentD1(harness.db, counted))
  await db.insert(user).values({
    id: USER,
    email: 'r6y@example.com',
    name: 'R6Y',
    role: 'admin',
    emailVerified: true,
    createdAt: new Date(NOW),
    updatedAt: new Date(NOW),
  } as never)
  await seedCollection(TENANT)
})

afterEach(() => harness?.close())

describe('R6-Y apply replay must be durable, not cursor-only', () => {
  it('A: does not create a second entry when the post-loop cursor write is lost', async () => {
    await seedBatchAndSet()
    await seedSuggestion({ id: 'r6y-sug-0', title: 'Alpha', minute: 11 })
    await seedSuggestion({ id: 'r6y-sug-1', title: 'Beta', minute: 10 })

    const dry = await aiImportService.dryRunSuggestionSet(db, countedKv, SET, USER, TENANT)
    expect(dry.commands).toHaveLength(2)
    expect(await entryCount()).toBe(0)

    // Fail exactly the statement that stamps the set after the loop. The two
    // mutations are already committed to D1 when it runs, so this is the same
    // durable state a wall-clock kill leaves behind: live entries, stale cursor.
    const killer = instrumentD1(harness.db, counted, (sql) => /update\s+["`]ai_suggestion_sets["`]/i.test(sql))
    db = createDb(killer)
    let thrown: unknown
    try {
      await aiImportService.applySuggestionSet(db, countedKv, SET, dry.dryRunHash, USER, TENANT)
    } catch (err) {
      thrown = err
    }
    expect(String(thrown)).toMatch(/Failed query: update "ai_suggestion_sets"/)

    // Both commands landed, the cursor did not.
    expect(await entryCount()).toBe(2)
    const afterAbort = await readSet()
    expect(afterAbort?.status).not.toBe('applied')
    expect((afterAbort?.commandResultJson ?? []) as unknown[]).toHaveLength(0)

    // "It errored, let me click Apply again" — with a healthy DB this time.
    db = createDb(instrumentD1(harness.db, counted))
    const retry = await aiImportService.applySuggestionSet(db, countedKv, SET, dry.dryRunHash, USER, TENANT)

    expect(await entryCount()).toBe(2)
    expect(retry.status).toBe('applied')
    expect(
      (retry.commandResults as Array<{ status: string }>).filter((r) => r.status === 'success')
    ).toHaveLength(2)
  })

  it('A2: replays are absorbed even when the cursor is empty by construction', async () => {
    await seedBatchAndSet()
    await seedSuggestion({ id: 'r6y-sug-0', title: 'Alpha', minute: 11 })
    await seedSuggestion({ id: 'r6y-sug-1', title: 'Beta', minute: 10 })

    const dry = await aiImportService.dryRunSuggestionSet(db, countedKv, SET, USER, TENANT)
    const first = await aiImportService.applySuggestionSet(db, countedKv, SET, dry.dryRunHash, USER, TENANT)
    expect(first.status).toBe('applied')
    expect(await entryCount()).toBe(2)

    // Simulate whatever loses the cursor AND the applied stamp (crash between the
    // last mutation and the stamping write): the ledger must still be the guard.
    await db
      .update(aiSuggestionSets)
      .set({ status: 'ready', commandResultJson: null })
      .where(eq(aiSuggestionSets.id, SET))
    expect((await readSet())?.commandResultJson ?? null).toBeNull()

    const retry = await aiImportService.applySuggestionSet(db, countedKv, SET, dry.dryRunHash, USER, TENANT)
    expect(retry.status).toBe('applied')
    expect(await entryCount()).toBe(2)
  })

  it('E: hands the engine a keyless envelope during dry-run and a keyed one during apply', async () => {
    await seedBatchAndSet()
    await seedSuggestion({ id: 'r6y-sug-0', title: 'Alpha', minute: 10 })
    const dry = await aiImportService.dryRunSuggestionSet(db, countedKv, SET, USER, TENANT)
    // A dry-run that reserved the apply's ledger slot would make the real apply
    // return the cached `dry_run` outcome and stamp the set applied with nothing
    // executed, so the preview must never carry the key.
    expect(dry.commands.every((c: CommandEnvelope) => c.idempotencyKey === undefined)).toBe(true)

    const applied = await aiImportService.applySuggestionSet(db, countedKv, SET, dry.dryRunHash, USER, TENANT)
    if (process.env.R6Y_DEBUG) console.log('R6Y-RESULTS ' + JSON.stringify(applied.commandResults))
    expect(applied.status).toBe('applied')
    expect(await entryCount()).toBe(1)
  })

  it('D: a row that failed validation is re-attempted on retry, not wedged by the ledger', async () => {
    await seedBatchAndSet()
    await seedSuggestion({ id: 'r6y-sug-0', title: 'Alpha', minute: 11 })
    // Second row targets a collection that does not exist -> handler failure.
    await db.insert(aiSuggestions).values({
      id: 'r6y-sug-1',
      suggestionSetId: SET,
      tenantId: TENANT,
      status: 'accepted',
      operation: 'create_entry',
      targetCollectionId: 'r6y-missing-collection',
      targetCollectionSlug: 'products',
      fieldPath: 'title',
      locale: 'en',
      sourceLocale: 'en',
      suggestedValueJson: { title: 'Broken' },
      confidence: 90,
      citationsJson: [],
      createdAt: stamp(10),
      updatedAt: stamp(10),
    } as never)

    const dry = await aiImportService.dryRunSuggestionSet(db, countedKv, SET, USER, TENANT)
    const partial = await aiImportService.applySuggestionSet(db, countedKv, SET, dry.dryRunHash, USER, TENANT)
    expect(partial.status).toBe('partial_failure')
    expect(await entryCount()).toBe(1)

    // Fix the row, re-preview, retry. Without an escape hatch for rows whose slot
    // is terminal-`failed`, this second apply answers the stored failure forever.
    await aiImportsRepository.updateSuggestion(db, 'r6y-sug-1', TENANT, {
      status: 'accepted',
      editedValueJson: { title: 'Fixed' },
    })
    await db
      .update(aiSuggestions)
      .set({ targetCollectionId: COL, targetCollectionSlug: `products-${COL}` })
      .where(eq(aiSuggestions.id, 'r6y-sug-1'))
    const redry = await aiImportService.dryRunSuggestionSet(db, countedKv, SET, USER, TENANT)
    const retry = await aiImportService.applySuggestionSet(db, countedKv, SET, redry.dryRunHash, USER, TENANT)

    expect(retry.status).toBe('applied')
    expect(await entryCount()).toBe(2)
  })
})

describe('R6-Y key identity: per row, never per content', () => {
  it('B: two canonically identical accepted rows both create their entry (invariant before and after)', async () => {
    await seedBatchAndSet()
    await seedSuggestion({ id: 'r6y-sug-0', title: 'Same title', minute: 11 })
    await seedSuggestion({ id: 'r6y-sug-1', title: 'Same title', minute: 10 })

    const dry = await aiImportService.dryRunSuggestionSet(db, countedKv, SET, USER, TENANT)
    const applied = await aiImportService.applySuggestionSet(db, countedKv, SET, dry.dryRunHash, USER, TENANT)

    expect(applied.status).toBe('applied')
    expect(await entryCount()).toBe(2)
  })

  it('C: the same accepted content in a different set still applies (invariant before and after)', async () => {
    await seedBatchAndSet()
    await seedSuggestion({ id: 'r6y-sug-0', title: 'Shared title', minute: 10 })
    const dryA = await aiImportService.dryRunSuggestionSet(db, countedKv, SET, USER, TENANT)
    const appliedA = await aiImportService.applySuggestionSet(db, countedKv, SET, dryA.dryRunHash, USER, TENANT)
    expect(appliedA.status).toBe('applied')

    await seedBatchAndSet({ id: 'r6y-set-2', batch: 'r6y-batch-2' })
    await seedSuggestion({ id: 'r6y-sug-9', title: 'Shared title', set: 'r6y-set-2', minute: 10 })
    const dryB = await aiImportService.dryRunSuggestionSet(db, countedKv, 'r6y-set-2', USER, TENANT)
    const appliedB = await aiImportService.applySuggestionSet(
      db,
      countedKv,
      'r6y-set-2',
      dryB.dryRunHash,
      USER,
      TENANT
    )

    expect(appliedB.status).toBe('applied')
    expect(await entryCount()).toBe(2)
  })

  it('a middle row rejected after an aborted pass still applies, and the prefix never replays', async () => {
    await seedBatchAndSet()
    await seedSuggestion({ id: 'r6y-sug-0', title: 'Alpha', minute: 13 })
    await seedSuggestion({ id: 'r6y-sug-1', title: 'Beta', minute: 12 })
    await seedSuggestion({ id: 'r6y-sug-2', title: 'Gamma', minute: 11 })
    await seedSuggestion({ id: 'r6y-sug-3', title: 'Delta', minute: 10 })

    const dry = await aiImportService.dryRunSuggestionSet(db, countedKv, SET, USER, TENANT)
    expect(dry.commands).toHaveLength(4)

    // Pass 1 dies inside command 3: Alpha + Beta are committed, Gamma holds a `pending`
    // reservation it never terminalized, Delta never started, and the post-loop cursor
    // stamp is refused too — the exact durable state a wall-clock kill leaves behind.
    const kill = { entryInserts: 0, dead: false }
    const killer = instrumentD1(harness.db, counted, (sql) => {
      if (kill.dead) return true
      if (/insert into "entries"/i.test(sql)) {
        kill.entryInserts += 1
        if (kill.entryInserts >= 3) {
          kill.dead = true
          return true
        }
      }
      return false
    })
    db = createDb(killer)
    await expect(
      aiImportService.applySuggestionSet(db, countedKv, SET, dry.dryRunHash, USER, TENANT)
    ).rejects.toThrow(/r6y-simulated-d1-failure|Failed query/)
    db = createDb(instrumentD1(harness.db, counted))

    expect(await entryCount()).toBe(2)
    expect((await readSet())?.commandResultJson ?? null).toBeNull()

    // The reviewer drops Beta (a MIDDLE row) and re-previews: Gamma and Delta each move
    // up one plan index. A position-derived replay key would re-serve Beta's terminal
    // success for Gamma and silently skip a command that never ran.
    await aiImportsRepository.updateSuggestion(db, 'r6y-sug-1', TENANT, { status: 'rejected' })
    const redry = await aiImportService.dryRunSuggestionSet(db, countedKv, SET, USER, TENANT)
    expect(redry.commands).toHaveLength(3)
    expect(await entryCount()).toBe(2) // dry-run mutates nothing

    const retry = await aiImportService.applySuggestionSet(db, countedKv, SET, redry.dryRunHash, USER, TENANT)

    // Alpha replays from the ledger (no second entry). Gamma is the orphan-pending row:
    // the engine answers CONCURRENT_REQUEST while its holder could still be live, and
    // the pass SKIPS it instead of stranding Delta behind it.
    expect(retry.status).toBe('partial_failure')
    expect(
      (retry.commandResults as Array<{ error?: { code?: string } }>).find((r) => r.error?.code === 'CONCURRENT_REQUEST')
    ).toBeDefined()
    const afterRetry = await entryTitles()
    expect(afterRetry.filter((t) => t === 'Alpha')).toHaveLength(1)
    expect(afterRetry.filter((t) => t === 'Beta')).toHaveLength(1)
    expect(afterRetry.filter((t) => t === 'Delta')).toHaveLength(1)
    expect(afterRetry.filter((t) => t === 'Gamma')).toHaveLength(0)

    // Once the abandoned reservation ages past the takeover lease the same click lands
    // Gamma — and still nothing twice.
    await db
      .update(processedCommands)
      .set({ executedAt: new Date(Date.now() - 6 * 60_000).toISOString() })
      .where(like(processedCommands.id, `%r6y-sug-2`))
    const finalPass = await aiImportService.applySuggestionSet(db, countedKv, SET, redry.dryRunHash, USER, TENANT)
    expect(finalPass.status).toBe('applied')

    const titles = await entryTitles()
    expect(titles.filter((t) => t === 'Alpha')).toHaveLength(1)
    expect(titles.filter((t) => t === 'Beta')).toHaveLength(1)
    expect(titles.filter((t) => t === 'Gamma')).toHaveLength(1)
    expect(titles.filter((t) => t === 'Delta')).toHaveLength(1)
    expect(titles).toHaveLength(4)
  })
})

describe('R6-Y key budget and cap', () => {
  it('ledger ids for applied commands are derived, tenant-safe and within the key limit', async () => {
    await seedBatchAndSet()
    await seedSuggestion({ id: 'r6y-sug-0', title: 'Alpha', minute: 10 })
    const dry = await aiImportService.dryRunSuggestionSet(db, countedKv, SET, USER, TENANT)
    const applied = await aiImportService.applySuggestionSet(db, countedKv, SET, dry.dryRunHash, USER, TENANT)
    expect(applied.status).toBe('applied')

    const ledger = await db.select({ id: processedCommands.id }).from(processedCommands)
    const keyed = ledger.filter((row) => String(row.id).includes('idem_ai-import:'))
    expect(keyed.length).toBeGreaterThanOrEqual(1)
    for (const row of keyed) {
      const key = String(row.id).replace(/^.*idem_/, '')
      expect(key.startsWith(`ai-import:${SET}:r6y-sug-0`)).toBe(true)
      expect(key.length).toBeLessThanOrEqual(IDEMPOTENCY_KEY_MAX_LENGTH)
    }
  })

  it('MEASURE: prints the real per-command round trips of one apply pass', async () => {
    await seedBatchAndSet()
    await seedSuggestion({ id: 'r6y-sug-0', title: 'Alpha', minute: 10 })

    const one = counters()
    const db1 = createDb(instrumentD1(harness.db, one))
    const kv1 = makeKv(one)
    const dry1 = await aiImportService.dryRunSuggestionSet(db1, kv1, SET, USER, TENANT)
    const dryTotals = totals(one)
    const applyStart = { ...one }
    await aiImportService.applySuggestionSet(db1, kv1, SET, dry1.dryRunHash, USER, TENANT)
    const applyTotals = totals({
      d1Calls: one.d1Calls - applyStart.d1Calls,
      batchCalls: one.batchCalls - applyStart.batchCalls,
      batchStatements: one.batchStatements - applyStart.batchStatements,
      kvGet: one.kvGet - applyStart.kvGet,
      kvPut: one.kvPut - applyStart.kvPut,
      kvDelete: one.kvDelete - applyStart.kvDelete,
      kvList: one.kvList - applyStart.kvList,
    })

    await seedBatchAndSet({ id: 'r6y-set-3', batch: 'r6y-batch-3' })
    for (let i = 0; i < 3; i += 1) {
      await seedSuggestion({ id: `r6y-s3-${i}`, title: `T${i}`, set: 'r6y-set-3', minute: 20 - i })
    }
    const three = counters()
    const db3 = createDb(instrumentD1(harness.db, three))
    const kv3 = makeKv(three)
    const dry3 = await aiImportService.dryRunSuggestionSet(db3, kv3, 'r6y-set-3', USER, TENANT)
    const dry3Totals = totals(three)
    const apply3Start = { ...three }
    await aiImportService.applySuggestionSet(db3, kv3, 'r6y-set-3', dry3.dryRunHash, USER, TENANT)
    const apply3Totals = totals({
      d1Calls: three.d1Calls - apply3Start.d1Calls,
      batchCalls: three.batchCalls - apply3Start.batchCalls,
      batchStatements: three.batchStatements - apply3Start.batchStatements,
      kvGet: three.kvGet - apply3Start.kvGet,
      kvPut: three.kvPut - apply3Start.kvPut,
      kvDelete: three.kvDelete - apply3Start.kvDelete,
      kvList: three.kvList - apply3Start.kvList,
    })

    console.log(
      'R6Y-BUDGET ' +
        JSON.stringify({
          dryRun: { one: dryTotals, three: dry3Totals },
          apply: { one: applyTotals, three: apply3Totals },
          marginalPerCommand: {
            dryRun: (dry3Totals.subrequests - dryTotals.subrequests) / 2,
            apply: (apply3Totals.subrequests - applyTotals.subrequests) / 2,
            applyStatements: (apply3Totals.d1Statements - applyTotals.d1Statements) / 2,
          },
        })
    )
    expect(applyTotals.d1RoundTrips).toBeGreaterThan(0)

    // The cap has to be deliverable: measured marginal cost x cap, plus the fixed
    // per-pass overhead, must stay inside the documented per-invocation ceiling.
    const marginalApplySubrequests = Math.ceil(
      (apply3Totals.subrequests - applyTotals.subrequests) / 2
    )
    const marginalApplyStatements = Math.ceil(
      (apply3Totals.d1Statements - applyTotals.d1Statements) / 2
    )
    const SUBREQUEST_CEILING = 1_000 // cache/cache-warming.ts:13, workers default
    const D1_STATEMENT_CEILING = 950 // Cloudflare per-invocation D1 statement cap
    console.log(
      'R6Y-CAP ' +
        JSON.stringify({
          cap: MAX_APPLIED_SUGGESTIONS,
          marginalApplySubrequests,
          marginalApplyStatements,
          subrequestsAtCap: applyTotals.subrequests + marginalApplySubrequests * (MAX_APPLIED_SUGGESTIONS - 1),
          statementsAtCap: applyTotals.d1Statements + marginalApplyStatements * (MAX_APPLIED_SUGGESTIONS - 1),
          deliverableBySubrequests:
            applyTotals.subrequests + marginalApplySubrequests * (MAX_APPLIED_SUGGESTIONS - 1) <=
            SUBREQUEST_CEILING,
          deliverableByStatements:
            applyTotals.d1Statements + marginalApplyStatements * (MAX_APPLIED_SUGGESTIONS - 1) <=
            D1_STATEMENT_CEILING,
        })
    )
    expect(applyTotals.subrequests + marginalApplySubrequests * (MAX_APPLIED_SUGGESTIONS - 1)).toBeLessThanOrEqual(
      SUBREQUEST_CEILING
    )
    expect(applyTotals.d1Statements + marginalApplyStatements * (MAX_APPLIED_SUGGESTIONS - 1)).toBeLessThanOrEqual(
      D1_STATEMENT_CEILING
    )
  })

  it('refuses a set one suggestion over the cap and executes nothing', async () => {
    await seedBatchAndSet()
    for (let i = 0; i < MAX_APPLIED_SUGGESTIONS + 1; i += 1) {
      await seedSuggestion({ id: `r6y-cap-${i}`, title: `Row ${i}`, minute: 60 - i })
    }

    await expect(
      aiImportService.dryRunSuggestionSet(db, countedKv, SET, USER, TENANT)
    ).rejects.toThrow(new RegExp(String(MAX_APPLIED_SUGGESTIONS)))
    // Fail-closed, not truncated: no digest is stored, so apply cannot proceed either.
    expect(await entryCount()).toBe(0)
    expect((await readSet())?.dryRunHash ?? null).toBeNull()

    await expect(
      aiImportService.applySuggestionSet(db, countedKv, SET, 'whatever', USER, TENANT)
    ).rejects.toThrow(/dry-run hash is required/i)
  })
})
