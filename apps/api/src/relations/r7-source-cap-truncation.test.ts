/**
 * ROUND 7 lane R7-A — the second silent-truncation channel: the SOURCE cap.
 *
 * `relations.repository.findBySourceEntries` does
 * `[...new Set(sourceEntryIds)].slice(0, 100)`. That is a ROW-SET bound, while the R6
 * budget counts STATEMENTS (`relations.resolver.ts:225`, `Math.min(distinct, 100)`), so a
 * level handed more than 100 sources spends only 100 statements and reports nothing: every
 * source past the cap gets ZERO relation reads and its relation fields keep the stored
 * ids — indistinguishable from "this entry has no relations".
 *
 * This lane makes that drop observable through the SAME `truncated` signal the statement
 * budget feeds (so the public response body flag and a warn/metric both fire), metered
 * under its own name so a statement-budget alert is not blamed for it.
 *
 * The doubles mirror the real repository arithmetic (one statement per capped source,
 * `ENTRY_BATCH_MAX_IDS` ids per `findByIds` chunk, `.limit(100)` relations per source), so
 * `statements` here is what D1 would see.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'
import { type EntryRow, entriesRepository, ENTRY_BATCH_MAX_IDS } from '@/entries/entries.repository'
import { type RelationRow, relationsRepository } from '@/relations/relations.repository'
import { logger } from '@/observability/logger'
import { getMetric, resetMetrics } from '@/observability/metrics'
import * as resolverModule from '@/relations/relations.resolver'

const { relationsResolver } = resolverModule

const TENANT = 't1'
/** Relations per source, matching the real `.limit(100)`. */
const FANOUT = 100
/** Sources read per level, matching the real `.slice(0, 100)`. */
const SOURCE_CAP = 100

function entryRow(id: string): EntryRow {
  return {
    id,
    tenantId: TENANT,
    collectionId: 'c1',
    slug: id,
    status: 'published',
    data: {},
    version: 1,
    publishAt: null,
    unpublishAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  } as unknown as EntryRow
}

function relationRow(sourceEntryId: string, targetEntryId: string): RelationRow {
  return {
    id: `${sourceEntryId}->${targetEntryId}`,
    sourceEntryId,
    targetEntryId,
    fieldName: 'related',
    relationType: 'one-to-many',
    sortOrder: 0,
    tenantId: TENANT,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  } as unknown as RelationRow
}

/** Every entry links FANOUT distinct targets under its own namespace. */
function targetsOf(id: string): string[] {
  return Array.from({ length: FANOUT }, (_, j) => `${id}-r${j}`)
}

type Counters = {
  statements: number
  rows: number
  /** Distinct sources asked about per relation call ... */
  requested: number[]
  /** ... and how many of them were actually read. */
  read: number[]
}

/**
 * Doubles reproducing the two repository-side caps. `sourceCap` is the cap under test:
 * the real repository uses 100; a larger value models "the cap is lifted", which is how the
 * row-ceiling case is isolated from the source-drop case.
 */
function installCappingDoubles(sourceCap: number): Counters {
  const counters: Counters = { statements: 0, rows: 0, requested: [], read: [] }

  vi.spyOn(relationsRepository, 'findBySourceEntries').mockImplementation(
    async (_db: Database, sourceEntryIds: string[]) => {
      const unique = [...new Set(sourceEntryIds)]
      const capped = unique.slice(0, sourceCap)
      counters.statements += capped.length
      counters.requested.push(unique.length)
      counters.read.push(capped.length)
      const out = capped.flatMap((id) => targetsOf(id).map((t) => relationRow(id, t)))
      counters.rows += out.length
      return out
    }
  )

  vi.spyOn(entriesRepository, 'findByIds').mockImplementation(
    async (_db: Database, ids: string[]) => {
      const unique = [...new Set(ids)]
      counters.statements += Math.ceil(unique.length / ENTRY_BATCH_MAX_IDS)
      counters.rows += unique.length
      return unique.map(entryRow)
    }
  )

  return counters
}

const originalWarn = logger.warn
let warnCalls: Array<{ message: string; context: Record<string, unknown> }> = []

