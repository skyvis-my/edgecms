import { and, eq, inArray, sql } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { relations } from '@/database/schema/relations.schema'

export type RelationRow = typeof relations.$inferSelect

const populateColumns = {
  id: relations.id,
  sortOrder: relations.sortOrder,
  sourceEntryId: relations.sourceEntryId,
  targetEntryId: relations.targetEntryId,
  fieldName: relations.fieldName,
  relationType: relations.relationType,
}
export type PopulateRelation = Pick<RelationRow, keyof typeof populateColumns>

type RelationInsert = typeof relations.$inferInsert

/** Source ids per findBySourceEntries query chunk. */
export const RELATION_SOURCE_CHUNK = 100

/** Relations returned per source entry (MAIN RELATION_ROWS_MAX_PER_SOURCE parity). */
export const RELATION_ROWS_MAX_PER_SOURCE = 100

/** Sources read per findBySourceEntries call (MAIN parity). */
export const RELATION_SOURCE_MAX_IDS = 100

/** Per-source row-cap signal handed to the resolver (MAIN parity). */
export type RelationRowCapSignal = {
  sourcesAtRowCap: number
  maxRowsPerSource: number
  // R27 P1 (MAIN parity): the overall row limit cut sources mid-fetch.
  overallLimitCut?: boolean
}

export type RelationRowCapObserver = (signal: RelationRowCapSignal) => void

/**
 * Fail-closed tenant scope (MAIN parity): callers on the global partition
 * must pass 'global' explicitly. An absent scope must never widen a read or
 * delete to every tenant's rows.
 */
function requireTenantScope(tenantId?: string): string {
  if (!tenantId) {
    throw new Error('Tenant scope is required: pass an explicit tenantId (or "global")')
  }
  return tenantId
}

