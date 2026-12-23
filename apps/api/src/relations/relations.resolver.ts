import type { Database } from '@/database/db'
import { type EntryRow, entriesRepository } from '@/entries/entries.repository'
import { isEntryVisibleAtRequestTime } from '@/entries/public-visibility'
import {
  type PopulateRelation,
  RELATION_SOURCE_MAX_IDS,
  relationsRepository,
} from './relations.repository'
import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'

export type RelationTargetFilter = boolean | ((entry: EntryRow) => boolean)

export type PopulatedEntry = EntryRow & {
  data: Record<string, unknown>
  // R27 P2: set by the snapshot path when populate degraded under budget.
  populateTruncated?: boolean
}

/** Mirrors entriesRepository.findByIds' 100-id per-call cap. */
const ENTRY_BATCH_CHUNK = 100

/**
 * R5 P2 #30 (MAIN POPULATE_MAX_RELATION_STATEMENTS parity): per-request
 * ceilings on populate statements/rows. Per-level caps (100 sources per
 * batch, 100 rows per source, depth <= 3) still multiply across recursion
 * levels — 100 sources x 100 targets at depth 1 fans out to ~600
 * statements at depth 3 with no bound. Exhaustion degrades to the
 * shallower payload (no deeper fetch, rows sliced to the allowance),
 * never fails the read.
 */
// R27 P1 (MAIN parity): admin defaults raised to MAIN's 800/40,000 — the
// old 250/25,000 constants sat BELOW the densest legitimate payload
// (100 sources x 100 rows x depth-2 continuation), truncating whole
// responses. The public snapshot path passes the tighter PUBLIC budget.
export const POPULATE_MAX_RELATION_STATEMENTS = 800
export const POPULATE_MAX_RELATION_ROWS = 40_000
export const PUBLIC_POPULATE_MAX_RELATION_STATEMENTS = 250
export const PUBLIC_POPULATE_MAX_RELATION_ROWS = 25_000

export type PopulateBudget = {
  statements: number
  rows: number
  maxStatements: number
  maxRows: number
  logged: boolean
  // R26 P1 (MAIN parity): any degraded channel rolls into `truncated`.
  truncated: boolean
  rowsTruncated: boolean
  sourcesAtRowCap: number
}

export function newPopulateBudget(
  maxStatements: number = POPULATE_MAX_RELATION_STATEMENTS,
  maxRows: number = POPULATE_MAX_RELATION_ROWS
): PopulateBudget {
  return {
    statements: 0,
    rows: 0,
    maxStatements,
    maxRows,
    logged: false,
    truncated: false,
    rowsTruncated: false,
    sourcesAtRowCap: 0,
  }
}

function chargePopulate(budget: PopulateBudget, statements: number, rows: number): void {
  budget.statements += statements
  budget.rows += rows
  const maxStatements = budget.maxStatements ?? POPULATE_MAX_RELATION_STATEMENTS
  const maxRows = budget.maxRows ?? POPULATE_MAX_RELATION_ROWS
  if (budget.statements > maxStatements || budget.rows > maxRows) {
    budget.truncated = true
  }
  if (!budget.logged && (budget.statements > maxStatements || budget.rows > maxRows)) {
    budget.logged = true
    logger.warn('populate_budget_exhausted', {
      statements: budget.statements,
      rows: budget.rows,
    })
    incrementMetric('populate_budget_exhausted_total', {})
  }
}

function populateExhausted(budget: PopulateBudget): boolean {
  return (
    budget.statements > (budget.maxStatements ?? POPULATE_MAX_RELATION_STATEMENTS) ||
    budget.rows > (budget.maxRows ?? POPULATE_MAX_RELATION_ROWS)
  )
}

