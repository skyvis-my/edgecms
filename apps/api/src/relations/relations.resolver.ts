import { AsyncLocalStorage } from 'node:async_hooks'
import type { Database } from '@/database/db'
import { type EntryRow, entriesRepository, ENTRY_BATCH_MAX_IDS } from '@/entries/entries.repository'
import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'
import { type RelationRow, relationsRepository } from './relations.repository'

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

/** Mutable per-request counter shared by every recursion level of one populate. */
export type PopulateBudget = {
  used: number
  max: number
  /** Highest populate depth actually executed under this budget. */
  depthReached: number
  truncated: boolean
}

const budgetStorage = new AsyncLocalStorage<PopulateBudget>()

/**
 * Run `fn` with a fresh statement budget bound to the async frame, so every nested
 * `populateMany` recursion — and both repository seams below — shares ONE counter.
 * Outside a budget scope the repositories stay unbounded (admin/authenticated callers
 * that predate this ticket keep their exact behaviour); pass an explicit `max` to opt
 * any caller in. The returned object reports whether the payload was truncated so the
 * service/controller can surface it — there is deliberately no global/singleton flag.
 */
export async function runWithPopulateBudget<T>(
  max: number,
  fn: () => Promise<T>,
  context?: { collectionSlug?: string; locale?: string }
): Promise<{ entries: T; truncated: boolean; statementsUsed: number; maxStatements: number }> {
  const budget: PopulateBudget = { used: 0, max, depthReached: 0, truncated: false }
  const entries = await budgetStorage.run(budget, fn)
  if (budget.truncated) {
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
  return { entries, truncated: budget.truncated, statementsUsed: budget.used, maxStatements: budget.max }
}

/** Reserve `count` statements against the active budget; false once exhausted. */
function consumeStatements(count: number): boolean {
  const budget = budgetStorage.getStore()
  if (!budget) return true
  if (budget.used + count > budget.max) {
    budget.truncated = true
    return false
  }
  budget.used += count
  return true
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
    if (entryIds.length <= ENTRY_BATCH_MAX_IDS) {
      if (!consumeStatements(1)) return []
      return entriesRepository.findByIds(db, entryIds, tenantId)
    }
    const chunks: string[][] = []
    for (let i = 0; i < entryIds.length; i += ENTRY_BATCH_MAX_IDS) {
      chunks.push(entryIds.slice(i, i + ENTRY_BATCH_MAX_IDS))
    }
    // Charge one statement per chunk that still fits the remaining budget; the
    // over-budget tail is dropped and its targets render via the existing
    // unresolved-target path (field becomes [] / null, never a partial object).
    let allowed = chunks.length
    const budget = budgetStorage.getStore()
    if (budget) {
      allowed = consumeStatements(chunks.length)
        ? chunks.length
        : Math.min(chunks.length, Math.max(0, budget.max - budget.used))
      if (allowed < chunks.length) {
        budget.truncated = true
        budget.used += allowed
      }
    }
    if (allowed === 0) return []
    const batches = await Promise.all(
      chunks.slice(0, allowed).map((chunk) => entriesRepository.findByIds(db, chunk, tenantId))
    )
    return batches.flat()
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
    // One statement per (deduped, capped-at-100) source id, exactly like the real
    // repository loop; reserve that many before issuing so the budget is a hard stop.
    const plannedStatements = Math.min([...new Set(entryIds)].length, 100)
    if (!consumeStatements(plannedStatements)) {
      // Exhausted: degrade by returning this level's rows UNPOPULATED. The relation
      // fields keep their stored representation (ids/null) — the same shape the code
      // already produces when a relation query returns nothing — never a partial object.
      return entriesList as PopulatedEntry[]
    }
    const allRelations = await relationsRepository.findBySourceEntries(
      db,
      entryIds,
      fieldNames.length > 0 ? fieldNames : undefined,
      tenantId
    )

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