beforeEach(() => {
  warnCalls = []
  resetMetrics()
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

function rootSource(): EntryRow[] {
  return [entryRow('root')]
}

describe('R7-A the repository source cap is a truncation channel, not an invisible one', () => {
  it('exports the cap from the repository so the resolver cannot drift from it', async () => {
    const repoModule = await import('@/relations/relations.repository')
    expect(
      (repoModule as unknown as { RELATION_SOURCE_MAX_IDS?: number }).RELATION_SOURCE_MAX_IDS
    ).toBe(SOURCE_CAP)
  })

  it('flags truncated when a level hands the repository more sources than it reads', async () => {
    // Statement ceiling deliberately generous AND the row ceiling disabled: only the
    // SOURCE cap can fire here, so `truncated` cannot be borrowed from another channel.
    const counters = installCappingDoubles(SOURCE_CAP)

    const result = await resolverModule.runWithPopulateBudget(
      1000,
      () =>
        relationsResolver.populateMany({} as Database, rootSource(), [], 1, 3, new Set(), TENANT),
      { maxRows: Number.MAX_SAFE_INTEGER }
    )

    console.log(
      `[r7-a2] dense depth=3 requests=${JSON.stringify(counters.requested)} ` +
        `reads=${JSON.stringify(counters.read)} statements=${counters.statements} ` +
        `rows=${counters.rows} used=${result.statementsUsed}/${result.maxStatements} ` +
        `truncated=${result.truncated} dropped=${result.sourcesDropped}`
    )
    // A level really was handed >100 sources and read only 100 of them: 9,900 sources
    // received ZERO relation reads.
    expect(Math.max(...counters.requested)).toBeGreaterThan(SOURCE_CAP)
    expect(Math.max(...counters.read)).toBe(SOURCE_CAP)
    // Statement exhaustion did NOT happen, so nothing else would have flagged this.
    expect(result.statementsUsed).toBeLessThan(result.maxStatements)
    expect(counters.statements).toBeLessThan(1000)
    // Today: false/undefined — the client gets confidently-wrong data with no signal.
    expect(result.truncated).toBe(true)
    expect(result.sourcesDropped).toBe(9900)
  })

  it('meters the source-cap drop separately from statement exhaustion', async () => {
    const counters = installCappingDoubles(SOURCE_CAP)

    const result = await resolverModule.runWithPopulateBudget(
      1000,
      () =>
        relationsResolver.populateMany({} as Database, rootSource(), [], 1, 3, new Set(), TENANT),
      { maxRows: Number.MAX_SAFE_INTEGER }
    )

    expect(result.truncated).toBe(true)
    expect(counters.statements).toBeLessThan(1000)
    const sourceCapWarn = warnCalls.find((c) => c.message === 'populate_source_cap_truncated')
    expect(sourceCapWarn).toBeDefined()
    expect(Number(sourceCapWarn?.context.dropped)).toBeGreaterThan(0)
    expect(sourceCapWarn?.context.maxSources).toBe(SOURCE_CAP)
    expect(getMetric('populate_source_cap_truncated_total')).toBeGreaterThan(0)
    // The statement-budget alert must not be blamed for a drop it did not cause.
    expect(warnCalls.some((c) => c.message === 'populate_statement_budget_exhausted')).toBe(false)
    expect(getMetric('populate_statement_budget_exhausted_total')).toBe(0)
  })

  it('does not flag a level whose source set fits the cap (no false positive)', async () => {
    const counters = installCappingDoubles(SOURCE_CAP)

    const result = await resolverModule.runWithPopulateBudget(1000, () =>
      relationsResolver.populateMany({} as Database, rootSource(), [], 1, 1, new Set(), TENANT)
    )

    console.log(`[r7-a2] depth=1 statements=${counters.statements} truncated=${result.truncated}`)
    expect(Math.max(...counters.requested)).toBeLessThanOrEqual(SOURCE_CAP)
    expect(result.truncated).toBe(false)
    expect(warnCalls.some((c) => c.message === 'populate_source_cap_truncated')).toBe(false)
    expect(getMetric('populate_source_cap_truncated_total')).toBe(0)
  })

  it('reports the drop through the same signal when the statement budget is huge', async () => {
    const counters = installCappingDoubles(SOURCE_CAP)
    const result = await resolverModule.runWithPopulateBudget(
      100000,
      () =>
        relationsResolver.populateMany({} as Database, rootSource(), [], 1, 4, new Set(), TENANT),
      { maxRows: Number.MAX_SAFE_INTEGER }
    )
    console.log(
      `[r7-a2] depth=4 statements=${counters.statements} rows=${counters.rows} ` +
        `used=${result.statementsUsed} levels=${counters.requested.length}`
    )
    expect(result.statementsUsed).toBeLessThan(result.maxStatements)
    expect(result.truncated).toBe(true)
    // Once a level is KNOWN incomplete the descent stops: multiplying further into a
    // payload that is already missing 9,900 sources only burns D1 reads. depth=4 asked
    // for, but the recursion halts after the level that dropped sources.
    expect(counters.requested.length).toBe(3)
  })
})

describe('R7-A rows, not just statements, get an explicit bound', () => {
  it('exports a row ceiling and truncates on it independently of statements', async () => {
    const ceiling = (resolverModule as unknown as { POPULATE_MAX_RELATION_ROWS?: number })
      .POPULATE_MAX_RELATION_ROWS
    expect(typeof ceiling).toBe('number')
    // Must sit ABOVE the measured legit worst cases (20,000 rows for a full 100-entry
    // depth-1 list page, 20,200 for a depth-3 entry) or it would truncate real payloads.
    expect(Number(ceiling)).toBeGreaterThanOrEqual(20200)
  })

  it('stops the descent and flags when only the row ceiling is breached', async () => {
    // Source cap lifted so no source is dropped, and the statement ceiling is far away:
    // only a row bound can stop this request.
    const counters = installCappingDoubles(1e6)
    const result = await resolverModule.runWithPopulateBudget(
      1e9,
      () =>
        relationsResolver.populateMany({} as Database, rootSource(), [], 1, 6, new Set(), TENANT),
      { maxRows: 500 }
    )

    console.log(
      `[r7-a2] row-ceiling run rows=${counters.rows} statements=${counters.statements} ` +
        `truncated=${result.truncated}`
    )
    expect(counters.rows).toBeGreaterThan(500)
    expect(result.truncated).toBe(true)
    expect(warnCalls.some((c) => c.message === 'populate_row_budget_exhausted')).toBe(true)
    expect(getMetric('populate_row_budget_exhausted_total')).toBeGreaterThan(0)
    // Statements never ran out, so this bound did the work.
    expect(result.statementsUsed).toBeLessThan(result.maxStatements)
  })

  it('leaves a payload inside the row ceiling unflagged', async () => {
    const counters = installCappingDoubles(SOURCE_CAP)
    const result = await resolverModule.runWithPopulateBudget(
      1e9,
      () =>
        relationsResolver.populateMany({} as Database, rootSource(), [], 1, 2, new Set(), TENANT),
      { maxRows: 1e6 }
    )
    console.log(`[r7-a2] depth=2 rows=${counters.rows} truncated=${result.truncated}`)
    expect(result.truncated).toBe(false)
    expect(warnCalls.some((c) => c.message === 'populate_row_budget_exhausted')).toBe(false)
  })
})
