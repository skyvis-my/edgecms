import type { Database } from '@/database/db'
import { type EntryRow, entriesRepository } from '@/entries/entries.repository'
import { type RelationRow, relationsRepository } from './relations.repository'

export type PopulatedEntry = EntryRow & {
  data: Record<string, unknown>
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
    publishedOnly = false
  ): Promise<PopulatedEntry> {
    if (visited.has(entry.id)) {
      return entry as PopulatedEntry
    }

    if (depth > maxDepth) {
      return entry as PopulatedEntry
    }

    const newVisited = new Set(visited)
    newVisited.add(entry.id)

    const populatedData = { ...entry.data }

    const allRelations = await relationsRepository.findBySourceEntry(db, entry.id)
    const fieldsToPopulate =
      fieldNames.length > 0 ? fieldNames : Array.from(new Set(allRelations.map((r) => r.fieldName)))

    const relationsByField = new Map<string, typeof allRelations>()
    for (const fieldName of fieldsToPopulate) {
      const fieldRelations = allRelations.filter((r) => r.fieldName === fieldName)
      if (fieldRelations.length > 0) relationsByField.set(fieldName, fieldRelations)
    }
    const allTargetIds = [...new Set([...relationsByField.values()].flat().map((r) => r.targetEntryId))]
    const targetEntries = await this.batchFetchEntries(db, allTargetIds, tenantId, publishedOnly)

    const targetEntriesMap = new Map(targetEntries.map((e) => [e.id, e]))

    for (const [fieldName, fieldRelations] of relationsByField) {

      const populatedTargets = (
        await Promise.all(
          fieldRelations.map(async (relation) => {
            const targetEntry = targetEntriesMap.get(relation.targetEntryId)
            if (!targetEntry) {
              return null
            }

            if (depth < maxDepth) {
              return this.populate(
                db,
                targetEntry,
                [],
                depth + 1,
                maxDepth,
                newVisited,
                tenantId,
                publishedOnly
              )
            }
            return targetEntry as PopulatedEntry
          })
        )
      ).filter((target): target is PopulatedEntry => target !== null)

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
  },

  async batchFetchEntries(
    db: Database,
    entryIds: string[],
    tenantId?: string,
    publishedOnly = false
  ): Promise<EntryRow[]> {
    if (entryIds.length === 0) {
      return []
    }
    const rows = await entriesRepository.findByIds(db, entryIds, tenantId)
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
