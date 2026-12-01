import { AsyncLocalStorage } from 'node:async_hooks'
import type { Database } from '@/database/db'
import { type EntryRow, entriesRepository, ENTRY_BATCH_MAX_IDS } from '@/entries/entries.repository'
import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'
import {
  type RelationRow,
  type RelationRowCapObserver,
  type RelationRowCapSignal,
  relationsRepository,
} from './relations.repository'

/**
 * The two repository caps, read through `relationsRepository.limits` (see the comment there).
 * In every real frame these ARE the exported constants from `relations.repository`; the literal
 * defaults only apply inside test files that stub the module with a partial factory, where the
 * capped query itself is faked. They must never be edited here — change the repository.
 */
const RELATION_SOURCE_MAX_IDS = relationsRepository.limits?.sourceMaxIds ?? 100
const RELATION_ROWS_MAX_PER_SOURCE = relationsRepository.limits?.rowsPerSourceMax ?? 100

/**
 * Entry with populated relation fields.
 * Relation fields are replaced with the resolved entry data (or arrays of entries).
 */
export type PopulatedEntry = EntryRow & {
  data: Record<string, unknown>
}

/**
 * Per-request ceiling on the D1 statements the populate path may issue.
 *
 * What it protects: the anonymous public entry read is architecturally uncached —
 * `finalizeSnapshot` returns no-store BEFORE any KV write whenever relation targets
 * were resolved or the collection declares relation fields (`public.service.ts:142-155`),
 * because related content can independently change publication state elsewhere. So the
 * statement count is steady-state cost, not a cold-miss cost, and D1 read billing is the
 * unbounded bleed at PUBLIC_READ_POLICY = 300 req/min/IP.
 *
 * Measured worst case for `populate=['*'], depth=3` over a dense graph (100 sources x
 * 100 targets per level) is 600 relation/entry statements before this budget existed
 * (asserted in `r6-populate-statement-budget.test.ts`). 250 permits:
 * - a full 100-entry list page at depth 1 (100 per-source relation reads + 100 batched
 *   target fetches = 200), which is what `snapshotService.generateListSnapshot` does;
 * - a single entry at depth 2 with up to ~80 relations per level (1 + 1 + 80 + 80 ≈ 162);
 * - every shape the repo's tests and docs request (deepest documented usage is
 *   `populate=author&depth<=3` over fixtures far smaller than one batch).
 * It truncates only the fan-out multiplication beyond that (~2.4x headroom below the
 * measured worst case), degrading to the shallower payload instead of failing.
 */
export const POPULATE_MAX_RELATION_STATEMENTS = 250

/**
 * Per-request ceiling on ROWS the populate path may materialize.
 *
 * The statement budget bounds round-trips, not payload size, so this is the row-side
 * invariant written down instead of left as arithmetic: both repository seams cap a
 * statement at `RELATION_ROWS_MAX_PER_SOURCE` (100) rows, so POPULATE_MAX_RELATION_STATEMENTS
 * statements can hydrate at most 250 x 100 = 25,000 rows. Making it explicit means the
 * bound holds even if one of those caps is raised (a 500-row batch fetch would otherwise
 * silently 5x the memory profile of a request that is still "inside the statement budget"),
 * and it is metered under its own name.
 *
 * It is deliberately NOT tightened below the derived maximum: the measured worst cases that
 * must keep working are a full 100-entry depth-1 list page (20,000 rows) and a depth-3 entry
 * read (20,200 rows), both measured in `tests/public/r7-populate-truncated-body.test.ts`.
 */
export const POPULATE_MAX_RELATION_ROWS =
  POPULATE_MAX_RELATION_STATEMENTS * RELATION_ROWS_MAX_PER_SOURCE

