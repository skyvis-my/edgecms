/**
 * ROUND 6 lane R6-U — the anonymous public entry read is architecturally uncached
 * and unbounded in D1 statements.
 *
 * `finalizeSnapshot` returns BEFORE any KV write whenever the payload resolved
 * relation targets or the collection declares relation fields
 * (`public.service.ts:142-155`), because related content can independently change
 * publication state in another collection. That rule is legitimate, so the ~400
 * statements this path issues are the STEADY STATE, not a cold miss. At
 * `PUBLIC_READ_POLICY` = 300 req/min/IP (`auth/rate-limit.middleware.ts:52`) that is
 * roughly 120k D1 reads per minute per IP with no ceiling anywhere in the populate
 * chain: `findBySourceEntries` issues one statement PER SOURCE
 * (`relations.repository.ts:111-133`, max 100 sources) and `populateMany` recurses per
 * depth level (`relations.resolver.ts:162`), so each level multiplies again.
 *
 * Fixture reproduces the prior audit's worst case exactly (verify it, do not trust it):
 *   L1 rels   : 100 sources -> 100 statements (one per source, repo caps at 100)
 *   L2 fetch  : 10,000 distinct target ids / 100 per batch = 100 statements
 *   L2 rels   : 100 of those targets re-fanned -> 100 statements
 *   L3 fetch  : 10,000 new ids / 100 = 100 statements
 *   L3 rels   : 100 statements
 *   L4 fetch  : 100 statements (depth guard stops recursion AFTER the fetch)
 *   = 600 relation/entry statements; the audit's ~402 figure assumed 100 L1 sources
 *     sharing one 100-id target pool. Either way the order of magnitude is ~400-600
 *     per request, which is what the budget has to bound. Both numbers are asserted
 *     below from an actual run rather than quoted.
 *
 * Statements are counted at the two repository seams where they are actually issued,
 * never estimated at the route.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'
import { type EntryRow, entriesRepository } from '@/entries/entries.repository'
import { type RelationRow, relationsRepository } from '@/relations/relations.repository'
import { logger } from '@/observability/logger'
import * as resolverModule from '@/relations/relations.resolver'

const { relationsResolver } = resolverModule

const TENANT = 't1'
/** Relations per source, matching the real `.limit(100)` in findBySourceEntries. */
const FANOUT = 100
/** Sources per populate level, matching the real `.slice(0, 100)` cap. */
const SOURCES = 100
/** Measured unbounded cost for this fixture (printed by the first test). */
const MEASURED_UNBOUNDED_STATEMENTS = 600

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

/** Wide fan-out: every entry links FANOUT distinct targets under its own namespace. */
function targetsOf(id: string): string[] {
  return Array.from({ length: FANOUT }, (_, j) => `${id}-r${j}`)
}

type Counters = {
  statements: number
  relationCalls: Array<{ ids: string[]; fieldNames?: string[]; tenantId?: string }>
  entryCalls: Array<{ ids: string[]; tenantId?: string }>
}

/**
 * Doubles for the two statement sites. `findBySourceEntries` mirrors the real
 * repository's per-source statement loop (one statement per capped source), which is
 * what makes the count explode; `findByIds` mirrors the chunked batch fetch (the real
 * repository throws above ENTRY_BATCH_MAX_IDS, so >100 ids means >1 statement).
 */
function installCountingDoubles(): Counters {
  const counters: Counters = { statements: 0, relationCalls: [], entryCalls: [] }

  vi.spyOn(relationsRepository, 'findBySourceEntries').mockImplementation(
    async (_db: Database, sourceEntryIds: string[], fieldNames?: string[], tenantId?: string) => {
      const capped = [...new Set(sourceEntryIds)].slice(0, SOURCES)
      counters.statements += capped.length
      counters.relationCalls.push({ ids: capped, fieldNames, tenantId })
      return capped.flatMap((id) => targetsOf(id).map((t) => relationRow(id, t)))
    }
  )

  vi.spyOn(entriesRepository, 'findByIds').mockImplementation(
    async (_db: Database, ids: string[], tenantId?: string) => {
      const unique = [...new Set(ids)]
      counters.statements += Math.ceil(unique.length / FANOUT)
      counters.entryCalls.push({ ids: unique, tenantId })
      // Return every requested target so the next level sees a full-width set.
      return unique.map(entryRow)
    }
  )

  return counters
}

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

