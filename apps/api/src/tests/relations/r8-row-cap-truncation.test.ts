/**
 * ROUND 8 lane λ2 — Defect 1 (High): the per-source relation ROW cap truncated silently.
 *
 * `relations.repository.findBySourceEntries` did
 * `.orderBy(relations.sortOrder).limit(RELATION_ROWS_MAX_PER_SOURCE)` per source and
 * flattened the results, so a source with 150 links returned exactly 100 rows and the
 * caller could not distinguish "has 100 relations" from "has 100,000". Round 7's asymmetry
 * fix covered only the SOURCE dimension (`reportDroppedSources` counts sources past
 * `RELATION_SOURCE_MAX_IDS`); nothing observed rows dropped WITHIN a source, so
 * `budget.truncated` stayed false and `public.service.ts:179` never saw a shortfall.
 *
 * The second half of the same defect: `sortOrder` defaults to 0 and had no tie-break, so
 * WHICH 100 of 150 equal-`sortOrder` rows survived was engine-dependent. This file inserts
 * targets in an order that disagrees with their id order, and asserts the surviving window is
 * the first 100 by `(sortOrder, id)` — a cap that is honest but non-deterministic still
 * corrupts pagination.
 *
 * Everything here runs against real SQL (`test-utils/real-d1` applies the actual migrations),
 * because ORDER BY / LIMIT semantics cannot be proven against a chainable promise mock.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/sqlite-proxy'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { createDb, type Database } from '@/database/db'
import { collections, entries, relations } from '@/database/schema'
import type { EntryRow } from '@/entries/entries.repository'
import {
  RELATION_ROWS_MAX_PER_SOURCE,
  relationsRepository,
} from '@/relations/relations.repository'
import * as resolverModule from '@/relations/relations.resolver'
import { logger } from '@/observability/logger'
import { getMetric, resetMetrics } from '@/observability/metrics'

const { relationsResolver, runWithPopulateBudget, getActivePopulateBudget } = resolverModule

const TENANT = 'global'
const COLLECTION_ID = 'c-tags'
const SOURCE_ID = 'entry-with-150'
const FIELD = 'tags'
const OVERFLOW_COUNT = 150
const now = '2026-07-01T00:00:00.000Z'

let harness: RealD1Harness
let db: Database

function tagId(i: number): string {
  return `tag-${String(i).padStart(3, '0')}`
}
function relationId(i: number): string {
  return `rel-${tagId(i)}`
}

/** Codepoint compare, matching SQLite's default BINARY TEXT collation. */
function byCodepoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function entryRow(id: string): EntryRow {
  return {
    id,
    tenantId: TENANT,
    collectionId: COLLECTION_ID,
    slug: id,
    status: 'published',
    data: { [FIELD]: [] },
    version: 1,
    publishAt: null,
    unpublishAt: null,
    createdAt: now,
    updatedAt: now,
  } as unknown as EntryRow
}

async function seedCollectionAndEntries() {
  await db.insert(collections).values({
    id: COLLECTION_ID,
    tenantId: TENANT,
    name: 'Tagged',
    slug: 'tagged',
    singleton: false,
    fields: [
      { name: 'title', type: 'text', required: false, localizable: false },
      { name: FIELD, type: 'relation', required: false, localizable: false },
    ],
    defaultLocale: 'en',
    supportedLocales: ['en'],
    createdAt: now,
    updatedAt: now,
  })

  const rows: Array<typeof entries.$inferInsert> = [
    {
      id: SOURCE_ID,
      collectionId: COLLECTION_ID,
      slug: SOURCE_ID,
      status: 'published',
      data: {},
      version: 1,
      tenantId: TENANT,
      createdAt: now,
      updatedAt: now,
    },
  ]
  // Insert order deliberately rotated by 60 so rowid order and id order DISAGREE: the first
  // 100 rows the engine would hand back without a tie-break are not the first 100 by id.
  const order = [...Array.from({ length: OVERFLOW_COUNT }, (_, i) => i).slice(60),
    ...Array.from({ length: 60 }, (_, i) => i)]
  for (const i of order) {
    rows.push({
      id: tagId(i),
      collectionId: COLLECTION_ID,
      slug: tagId(i),
      status: 'published',
      data: {},
      version: 1,
      tenantId: TENANT,
      createdAt: now,
      updatedAt: now,
    })
  }
  for (let i = 0; i < rows.length; i += 200) {
    await db.insert(entries).values(rows.slice(i, i + 200))
  }
}