/**
 * Statement ceiling for the ADMIN/authenticated populate paths
 * (`entries.service.findByIdWithLocaleAndPopulate` / `findAllWithLocaleAndPopulate`).
 *
 * Deliberately ABOVE the public number, not equal to it. Rationale, all measured:
 * - the public ceiling of 250 exists because the anonymous read is uncached and is the
 *   billing bleed. An admin read is authenticated, session-scoped and already bounded by
 *   the `perPage <= 100` / `depth <= 3` clamps at the route and in `parsePopulateQuery`.
 * - the DENSEST shape the repository's own caps can produce for an admin request is the
 *   100-sources-x-depth-3 graph in `r6-populate-statement-budget.test.ts`, measured there at
 *   EXACTLY 600 statements. Copying 250 would truncate a legitimate admin bulk view
 *   (100 entries x 100 relations is 200 statements before the target fetches even start),
 *   which is a UX regression, not a safety win.
 * - 800 = that measured 600 ceiling plus ~33% headroom, so the budget NEVER fires on a
 *   request the current caps can complete. What it does is bound the count once any cap is
 *   raised (this number is the only thing standing between a 500-row batch fetch and an
 *   unbounded request) and, together with `truncated`, make the shortfall REPORTABLE —
 *   which is what was actually missing (see `reportDroppedSources`: the resolver only
 *   reports inside a budget).
 *
 * Worst-case statement count for one admin request after this wrap:
 *   min(800, 600) = 600 today (repository caps bind first), 800 once a cap is raised.
 */
export const ADMIN_POPULATE_MAX_RELATION_STATEMENTS = 800

/**
 * Row ceiling for the admin paths, same reasoning: must sit above the densest legitimate
 * admin payload rather than below it. 100 sources x 100 relation rows + 100 x 100 target
 * rows = 20,000 for a depth-1 page, and the depth-2 continuation adds another ~10,000
 * (measured 20,200 rows on real D1 for the public list shape in
 * `tests/public/r7-populate-truncated-body.test.ts`). 40,000 keeps every one of those
 * whole while still bounding the materialization.
 */
export const ADMIN_POPULATE_MAX_RELATION_ROWS = 40_000

/** Mutable per-request counter shared by every recursion level of one populate. */
export type PopulateBudget = {
  used: number
  max: number
  rowsUsed: number
  maxRows: number
  /** Highest populate depth actually executed under this budget. */
  depthReached: number
  /**
   * ANY channel degraded this payload: statement ceiling, dropped sources, the global row
   * ceiling or a per-source relation-row cap. This is what the response body flag reports.
   */
  truncated: boolean
  /** Narrower: the statement ceiling itself refused a reserved batch. */
  statementsExhausted: boolean
  /** Narrower: the row ceiling stopped the descent. */
  rowsExhausted: boolean
  /** Sources past `RELATION_SOURCE_MAX_IDS` that received zero relation reads. */
  sourcesDropped: number
  /**
   * Sources that WERE read and hit `RELATION_ROWS_MAX_PER_SOURCE`, so at least one relation
   * row per flagged source was dropped. Reported by the repository through `onRowCap`
   * because nothing above the flattened return value can tell 100 from 100,000.
   */
  sourcesAtRowCap: number
  /** Narrower: at least one source hit the per-source relation-row cap. */
  rowsTruncated: boolean
}

const budgetStorage = new AsyncLocalStorage<PopulateBudget>()

/**
 * The budget bound to the current async frame, if any. Observability/test seam: it lets a
 * caller PROVE a read path opted into a budget instead of trusting the wrap site
 * (`consumeStatements` returns true unconditionally when no ancestor exists).
 */
export function getActivePopulateBudget(): Readonly<PopulateBudget> | undefined {
  return budgetStorage.getStore()
}

/**
 * Run `fn` with a fresh statement budget bound to the async frame, so every nested
 * `populateMany` recursion — and both repository seams below — shares ONE counter.
 * Outside a budget scope the repositories stay unbounded and NOTHING IS REPORTED:
 * `consumeStatements` returns true with no ancestor and `reportDroppedSources` only marks
 * a budget that exists, so an unwrapped caller silently gets a capped payload. Every
 * populate entry point is therefore wrapped — the three public read paths
 * (`public.service.ts`) with `POPULATE_MAX_RELATION_STATEMENTS` and the two admin ones
 * (`entries.service.ts`) with the wider `ADMIN_POPULATE_MAX_RELATION_STATEMENTS`.
 * The returned object reports whether the payload was truncated so the
 * service/controller can surface it — there is deliberately no global/singleton flag.
 *
 * `context.maxRows` overrides the row ceiling for one request (defaults to
 * `POPULATE_MAX_RELATION_ROWS`); the public read paths use the default.
 */
