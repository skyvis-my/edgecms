import type { Database } from '@/database/db'
import { type EntryRow, entriesRepository, ENTRY_BATCH_MAX_IDS } from '@/entries/entries.repository'
import { type RelationRow, relationsRepository } from './relations.repository'

/**
 * Entry with populated relation fields.
 * Relation fields are replaced with the resolved entry data (or arrays of entries).
 */
export type PopulatedEntry = EntryRow & {
  data: Record<string, unknown>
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
      return entriesRepository.findByIds(db, entryIds, tenantId)
    }
    const chunks: string[][] = []
    for (let i = 0; i < entryIds.length; i += ENTRY_BATCH_MAX_IDS) {
      chunks.push(entryIds.slice(i, i + ENTRY_BATCH_MAX_IDS))
    }
    const batches = await Promise.all(
      chunks.map((chunk) => entriesRepository.findByIds(db, chunk, tenantId))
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

    const entryIds = entriesList.map((e) => e.id)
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

    // Batch fetch target entries
    const fetchedTargets = await this.batchFetchEntries(
      db,
      Array.from(targetEntryIdSet),
      tenantId
    )
    const targetEntries = includeTarget ? fetchedTargets.filter(includeTarget) : fetchedTargets
    const targetEntriesMap = new Map<string, EntryRow>(targetEntries.map((e) => [e.id, e]))

    // If depth < maxDepth, recursively populate target entries in batch
    let populatedTargetMap: Map<string, PopulatedEntry> = targetEntriesMap as Map<
      string,
      PopulatedEntry
    >
    if (depth < maxDepth && targetEntries.length > 0) {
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