async function seedRelations(count: number) {
  await db.insert(relations).values(
    Array.from({ length: count }, (_, i) => ({
      id: relationId(i),
      sourceEntryId: SOURCE_ID,
      targetEntryId: tagId(i),
      sourceCollectionId: COLLECTION_ID,
      targetCollectionId: COLLECTION_ID,
      relationType: 'many-to-many',
      fieldName: FIELD,
      // Schema default is 0 too: EVERY link ties, which is what makes the tie-break matter.
      sortOrder: 0,
      tenantId: TENANT,
      createdAt: now,
      updatedAt: now,
    }))
  )
}

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  resetMetrics()
  await seedCollectionAndEntries()
  await seedRelations(OVERFLOW_COUNT)
})

afterEach(() => harness?.close())

describe('R8-λ2 D1: the per-source relation row cap is a reported truncation channel', () => {
  it('reproduces the premise: 150 links really collapse to exactly the cap', async () => {
    const raw = await db
      .select({ id: relations.id })
      .from(relations)
      .where(eq(relations.sourceEntryId, SOURCE_ID))
    expect(raw).toHaveLength(OVERFLOW_COUNT)

    const capped = await relationsRepository.findBySourceEntries(
      db,
      [SOURCE_ID],
      [FIELD],
      TENANT
    )
    expect(capped).toHaveLength(RELATION_ROWS_MAX_PER_SOURCE)
  })

  it('tells the caller a source hit the cap, instead of returning 100 as if complete', async () => {
    const signals: Array<{ sourcesAtRowCap: number; maxRowsPerSource: number }> = []
    const rows = await relationsRepository.findBySourceEntries(
      db,
      [SOURCE_ID],
      [FIELD],
      TENANT,
      (signal) => signals.push(signal)
    )

    // The payload is STILL capped (this makes the bound visible, it does not lift it)...
    expect(rows).toHaveLength(RELATION_ROWS_MAX_PER_SOURCE)
    // ...but the shortfall is now observable at the seam that caused it.
    expect(signals).toHaveLength(1)
    expect(signals[0]?.sourcesAtRowCap).toBe(1)
    expect(signals[0]?.maxRowsPerSource).toBe(RELATION_ROWS_MAX_PER_SOURCE)
  })

  it('does NOT flag a source whose links fit the cap exactly (no false "I hit a cap")', async () => {
    for (const count of [RELATION_ROWS_MAX_PER_SOURCE - 1, RELATION_ROWS_MAX_PER_SOURCE]) {
      await db.delete(relations)
      await seedRelations(count)
      const signals: unknown[] = []
      const rows = await relationsRepository.findBySourceEntries(
        db,
        [SOURCE_ID],
        [FIELD],
        TENANT,
        (signal) => signals.push(signal)
      )
      expect(rows).toHaveLength(count)
      // Asymmetry cuts both ways: "there was nothing to drop" must not claim a cap either.
      expect(signals).toEqual([])
    }
  })

  it('keeps a deterministic window: the same 100 rows for equal sortOrder, by id', async () => {
    const first = await relationsRepository.findBySourceEntries(db, [SOURCE_ID], [FIELD], TENANT)
    const second = await relationsRepository.findBySourceEntries(db, [SOURCE_ID], [FIELD], TENANT)
    const third = await relationsRepository.findBySourceEntries(db, [SOURCE_ID], [FIELD], TENANT)

    const idsOf = (rows: Array<{ id: string }>) => rows.map((r) => r.id).sort(byCodepoint)
    expect(idsOf(second)).toEqual(idsOf(first))
    expect(idsOf(third)).toEqual(idsOf(first))

    // And the window is DEFINED, not incidental: `ORDER BY sortOrder, id` means the first
    // `RELATION_ROWS_MAX_PER_SOURCE` rows in that total order survive, whatever the rowids
    // happen to be (which is what the rotated insert order above breaks without a tie-break).
    const expected = Array.from({ length: OVERFLOW_COUNT }, (_, i) => relationId(i))
      .sort(byCodepoint)
      .slice(0, RELATION_ROWS_MAX_PER_SOURCE)
    expect(idsOf(first)).toEqual(expected)
  })

  it('detects the overflow by reading exactly cap+1 rows, not by an unbounded count', async () => {
    const captured: Array<{ sql: string; params: unknown[] }> = []
    const proxy = drizzle(async (sql, params) => {
      captured.push({ sql: String(sql), params: (params ?? []) as unknown[] })
      // Answer as the engine would for a LIMIT of N over 150 rows. Drizzle emits the limit
      // as the trailing bind parameter (verified against the real driver).
      const list = (params ?? []) as unknown[]
      const limit = Number(list[list.length - 1] ?? 0)
      const n = Number.isFinite(limit) && limit > 0 ? Math.min(limit, OVERFLOW_COUNT) : 0
      return {
        rows: Array.from({ length: n }, (_, i) => [
          relationId(i),
          SOURCE_ID,
          tagId(i),
          COLLECTION_ID,
          COLLECTION_ID,
          'many-to-many',
          FIELD,
          0,
          TENANT,
          now,
          now,
        ]),
      }
    })

    const rows = await relationsRepository.findBySourceEntries(
      proxy as unknown as Database,
      [SOURCE_ID],
      [FIELD],
      TENANT
    )

    expect(captured).toHaveLength(1)
    expect(captured[0]?.sql).toMatch(/limit\s+\?/i)
    // One extra row is the whole cost of turning a silent cap into a reported one.
    expect(captured[0]?.params).toContain(RELATION_ROWS_MAX_PER_SOURCE + 1)
    // And the caller still never sees more than the cap.
    expect(rows).toHaveLength(RELATION_ROWS_MAX_PER_SOURCE)
    // The ORDER BY is the deterministic window, asserted from the emitted SQL too.
    expect(captured[0]?.sql).toMatch(/order by\s+"relations"\."sortOrder",\s*"relations"\."id"/i)
  })
})