function wideSources(): EntryRow[] {
  return Array.from({ length: SOURCES }, (_, i) => entryRow(`e${i}`))
}

describe('R6-U populate statement budget — measurement', () => {
  it('reproduces the audited unbounded worst case when no budget is active', async () => {
    const counters = installCountingDoubles()

    // No budget context on the async frame -> unlimited, i.e. today's behaviour.
    await relationsResolver.populateMany(
      {} as Database,
      wideSources(),
      ['*'],
      1,
      3,
      new Set<string>(),
      TENANT
    )

    console.log(`[r6-e-u] measured unbounded statements = ${counters.statements}`)
    // The audit's "~402 + ~4 setup ≈ 406" claim is confirmed to be the right ORDER
    // OF MAGNITUDE but understated for a fully dense graph: this fixture issues 600.
    expect(counters.statements).toBe(MEASURED_UNBOUNDED_STATEMENTS)
    expect(counters.statements).toBeGreaterThan(400)
  })
})

describe('R6-U populate statement budget — enforcement', () => {
  it('exports a named budget constant sized for real use', () => {
    expect(typeof resolverModule.POPULATE_MAX_RELATION_STATEMENTS).toBe('number')
    // Must comfortably exceed every shape the tests and docs depend on (see report:
    // deepest real usage is populate=<field>&depth<=3 over small fixtures), while
    // staying far below the measured unbounded worst case.
    expect(resolverModule.POPULATE_MAX_RELATION_STATEMENTS).toBeGreaterThanOrEqual(25)
    expect(resolverModule.POPULATE_MAX_RELATION_STATEMENTS).toBeLessThan(
      MEASURED_UNBOUNDED_STATEMENTS
    )
  })

  it('caps the same wide-fan-out request at the budget instead of 600', async () => {
    const counters = installCountingDoubles()

    const result = await resolverModule.runWithPopulateBudget(
      resolverModule.POPULATE_MAX_RELATION_STATEMENTS,
      () =>
        relationsResolver.populateMany(
          {} as Database,
          wideSources(),
          ['*'],
          1,
          3,
          new Set<string>(),
          TENANT
        )
    )

    console.log(`[r6-e-u] bounded statements = ${counters.statements}`)
    // A site may overshoot the ceiling by one statement only if it reserved before
    // checking; the budget must be a hard stop, so assert <= max exactly.
    expect(counters.statements).toBeLessThanOrEqual(
      resolverModule.POPULATE_MAX_RELATION_STATEMENTS
    )
    expect(counters.statements).toBeLessThan(MEASURED_UNBOUNDED_STATEMENTS)
    expect(result.entries).toHaveLength(SOURCES)
    expect(result.truncated).toBe(true)
  })

  it('never truncates a shallow (depth=1) request', async () => {
    const counters = installCountingDoubles()

    const result = await resolverModule.runWithPopulateBudget(
      resolverModule.POPULATE_MAX_RELATION_STATEMENTS,
      () =>
        relationsResolver.populateMany(
          {} as Database,
          wideSources(),
          ['related'],
          1,
          1,
          new Set<string>(),
          TENANT
        )
    )

    // 100 per-source relation statements + 100 batched target fetches = 200, well
    // inside the budget: a full page of list results at depth 1 is legitimate use.
    expect(counters.statements).toBe(200)
    expect(result.truncated).toBe(false)
    expect(warnCalls.filter((c) => c.message === 'populate_statement_budget_exhausted')).toHaveLength(0)
    for (const entry of result.entries) {
      expect(entry.data.related as EntryRow[]).toHaveLength(FANOUT)
    }
  })

  it('applies the tenant predicate on every query the budget lets through', async () => {
    const counters = installCountingDoubles()

    await resolverModule.runWithPopulateBudget(
      resolverModule.POPULATE_MAX_RELATION_STATEMENTS,
      () =>
        relationsResolver.populateMany(
          {} as Database,
          wideSources(),
          ['*'],
          1,
          3,
          new Set<string>(),
          TENANT
        )
    )

    expect(counters.relationCalls.length).toBeGreaterThan(0)
    expect(counters.entryCalls.length).toBeGreaterThan(0)
    for (const call of counters.relationCalls) {
      expect(call.tenantId).toBe(TENANT)
    }
    for (const call of counters.entryCalls) {
      expect(call.tenantId).toBe(TENANT)
    }
  })

  it('reports truncation observably instead of silently', async () => {
    const counters = installCountingDoubles()

    const outcome = await resolverModule.runWithPopulateBudget(
      resolverModule.POPULATE_MAX_RELATION_STATEMENTS,
      () =>
        relationsResolver.populateMany(
          {} as Database,
          wideSources(),
          ['*'],
          1,
          3,
          new Set<string>(),
          TENANT
        ),
      { collectionSlug: 'posts', locale: 'en' }
    )

    expect(outcome.truncated).toBe(true)
    // The budget is a hard stop: statements land on an exact site boundary, and a
    // level whose whole per-source reservation no longer fits is skipped atomically.
    expect(outcome.statementsUsed).toBeLessThan(resolverModule.POPULATE_MAX_RELATION_STATEMENTS)
    expect(outcome.maxStatements).toBe(resolverModule.POPULATE_MAX_RELATION_STATEMENTS)

    const warning = warnCalls.find((c) => c.message === 'populate_statement_budget_exhausted')
    expect(warning).toBeDefined()
    expect(warning?.context).toMatchObject({
      depthReached: expect.any(Number),
      statementsUsed: outcome.statementsUsed,
      maxStatements: resolverModule.POPULATE_MAX_RELATION_STATEMENTS,
      collectionSlug: 'posts',
      locale: 'en',
    })
    // Established repo rule: attacker-controlled input is logged as a length only.
    // The raw populate token ('*') must never reach the log fields.
    const serialized = JSON.stringify(warning?.context ?? {})
    expect(serialized).not.toContain('"*"')
    expect(serialized.length).toBeLessThan(1024)
    expect(counters.statements).toBeGreaterThan(0)
  })

  it('does not report truncation for a request that fits the budget', async () => {
    const counters = installCountingDoubles()

    const outcome = await resolverModule.runWithPopulateBudget(
      resolverModule.POPULATE_MAX_RELATION_STATEMENTS,
      () =>
        relationsResolver.populateMany(
          {} as Database,
          [entryRow('root')],
          ['related'],
          1,
          2,
          new Set<string>(),
          TENANT
        ),
      { collectionSlug: 'posts', locale: 'en' }
    )

    expect(outcome.truncated).toBe(false)
    expect(warnCalls.filter((c) => c.message === 'populate_statement_budget_exhausted')).toHaveLength(0)
    expect(counters.statements).toBeGreaterThan(0)
  })

  it('counts the single-entry populate() path too (it delegates to populateMany)', async () => {
    installCountingDoubles()

    const outcome = await resolverModule.runWithPopulateBudget(
      1,
      () =>
        relationsResolver.populate(
          {} as Database,
          entryRow('root'),
          [],
          1,
          3,
          new Set<string>(),
          TENANT
        )
    )

    expect(outcome.truncated).toBe(true)
    expect(outcome.statementsUsed).toBeLessThanOrEqual(2)
  })

  it('degrades by keeping the shallower payload shape, not by failing', async () => {
    installCountingDoubles()

    const result = await resolverModule.runWithPopulateBudget(
      // Enough for the L1 relation round (1) + L2 fetch (1), exhausted before the
      // L2 relation round would start.
      2,
      () =>
        relationsResolver.populateMany(
          {} as Database,
          [entryRow('root')],
          ['related'],
          1,
          3,
          new Set<string>(),
          TENANT
        )
    )

    expect(result.entries).toHaveLength(1)
    const root = result.entries[0]!
    // Documented contract shape preserved: the relation field resolves to an array of
    // target entries — the same representation the assembler already produces for a
    // many-relation whose targets were fetched — just without the deeper nesting.
    expect(Array.isArray(root.data.related)).toBe(true)
    expect((root.data.related as EntryRow[]).length).toBeGreaterThan(0)
    for (const target of root.data.related as EntryRow[]) {
      expect(target.id).toBeTruthy()
      // Stopped targets stay plain rows (no partial nested object invented).
      expect(target.data.related).toBeUndefined()
    }
    expect(result.truncated).toBe(true)
  })
})
