import type { Database } from '@/database/db'
import { type EntryRow, entriesRepository } from '@/entries/entries.repository'
import { type PopulateRelation, relationsRepository } from './relations.repository'

export type PopulatedEntry = EntryRow & {
  data: Record<string, unknown>
}

/** Mirrors entriesRepository.findByIds' 100-id per-call cap. */
const ENTRY_BATCH_CHUNK = 100

export const relationsResolver = {
  async populate(
    db: Database,
    entry: EntryRow,
    fieldNames: string[] = [],
    depth = 1,
    maxDepth = 3,
    visited: Set<string> = new Set(),
    tenantId?: string,
    publishedOnly = false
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
      publishedOnly
    )
    return populated ?? (entry as PopulatedEntry)
  },
  async batchFetchEntries(
    db: Database,
    entryIds: string[],
    tenantId?: string,
    publishedOnly = false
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
    return publishedOnly ? rows.filter((r) => r.status === 'published') : rows
  },

  async populateMany(
    db: Database,
    entriesList: EntryRow[],
    fieldNames: string[] = [],
    depth = 1,
    maxDepth = 2,
    visited = new Set<string>(),
    tenantId?: string,
    publishedOnly = false
  ): Promise<PopulatedEntry[]> {
    if (entriesList.length === 0) return []
    if (depth > maxDepth) return entriesList as PopulatedEntry[]

    const entryIds = entriesList.map((e) => e.id)
    const allRelations = await relationsRepository.findBySourceEntries(
      db,
      entryIds,
      fieldNames.length > 0 ? fieldNames : undefined
    )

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

    const targetEntries = await this.batchFetchEntries(
      db,
      Array.from(targetEntryIdSet),
      tenantId,
      publishedOnly
    )
    const targetEntriesMap = new Map<string, EntryRow>(targetEntries.map((e) => [e.id, e]))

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
          publishedOnly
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