export const relationsRepository = {
  async renameField(
    db: Database,
    sourceCollectionId: string,
    oldFieldName: string,
    newFieldName: string,
    tenantId?: string
  ): Promise<number> {
    const tenantScope = requireTenantScope(tenantId)
    const rows = await db
      .update(relations)
      .set({ fieldName: newFieldName })
      .where(
        and(
          eq(relations.sourceCollectionId, sourceCollectionId),
          eq(relations.fieldName, oldFieldName),
          eq(relations.tenantId, tenantScope)
        )
      )
      .returning({ id: relations.id })
    return rows.length
  },

  /**
   * Delete every relation row for one source collection + field (field removed,
   * retyped away from relation, or retargeted at another collection).
   * Always tenant-scoped; returns the deleted row count.
   */
  async deleteBySourceField(
    db: Database,
    sourceCollectionId: string,
    fieldName: string,
    tenantId?: string
  ): Promise<number> {
    const tenantScope = requireTenantScope(tenantId)
    const rows = await db
      .delete(relations)
      .where(
        and(
          eq(relations.sourceCollectionId, sourceCollectionId),
          eq(relations.fieldName, fieldName),
          eq(relations.tenantId, tenantScope)
        )
      )
      .returning({ id: relations.id })
    return rows.length
  },

  async link(db: Database, data: RelationInsert): Promise<RelationRow> {
    const rows = await db.insert(relations).values(data).returning()
    if (!rows[0]) {
      throw new Error('Failed to create relation')
    }
    return rows[0]
  },

  async unlink(db: Database, id: string, tenantId?: string): Promise<boolean> {
    const conditions = [eq(relations.id, id)]
    conditions.push(eq(relations.tenantId, requireTenantScope(tenantId)))
    const rows = await db
      .delete(relations)
      .where(and(...conditions))
      .returning({ id: relations.id })
    return rows.length > 0
  },

  /** R37 P2-8: reconcile sort order for a surviving row during data sync. */
  async updateSortOrder(
    db: Database,
    sourceEntryId: string,
    targetEntryId: string,
    fieldName: string,
    sortOrder: number,
    tenantId?: string
  ): Promise<void> {
    const tenantScope = requireTenantScope(tenantId)
    await db
      .update(relations)
      .set({ sortOrder, updatedAt: new Date().toISOString() })
      .where(
        and(
          eq(relations.sourceEntryId, sourceEntryId),
          eq(relations.targetEntryId, targetEntryId),
          eq(relations.fieldName, fieldName),
          eq(relations.tenantId, tenantScope)
        )
      )
  },

  async unlinkByEntries(
    db: Database,
    sourceEntryId: string,
    targetEntryId: string,
    fieldName: string,
    tenantId?: string
  ): Promise<boolean> {
    const conditions = [
      eq(relations.sourceEntryId, sourceEntryId),
      eq(relations.targetEntryId, targetEntryId),
      eq(relations.fieldName, fieldName),
    ]
    conditions.push(eq(relations.tenantId, requireTenantScope(tenantId)))
    const rows = await db
      .delete(relations)
      .where(and(...conditions))
      .returning({ id: relations.id })
    return rows.length > 0
  },

  async findBySourceEntry(
    db: Database,
    sourceEntryId: string,
    fieldName?: string,
    tenantId?: string
  ): Promise<RelationRow[]> {
    const conditions = [eq(relations.sourceEntryId, sourceEntryId)]
    if (fieldName) {
      conditions.push(eq(relations.fieldName, fieldName))
    }
    conditions.push(eq(relations.tenantId, requireTenantScope(tenantId)))
    return db
      .select()
      .from(relations)
      .where(and(...conditions))
      .orderBy(relations.sortOrder, relations.id)
      .limit(100)
  },

  async findBySourceEntries(
    db: Database,
    sourceEntryIds: string[],
    fieldNames?: string[],
    tenantId?: string,
    // R7 P1 (MAIN reserve parity): overall row bound applied DURING the
    // fetch (resolver passes its remaining populate allowance).
    rowLimit?: number,
    // R26 P1 (MAIN parity): per-source row-cap observer — cap+1 sentinel
    // per source turns silent overflow into a reported signal.
    onRowCap?: RelationRowCapObserver
  ): Promise<PopulateRelation[]> {
    const tenantScope = requireTenantScope(tenantId)
    if (sourceEntryIds.length === 0) return []
    const cappedIds = [...new Set(sourceEntryIds)].slice(0, RELATION_SOURCE_MAX_IDS)
    if (cappedIds.length === 0) return []
    const overallLimit =
      rowLimit !== undefined ? Math.max(0, Math.floor(rowLimit) || 0) : Number.POSITIVE_INFINITY
    if (overallLimit === 0) return []
    // Per-source cap+1 queries (MAIN parity): a chunk-shared SQL LIMIT let
    // one fat source consume the whole chunk window and starve siblings.
    const querySource = async (
      sourceEntryId: string
    ): Promise<{ rows: PopulateRelation[]; overflowed: boolean }> => {
      // R26: chunk oversized fieldName lists — source+tenant+100 fields
      // exceeds the D1 100-bind ceiling in a single query.
      const fieldChunks: Array<string[] | undefined> =
        fieldNames && fieldNames.length > 80
          ? Array.from({ length: Math.ceil(fieldNames.length / 80) }, (_, i) =>
              fieldNames.slice(i * 80, i * 80 + 80)
            )
          : [fieldNames]
      const merged: PopulateRelation[] = []
      for (const chunkFields of fieldChunks) {
        const conditions = [eq(relations.sourceEntryId, sourceEntryId)]
        if (chunkFields && chunkFields.length > 0) {
          conditions.push(inArray(relations.fieldName, chunkFields))
        }
        conditions.push(eq(relations.tenantId, tenantScope))
        const rows = await db
          .select(populateColumns)
          .from(relations)
          .where(and(...conditions))
          .orderBy(relations.sortOrder, relations.id)
          .limit(RELATION_ROWS_MAX_PER_SOURCE + 1)
        merged.push(...rows)
      }
      // R27 P2: merge ALL field chunks, then sort by repository order and
      // cap — breaking at the first chunk's rows starved later fields when
      // the first chunk alone exceeded the per-source cap.
      merged.sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      const rows = merged
      if (rows.length > RELATION_ROWS_MAX_PER_SOURCE) {
        return { rows: rows.slice(0, RELATION_ROWS_MAX_PER_SOURCE), overflowed: true }
      }
      return { rows, overflowed: false }
    }
    const CONCURRENCY = 8
    const results: PopulateRelation[] = []
    let sourcesAtRowCap = 0
    // R27 P1: sources cut by the overall limit (mid-source rows left behind
    // or whole sources never read) must surface as truncation, not a clean
    // short payload.
    let overallLimitCut = 0
    for (let i = 0; i < cappedIds.length; i += CONCURRENCY) {
      if (results.length >= overallLimit) {
        overallLimitCut += cappedIds.length - i
        break
      }
      const chunk = cappedIds.slice(i, i + CONCURRENCY)
      const outcomes = await Promise.all(chunk.map(querySource))
      for (const outcome of outcomes) {
        if (outcome.overflowed) sourcesAtRowCap++
        let cutThisSource = false
        for (const row of outcome.rows) {
          if (results.length >= overallLimit) {
            cutThisSource = true
            break
          }
          results.push(row)
        }
        if (cutThisSource) overallLimitCut++
      }
    }
    if (onRowCap) {
      if (sourcesAtRowCap > 0) {
        onRowCap({ sourcesAtRowCap, maxRowsPerSource: RELATION_ROWS_MAX_PER_SOURCE })
      }
      if (overallLimitCut > 0) {
        onRowCap({
          sourcesAtRowCap: overallLimitCut,
          maxRowsPerSource: RELATION_ROWS_MAX_PER_SOURCE,
          overallLimitCut: true,
        })
      }
    }
    return results
  },

  /**
   * R5 P2 #29: align every row of one field to a new relationType after a
   * collection field retype (schema evolution cascade). Always tenant-scoped.
   */
  async setFieldRelationType(
    db: Database,
    sourceCollectionId: string,
    fieldName: string,
    relationType: string,
    tenantId?: string
  ): Promise<number> {
    const tenantScope = requireTenantScope(tenantId)
    const rows = await db
      .update(relations)
      .set({ relationType })
      .where(
        and(
          eq(relations.sourceCollectionId, sourceCollectionId),
          eq(relations.fieldName, fieldName),
          eq(relations.tenantId, tenantScope)
        )
      )
      .returning({ id: relations.id })
    return rows.length
  },

  /**
   * R5 P2 #29: prune a field to at most one row per source entry (keeping
   * the lowest sortOrder, then earliest createdAt/id) before its rows are
   * retyped to 'one-to-one' — the partial unique index on
   * (sourceEntryId, fieldName) for one-to-one rows would otherwise reject
   * the retype. Chunked deletes; always tenant-scoped.
   */
  async pruneFieldToOnePerSource(
    db: Database,
    sourceCollectionId: string,
    fieldName: string,
    tenantId?: string
  ): Promise<number> {
    const tenantScope = requireTenantScope(tenantId)
    const rows = await db
      .select({
        id: relations.id,
        sourceEntryId: relations.sourceEntryId,
        sortOrder: relations.sortOrder,
        createdAt: relations.createdAt,
      })
      .from(relations)
      .where(
        and(
          eq(relations.sourceCollectionId, sourceCollectionId),
          eq(relations.fieldName, fieldName),
          eq(relations.tenantId, tenantScope)
        )
      )
      .orderBy(relations.sortOrder, relations.createdAt, relations.id)
      .all()
    const seen = new Set<string>()
    const excess: string[] = []
    for (const row of rows) {
      if (seen.has(row.sourceEntryId)) excess.push(row.id)
      else seen.add(row.sourceEntryId)
    }
    let deleted = 0
    for (let i = 0; i < excess.length; i += 100) {
      const chunk = excess.slice(i, i + 100)
      const removed = await db
        .delete(relations)
        .where(and(inArray(relations.id, chunk), eq(relations.tenantId, tenantScope)))
        .returning({ id: relations.id })
      deleted += removed.length
    }
    return deleted
  },

  async findByTargetEntry(
    db: Database,
    targetEntryId: string,
    tenantId?: string
  ): Promise<RelationRow[]> {
    const conditions = [eq(relations.targetEntryId, targetEntryId)]
    conditions.push(eq(relations.tenantId, requireTenantScope(tenantId)))
    // R27 P3 (MAIN parity): deterministic window — orderBy(sortOrder, id)
    // matching findBySourceEntryAndField below.
    return db
      .select()
      .from(relations)
      .where(and(...conditions))
      .orderBy(relations.sortOrder, relations.id)
      .limit(100)
  },

  async findBySourceEntryAndField(
    db: Database,
    sourceEntryId: string,
    fieldName: string,
    tenantId?: string
  ): Promise<RelationRow[]> {
    const conditions = [
      eq(relations.sourceEntryId, sourceEntryId),
      eq(relations.fieldName, fieldName),
    ]
    conditions.push(eq(relations.tenantId, requireTenantScope(tenantId)))
    return db
      .select()
      .from(relations)
      .where(and(...conditions))
      .orderBy(relations.sortOrder, relations.id)
      .limit(100)
  },

  async countBySourceEntryAndField(
    db: Database,
    sourceEntryId: string,
    fieldName: string,
    tenantId?: string
  ): Promise<number> {
    const conditions = [
      eq(relations.sourceEntryId, sourceEntryId),
      eq(relations.fieldName, fieldName),
    ]
    conditions.push(eq(relations.tenantId, requireTenantScope(tenantId)))
    const result = await db
      .select({ count: sql<number>`count(*)` })
      .from(relations)
      .where(and(...conditions))
    return result[0]?.count ?? 0
  },
}