export async function runWithPopulateBudget<T>(
  max: number,
  fn: () => Promise<T>,
  context?: { collectionSlug?: string; locale?: string; maxRows?: number }
): Promise<{
  entries: T
  truncated: boolean
  statementsUsed: number
  maxStatements: number
  rowsUsed: number
  maxRows: number
  sourcesDropped: number
  /** Narrower: the statement ceiling refused a reservation. */
  statementsExhausted: boolean
  /** Narrower: the global row ceiling stopped the descent. */
  rowsExhausted: boolean
  /** Sources read in full, but with relation rows dropped by the per-source cap. */
  sourcesAtRowCap: number
  /** Narrower: the per-source relation-row cap dropped at least one row. */
  rowsTruncated: boolean
}> {
  const budget: PopulateBudget = {
    used: 0,
    max,
    rowsUsed: 0,
    maxRows: context?.maxRows ?? POPULATE_MAX_RELATION_ROWS,
    depthReached: 0,
    truncated: false,
    statementsExhausted: false,
    rowsExhausted: false,
    sourcesDropped: 0,
    sourcesAtRowCap: 0,
    rowsTruncated: false,
  }
  const entries = await budgetStorage.run(budget, fn)
  if (budget.statementsExhausted) {
    incrementMetric('populate_statement_budget_exhausted_total', {})
    // No attacker-controlled raw values: the populate token is a length here, and
    // slug/locale are server-normalized (locale is grammar-validated at the route,
    // the slug went through the route schema cap).
    logger.warn('populate_statement_budget_exhausted', {
      depthReached: budget.depthReached,
      statementsUsed: budget.used,
      maxStatements: budget.max,
      collectionSlug: context?.collectionSlug,
      locale: context?.locale,
    })
  }
  return {
    entries,
    truncated: budget.truncated,
    statementsUsed: budget.used,
    maxStatements: budget.max,
    rowsUsed: budget.rowsUsed,
    maxRows: budget.maxRows,
    sourcesDropped: budget.sourcesDropped,
    statementsExhausted: budget.statementsExhausted,
    rowsExhausted: budget.rowsExhausted,
    sourcesAtRowCap: budget.sourcesAtRowCap,
    rowsTruncated: budget.rowsTruncated,
  }
}

/** Reserve `count` statements against the active budget; false once exhausted. */
function consumeStatements(count: number): boolean {
  const budget = budgetStorage.getStore()
  if (!budget) return true
  if (budget.used + count > budget.max) {
    budget.truncated = true
    budget.statementsExhausted = true
    return false
  }
  budget.used += count
  return true
}

/**
 * Charge `rows` materialized rows to the active budget. Rows can only be counted AFTER a
 * statement returns, so this bounds the DESCENT (the next level is not issued) rather than
 * the statement that overshot; the overshoot itself is capped by
 * `RELATION_ROWS_MAX_PER_SOURCE` rows per statement.
 */
function chargeRows(budget: PopulateBudget | undefined, rows: number, depth?: number): void {
  if (!budget || rows <= 0) return
  budget.rowsUsed += rows
  if (budget.rowsUsed <= budget.maxRows || budget.rowsExhausted) return
  budget.rowsExhausted = true
  budget.truncated = true
  incrementMetric('populate_row_budget_exhausted_total', {})
  logger.warn('populate_row_budget_exhausted', {
    rowsUsed: budget.rowsUsed,
    maxRows: budget.maxRows,
    statementsUsed: budget.used,
    depth,
  })
}

/**
 * Report sources the repository will not read. The cap is applied inside
 * `findBySourceEntries`, so the resolver — which chose the id list — owns the signal.
 */