describe('R8-λ2 D1: the row cap reaches the populate budget, so the response can report it', () => {
  const originalWarn = logger.warn
  let warnCalls: Array<{ message: string; context: Record<string, unknown> }> = []

  beforeEach(() => {
    warnCalls = []
    vi.spyOn(logger, 'warn').mockImplementation(
      (message: string, context: Record<string, unknown> = {}) => {
        warnCalls.push({ message, context })
        originalWarn(message, context)
      }
    )
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('marks the budget truncated when ONLY the per-source row cap fired', async () => {
    // Statement and row ceilings both deliberately out of reach: only the row cap can fire.
    const outcome = await runWithPopulateBudget(
      1000,
      () =>
        relationsResolver.populateMany(
          db,
          [entryRow(SOURCE_ID)],
          [FIELD],
          1,
          1,
          new Set<string>(),
          TENANT
        ),
      { collectionSlug: 'tagged', locale: 'en', maxRows: 1_000_000 }
    )

    // 100 relation rows + their 100 resolved targets.
    expect(outcome.rowsUsed).toBe(2 * RELATION_ROWS_MAX_PER_SOURCE)
    expect(outcome.sourcesDropped).toBe(0)
    expect(outcome.rowsExhausted).toBe(false)
    expect(outcome.statementsExhausted).toBe(false)
    expect(outcome.statementsUsed).toBeLessThan(outcome.maxStatements)
    expect(outcome.rowsUsed).toBeLessThan(outcome.maxRows)
    // Before this lane: `truncated === false`, so the response carried nothing at all.
    expect(outcome.rowsTruncated).toBe(true)
    expect(outcome.sourcesAtRowCap).toBe(1)
    expect(outcome.truncated).toBe(true)
    // The field itself still looks complete: 100 resolved entries, no partials.
    const populated = outcome.entries[0]
    expect(populated).toBeDefined()
    expect((populated?.data[FIELD] as unknown[]) ?? []).toHaveLength(RELATION_ROWS_MAX_PER_SOURCE)
  })

  it('meters and logs the row cap under its own name, not the statement budget', async () => {
    const outcome = await runWithPopulateBudget(
      1000,
      () =>
        relationsResolver.populateMany(
          db,
          [entryRow(SOURCE_ID)],
          [FIELD],
          1,
          1,
          new Set<string>(),
          TENANT
        ),
      { collectionSlug: 'tagged', locale: 'en', maxRows: 1_000_000 }
    )
    expect(outcome.truncated).toBe(true)
    expect(getMetric('populate_row_cap_truncated_total')).toBeGreaterThan(0)

    const capWarn = warnCalls.find((c) => c.message === 'populate_row_cap_truncated')
    expect(capWarn).toBeDefined()
    expect(capWarn?.context).toMatchObject({
      sourcesAtRowCap: 1,
      maxRowsPerSource: RELATION_ROWS_MAX_PER_SOURCE,
      depth: 1,
      insideBudget: true,
    })
    // The statement-budget alert must not be blamed for a row cap it did not cause.
    expect(warnCalls.some((c) => c.message === 'populate_statement_budget_exhausted')).toBe(false)
    expect(getMetric('populate_statement_budget_exhausted_total')).toBe(0)
    expect(warnCalls.some((c) => c.message === 'populate_row_budget_exhausted')).toBe(false)
    expect(getMetric('populate_row_budget_exhausted_total')).toBe(0)
    // Established repo rule: attacker-controlled values reach the log as lengths only.
    const serialized = JSON.stringify(capWarn?.context ?? {})
    expect(serialized).not.toContain(`"${FIELD}"`)
    expect(serialized.length).toBeLessThan(1024)
  })

  it('leaves a payload that fits every cap completely unflagged', async () => {
    await db.delete(relations)
    await seedRelations(3)
    const outcome = await runWithPopulateBudget(
      1000,
      () =>
        relationsResolver.populateMany(
          db,
          [entryRow(SOURCE_ID)],
          [FIELD],
          1,
          1,
          new Set<string>(),
          TENANT
        ),
      { collectionSlug: 'tagged', locale: 'en' }
    )
    expect(outcome.truncated).toBe(false)
    expect(outcome.rowsTruncated).toBe(false)
    expect(outcome.sourcesAtRowCap).toBe(0)
    expect(getMetric('populate_row_cap_truncated_total')).toBe(0)
    expect((outcome.entries[0]?.data[FIELD] as unknown[]) ?? []).toHaveLength(3)
  })

  it('proves the signal is scoped to the budget on the frame, not a global flag', async () => {
    let observedMax: number | undefined
    let innerOutcome: { truncated: boolean; sourcesAtRowCap: number } | undefined
    await runWithPopulateBudget(4242, async () => {
      observedMax = getActivePopulateBudget()?.max
      innerOutcome = await runWithPopulateBudget(9997, () =>
        relationsResolver.populateMany(
          db,
          [entryRow(SOURCE_ID)],
          [FIELD],
          1,
          1,
          new Set<string>(),
          TENANT
        )
      )
      return null
    })
    expect(observedMax).toBe(4242)
    // The nested budget is the one that reports; the outer frame keeps its own counters.
    expect(innerOutcome?.truncated).toBe(true)
    expect(innerOutcome?.sourcesAtRowCap).toBe(1)
    expect(getActivePopulateBudget()).toBeUndefined()
  })
})