export const relationsResolver = {
  async populate(
    db: Database,
    entry: EntryRow,
    fieldNames: string[] = [],
    depth = 1,
    maxDepth = 3,
    visited: Set<string> = new Set(),
    tenantId?: string,
    publishedOnly: RelationTargetFilter = false,
    budget?: PopulateBudget
  ): Promise<PopulatedEntry> {
    if (visited.has(entry.id)) {
      return entry as PopulatedEntry
    }

    if (depth > maxDepth) {
      return entry as PopulatedEntry
    }

    // Delegate to the batched resolver (MAIN parity): the old recursive
    // single-entry path re-ran one relation query + target fetch per
    // recursion branch, so diamond graphs (a target reachable via several
    // paths) were re-populated exponentially. populateMany dedupes targets
    // per level. Note: relations now come through findBySourceEntries'
    // per-source 100-row cap, matching the list path (previously the
    // singular path read unbounded rows for one entry).
    const [populated] = await this.populateMany(
      db,
      [entry],
      fieldNames,
      depth,
      maxDepth,
      visited,
      tenantId,
      publishedOnly,
      budget ?? newPopulateBudget()
    )
    return populated ?? (entry as PopulatedEntry)
  },
  async batchFetchEntries(
    db: Database,
    entryIds: string[],
    tenantId?: string,
    publishedOnly: RelationTargetFilter = false
  ): Promise<EntryRow[]> {
    const uniqueIds = [...new Set(entryIds)]
    if (uniqueIds.length === 0) {
      return []
    }
    // entriesRepository.findByIds caps at 100 ids per call and throws beyond
    // it; well-connected entries legitimately reference more targets than
    // that, so fetch in capped chunks instead of failing the whole populate.
    const chunks: string[][] = []
    for (let i = 0; i < uniqueIds.length; i += ENTRY_BATCH_CHUNK) {
      chunks.push(uniqueIds.slice(i, i + ENTRY_BATCH_CHUNK))
    }
    const chunkRows = await Promise.all(
      chunks.map((chunk) => entriesRepository.findByIds(db, chunk, tenantId))
    )
    const rows = chunkRows.flat()
    // R4 P2: publishedOnly must mirror the SQL public-visibility guard
    // (status window incl. publishAt/unpublishAt), not status alone — a
    // status-only filter both leaks expired rows and hides due scheduled rows.
    // A predicate form (MAIN includeTarget) lets callers track relation
    // targets and pin one request-time `now` across the whole populate.
    if (typeof publishedOnly === 'function') return rows.filter((r) => publishedOnly(r))
    return publishedOnly
      ? rows.filter((r) => isEntryVisibleAtRequestTime(r, new Date().toISOString()))
      : rows
  },

  async populateMany(
    db: Database,
    entriesList: EntryRow[],
    fieldNames: string[] = [],
    depth = 1,
    maxDepth = 2,
    visited = new Set<string>(),
    tenantId?: string,
    publishedOnly: RelationTargetFilter = false,
    budget: PopulateBudget = newPopulateBudget()
  ): Promise<PopulatedEntry[]> {
    if (entriesList.length === 0) return []
    if (depth > maxDepth) return entriesList as PopulatedEntry[]

    const entryIds = entriesList.map((e) => e.id)
    // R7 P1 (MAIN reserve parity): bound the FETCH by the remaining
    // allowance — previously the full fan-out was fetched (100 rows per
    // source, unbounded sources) and sliced afterwards.
    const relationAllowance = Math.max(
      0,
      (budget.maxRows ?? POPULATE_MAX_RELATION_ROWS) - budget.rows
    )
    // R26 P1 (MAIN parity): sources past the per-call cap receive zero
    // reads — report the shortfall instead of dropping them silently.
    const uniqueSourceCount = new Set(entryIds).size
    if (uniqueSourceCount > RELATION_SOURCE_MAX_IDS) {
      budget.truncated = true
      incrementMetric('populate_source_cap_truncated_total', {})
      logger.warn('populate_source_cap_truncated', {
        requestedSources: uniqueSourceCount,
        maxSources: RELATION_SOURCE_MAX_IDS,
        dropped: uniqueSourceCount - RELATION_SOURCE_MAX_IDS,
        depth,
      })
    }
    // R27 P1 (MAIN parity): one statement per (deduped, capped) source —
      // the repository loops per source, so reserve exactly that many
      // (times field-chunk fan-out) BEFORE fetching. The old
      // ceil(ids/100) charge under-counted real D1 statements ~100x,
      // making the statement ceiling fictional.
      const plannedStatements =
        Math.min(uniqueSourceCount, RELATION_SOURCE_MAX_IDS) *
        (fieldNames.length > 80 ? Math.ceil(fieldNames.length / 80) : 1)
    if (budget.statements + plannedStatements > (budget.maxStatements ?? POPULATE_MAX_RELATION_STATEMENTS)) {
      budget.truncated = true
      budget.logged = true
      incrementMetric('populate_budget_exhausted_total', {})
      logger.warn('populate_budget_exhausted', {
        statements: budget.statements + plannedStatements,
        rows: budget.rows,
      })
      return entriesList as PopulatedEntry[]
    }
    budget.statements += plannedStatements
    const fetchedRelations = await relationsRepository.findBySourceEntries(
      db,
      entryIds,
      fieldNames.length > 0 ? fieldNames : undefined,
      // R27 P1: reads default to the global partition (entries/collections
      // parity) — writes in the repository stay fail-closed. Passing the
      // raw optional scope made every global-mount populate throw.
      tenantId ?? 'global',
      relationAllowance,
      (signal) => {
        if (signal.sourcesAtRowCap <= 0) return
        // R28 P3 (A70): overall-limit cuts get their own attribution
        // instead of inflating the per-source row-cap counter.
        if (signal.overallLimitCut) {
          budget.rowsTruncated = true
          budget.truncated = true
          incrementMetric('populate_overall_limit_truncated_total', {})
          logger.warn('populate_overall_limit_truncated', {
            sourcesCut: signal.sourcesAtRowCap,
            depth,
          })
          return
        }
        budget.sourcesAtRowCap += signal.sourcesAtRowCap
        budget.rowsTruncated = true
        budget.truncated = true
        incrementMetric('populate_row_cap_truncated_total', {})
        logger.warn('populate_row_cap_truncated', {
          sourcesAtRowCap: signal.sourcesAtRowCap,
          maxRowsPerSource: signal.maxRowsPerSource,
          depth,
        })
      }
    )
    const allRelations = fetchedRelations.slice(0, relationAllowance)
    chargePopulate(budget, 0, allRelations.length)

    if (allRelations.length === 0) {
      return entriesList as PopulatedEntry[]
    }

    const relationsBySource = new Map<string, PopulateRelation[]>()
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

    // R7 P1: cap the target id list BEFORE fetching entries.
    // R28 P2 (A16): allowance follows THIS budget's ceiling (public 25k),
    // and target statements are reserved BEFORE the fetch — charging after
    // let the fetch blow straight past the statement ceiling.
    const targetAllowance = Math.max(
      0,
      (budget.maxRows ?? POPULATE_MAX_RELATION_ROWS) - budget.rows
    )
    const targetIds = Array.from(targetEntryIdSet).slice(0, targetAllowance)
    // R29 P3 (A37): ids dropped by the row allowance are truncation too.
    if (targetEntryIdSet.size > targetIds.length) budget.truncated = true
    const plannedTargetStatements = Math.ceil(targetIds.length / ENTRY_BATCH_CHUNK)
    if (
      budget.statements + plannedTargetStatements >
      (budget.maxStatements ?? POPULATE_MAX_RELATION_STATEMENTS)
    ) {
      budget.truncated = true
      budget.logged = true
      incrementMetric('populate_budget_exhausted_total', {})
      logger.warn('populate_budget_exhausted', {
        statements: budget.statements + plannedTargetStatements,
        rows: budget.rows,
      })
      return entriesList as PopulatedEntry[]
    }
    budget.statements += plannedTargetStatements
    const fetchedTargets = await this.batchFetchEntries(db, targetIds, tenantId, publishedOnly)
    const targetEntries = fetchedTargets.slice(0, targetAllowance)
    chargePopulate(budget, 0, targetEntries.length)
    const targetEntriesMap = new Map<string, EntryRow>(targetEntries.map((e) => [e.id, e]))

    let populatedTargetMap: Map<string, PopulatedEntry> = targetEntriesMap as Map<
      string,
      PopulatedEntry
    >
    if (depth < maxDepth && targetEntries.length > 0 && !populateExhausted(budget)) {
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
          publishedOnly,
          budget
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

        // R10 P1-05 (MAIN parity): never overwrite a per-locale map value.
        const rawValue = entry.data[fieldName]
        if (rawValue && typeof rawValue === 'object' && !Array.isArray(rawValue)) continue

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