function reportDroppedSources(
  budget: PopulateBudget | undefined,
  requestedSources: number,
  depth: number
): void {
  if (requestedSources <= RELATION_SOURCE_MAX_IDS) return
  const dropped = requestedSources - RELATION_SOURCE_MAX_IDS
  if (budget) {
    budget.sourcesDropped += dropped
    // Deliberately NOT `statementsExhausted`: the payload is incomplete because sources
    // were skipped, not because the statement ceiling refused work. Both roll up into the
    // single `truncated` signal the response body carries.
    budget.truncated = true
  }
  incrementMetric('populate_source_cap_truncated_total', {})
  logger.warn('populate_source_cap_truncated', {
    requestedSources,
    maxSources: RELATION_SOURCE_MAX_IDS,
    dropped,
    depth,
  })
}

/**
 * Report sources the repository capped at `RELATION_ROWS_MAX_PER_SOURCE` after reading them.
 *
 * The repository detects this (select `cap + 1`, drop the sentinel) and hands it back through
 * `onRowCap`, because the flattened row list it returns cannot carry it: 100 rows for a source
 * with 100 links and 100 rows for a source with 150 are the same value. Metered and logged
 * under its OWN name for the same reason `sourcesDropped` is — a statement-budget alert must
 * not be blamed for a per-source row cap, and vice versa. All channels still roll up into the
 * single `truncated` signal the response carries.
 *
 * Also works with no budget on the frame (a caller that forgot to wrap still gets a log and a
 * metric), but with no budget there is nothing to mark, so such a caller cannot REPORT the
 * shortfall in its response — which is exactly why every populate entry point is wrapped.
 */
function reportRowCapTruncation(
  budget: PopulateBudget | undefined,
  signal: RelationRowCapSignal,
  depth: number
): void {
  if (signal.sourcesAtRowCap <= 0) return
  if (budget) {
    budget.sourcesAtRowCap += signal.sourcesAtRowCap
    budget.rowsTruncated = true
    budget.truncated = true
  }
  incrementMetric('populate_row_cap_truncated_total', {})
  logger.warn('populate_row_cap_truncated', {
    sourcesAtRowCap: signal.sourcesAtRowCap,
    maxRowsPerSource: signal.maxRowsPerSource,
    depth,
    insideBudget: Boolean(budget),
  })
}

/**
 * Populate resolver — recursively resolve related entries.
 *
 * For each specified field name, this resolver:
 * 1. Queries relations where sourceEntryId = entry.id and fieldName matches
 * 2. Fetches the target entries
 * 3. Recursively populates the target entries' relation fields (if depth < maxDepth)
 * 4. Replaces the relation field with resolved entry data
 *
 * A visited set prevents circular reference infinite loops.
 * When invoked inside `runWithPopulateBudget`, recursion additionally stops as soon
 * as the per-request statement budget is exhausted (see POPULATE_MAX_RELATION_STATEMENTS).
 */
export const relationsResolver = {
  /**
   * Populate relation fields on an entry.
   *
   * @param db - Database instance
   * @param entry - Entry to populate
   * @param fieldNames - Field names to resolve (empty array = resolve all relation fields)
   * @param depth - Current recursion depth
   * @param maxDepth - Maximum recursion depth (default 3)
   * @param visited - Set of visited entry IDs to prevent circular references
   * @param tenantId - Tenant ID for tenant-scoped entry lookups
   * @returns Entry with resolved relation fields
   */
  async populate(
    db: Database,
    entry: EntryRow,
    fieldNames: string[] = [],
    depth = 1,
    maxDepth = 3,
    visited: Set<string> = new Set(),
    tenantId?: string,
    includeTarget?: (entry: EntryRow) => boolean
  ): Promise<PopulatedEntry> {
    // Prevent circular references
    if (visited.has(entry.id)) {
      return entry as PopulatedEntry
    }

    // Prevent excessive depth
    if (depth > maxDepth) {
      return entry as PopulatedEntry
    }

    // Delegate to the batched resolver: the single-entry path now uses the
    // same grouped relation query + batched target fetch as populateMany,
    // instead of one relation query per entry per recursion branch.
    const [populated] = await this.populateMany(
      db,
      [entry],
      fieldNames,
      depth,
      maxDepth,
      visited,
      tenantId,
      includeTarget
    )
    return populated ?? (entry as PopulatedEntry)
  },

  /**
   * Batch-fetch multiple entries by IDs to avoid N+1 queries.
   *
   * A page can legitimately link more targets than one batch accepts (the
   * repository throws above ENTRY_BATCH_MAX_IDS and truncates at it), so the
   * ids are chunked and the results concatenated instead of failing the read.
   * Each chunk is one D1 statement and is charged to the active budget; when the
   * remaining budget covers fewer chunks than requested, the tail chunks are
   * dropped (their targets then render via the existing unresolved-target path).
   */
  async batchFetchEntries(
    db: Database,
    entryIds: string[],
    tenantId?: string
  ): Promise<EntryRow[]> {
    if (entryIds.length === 0) {
      return []
    }
    const budget = budgetStorage.getStore()
    if (entryIds.length <= ENTRY_BATCH_MAX_IDS) {
      if (!consumeStatements(1)) return []
      const rows = await entriesRepository.findByIds(db, entryIds, tenantId)
      chargeRows(budget, rows.length)
      return rows
    }
    const chunks: string[][] = []
    for (let i = 0; i < entryIds.length; i += ENTRY_BATCH_MAX_IDS) {
      chunks.push(entryIds.slice(i, i + ENTRY_BATCH_MAX_IDS))
    }
    // Charge one statement per chunk that still fits the remaining budget; the
    // over-budget tail is dropped and its targets render via the existing
    // unresolved-target path (field becomes [] / null, never a partial object).
    let allowed = chunks.length
    if (budget) {
      allowed = consumeStatements(chunks.length)
        ? chunks.length
        : Math.min(chunks.length, Math.max(0, budget.max - budget.used))
      if (allowed < chunks.length) {
        // Statement-driven: charge it to BOTH the umbrella signal and the narrower
        // `statementsExhausted` flag that drives the budget-specific metric/log.
        budget.truncated = true
        budget.statementsExhausted = true
        budget.used += allowed
      }
    }
    if (allowed === 0) return []
    const batches = await Promise.all(
      chunks.slice(0, allowed).map((chunk) => entriesRepository.findByIds(db, chunk, tenantId))
    )
    const flat = batches.flat()
    chargeRows(budget, flat.length)
    return flat
  },

  /**
   * Batch-populates relations for an array of entries in minimal database round-trips.
   * Avoids the N+1 cascade of calling populate() per entry row.
   */
  async populateMany(
    db: Database,
    entriesList: EntryRow[],
    fieldNames: string[] = [],
    depth = 1,
    maxDepth = 2,
    visited = new Set<string>(),
    tenantId?: string,
    includeTarget?: (entry: EntryRow) => boolean
  ): Promise<PopulatedEntry[]> {
    if (entriesList.length === 0) return []
    if (depth > maxDepth) return entriesList as PopulatedEntry[]

    const budget = budgetStorage.getStore()
    if (budget) budget.depthReached = Math.max(budget.depthReached, depth)

    const entryIds = entriesList.map((e) => e.id)
    const distinctSources = [...new Set(entryIds)].length
    // R7-A: the repository reads at most RELATION_SOURCE_MAX_IDS of these sources, so every
    // source past the cap gets ZERO relation reads and its relation fields keep the stored
    // ids — indistinguishable from an entry with no relations. The resolver chose this id
    // list, so it owns the report; it also stops the recursion below (once a payload is
    // known incomplete it must not keep multiplying work into it).
    reportDroppedSources(budget, distinctSources, depth)
    // One statement per (deduped, capped) source id, exactly like the real
    // repository loop; reserve that many before issuing so the budget is a hard stop.
    const plannedStatements = Math.min(distinctSources, RELATION_SOURCE_MAX_IDS)
    if (!consumeStatements(plannedStatements)) {
      // Exhausted: degrade by returning this level's rows UNPOPULATED. The relation
      // fields keep their stored representation (ids/null) — the same shape the code
      // already produces when a relation query returns nothing — never a partial object.
      return entriesList as PopulatedEntry[]
    }
    // `onRowCap` is the only channel by which the per-source row cap can reach this
    // budget: `allRelations` is already flattened and post-drop at this point.
    const onRowCap: RelationRowCapObserver = (signal) =>
      reportRowCapTruncation(budget, signal, depth)
    const allRelations = await relationsRepository.findBySourceEntries(
      db,
      entryIds,
      fieldNames.length > 0 ? fieldNames : undefined,
      tenantId,
      onRowCap
    )
    chargeRows(budget, allRelations.length, depth)

    if (allRelations.length === 0) {
      return entriesList as PopulatedEntry[]
    }

    // Group relations by sourceEntryId
    const relationsBySource = new Map<string, RelationRow[]>()
    const targetEntryIdSet = new Set<string>()

    for (const rel of allRelations) {
      let list = relationsBySource.get(rel.sourceEntryId)
      if (!list) {
        list = []
        relationsBySource.set(rel.sourceEntryId, list)
      }
      list.push(rel)
      targetEntryIdSet.add(rel.targetEntryId)
    }

    // Batch fetch target entries (charged to the budget inside batchFetchEntries)
    const fetchedTargets = await this.batchFetchEntries(
      db,
      Array.from(targetEntryIdSet),
      tenantId
    )
    const targetEntries = includeTarget ? fetchedTargets.filter(includeTarget) : fetchedTargets
    const targetEntriesMap = new Map<string, EntryRow>(targetEntries.map((e) => [e.id, e]))

    // If depth < maxDepth, recursively populate target entries in batch.
    // `!budget || !budget.truncated` stops the descent once the shared counter is
    // exhausted, so nested levels cannot restart the multiplication.
    let populatedTargetMap: Map<string, PopulatedEntry> = targetEntriesMap as Map<
      string,
      PopulatedEntry
    >
    if (depth < maxDepth && targetEntries.length > 0 && (!budget || !budget.truncated)) {
      const nextVisited = new Set([...visited, ...entryIds])
      const unvisitedTargets = targetEntries.filter((t) => !nextVisited.has(t.id))
      if (unvisitedTargets.length > 0) {
        const recursivelyPopulated = await this.populateMany(
          db,
          unvisitedTargets,
          [],
          depth + 1,
          maxDepth,
          nextVisited,
          tenantId,
          includeTarget
        )
        const resultMap = new Map<string, PopulatedEntry>(
          targetEntriesMap as Map<string, PopulatedEntry>
        )
        for (const item of recursivelyPopulated) {
          resultMap.set(item.id, item)
        }
        populatedTargetMap = resultMap
      }
    }

    // Assemble populated results
    return entriesList.map((entry) => {
      const entryRelations = relationsBySource.get(entry.id) || []
      if (entryRelations.length === 0) {
        return entry as PopulatedEntry
      }

      const populatedData = { ...entry.data }
      const fields =
        fieldNames.length > 0
          ? fieldNames
          : Array.from(new Set(entryRelations.map((r) => r.fieldName)))

      for (const fieldName of fields) {
        const fieldRelations = entryRelations.filter((r) => r.fieldName === fieldName)
        if (fieldRelations.length === 0) continue

        const populatedTargets: PopulatedEntry[] = []
        for (const rel of fieldRelations) {
          const target = populatedTargetMap.get(rel.targetEntryId)
          if (target) populatedTargets.push(target)
        }

        const relationType = fieldRelations[0]?.relationType
        if (relationType === 'one-to-one') {
          populatedData[fieldName] = populatedTargets[0] ?? null
        } else {
          populatedData[fieldName] = populatedTargets
        }
      }

      return {
        ...entry,
        data: populatedData,
      }
    })
  },
}
