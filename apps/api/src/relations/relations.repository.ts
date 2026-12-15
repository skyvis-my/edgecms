import { and, eq, inArray, sql } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { relations } from '@/database/schema/relations.schema'

export type RelationRow = typeof relations.$inferSelect

const populateColumns = {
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

export const relationsRepository = {
  async link(db: Database, data: RelationInsert): Promise<RelationRow> {
    const rows = await db.insert(relations).values(data).returning()
    if (!rows[0]) {
      throw new Error('Failed to create relation')
    }
    return rows[0]
  },

  async unlink(db: Database, id: string, tenantId?: string): Promise<boolean> {
    const conditions = [eq(relations.id, id)]
    if (tenantId) {
      conditions.push(eq(relations.tenantId, tenantId))
    }
    const rows = await db
      .delete(relations)
      .where(and(...conditions))
      .returning({ id: relations.id })
    return rows.length > 0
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
    if (tenantId) {
      conditions.push(eq(relations.tenantId, tenantId))
    }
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
    if (tenantId) {
      conditions.push(eq(relations.tenantId, tenantId))
    }
    return db
      .select()
      .from(relations)
      .where(and(...conditions))
      .orderBy(relations.sortOrder)
      .limit(100)
  },

  async findBySourceEntries(
    db: Database,
    sourceEntryIds: string[],
    fieldNames?: string[],
    tenantId?: string
  ): Promise<PopulateRelation[]> {
    if (sourceEntryIds.length === 0) return []
    const uniqueIds = [...new Set(sourceEntryIds)]
    if (uniqueIds.length === 0) return []
    // Chunked by source ids (the old single `.limit(100)` silently truncated
    // the TOTAL across sources: 100 sources x 5 relations returned only the
    // first 100 rows overall). Each chunk is bounded at
    // RELATION_ROWS_MAX_PER_SOURCE rows per source, enforced in JS below.
    const results: PopulateRelation[] = []
    const perSourceCounts = new Map<string, number>()
    for (let i = 0; i < uniqueIds.length; i += RELATION_SOURCE_CHUNK) {
      const chunkIds = uniqueIds.slice(i, i + RELATION_SOURCE_CHUNK)
      const conditions = [inArray(relations.sourceEntryId, chunkIds)]
      if (fieldNames && fieldNames.length > 0) {
        conditions.push(inArray(relations.fieldName, fieldNames))
      }
      if (tenantId) {
        conditions.push(eq(relations.tenantId, tenantId))
      }
      const rows = await db
        .select(populateColumns)
        .from(relations)
        .where(and(...conditions))
        .orderBy(relations.sortOrder)
        .limit(chunkIds.length * RELATION_ROWS_MAX_PER_SOURCE)
      for (const row of rows) {
        const count = perSourceCounts.get(row.sourceEntryId) ?? 0
        if (count >= RELATION_ROWS_MAX_PER_SOURCE) continue
        perSourceCounts.set(row.sourceEntryId, count + 1)
        results.push(row)
      }
    }
    return results
  },

  async findByTargetEntry(
    db: Database,
    targetEntryId: string,
    tenantId?: string
  ): Promise<RelationRow[]> {
    const conditions = [eq(relations.targetEntryId, targetEntryId)]
    if (tenantId) {
      conditions.push(eq(relations.tenantId, tenantId))
    }
    return db.select().from(relations).where(and(...conditions)).limit(100)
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
    if (tenantId) {
      conditions.push(eq(relations.tenantId, tenantId))
    }
    return db
      .select()
      .from(relations)
      .where(and(...conditions))
      .orderBy(relations.sortOrder)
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
    if (tenantId) {
      conditions.push(eq(relations.tenantId, tenantId))
    }
    const result = await db
      .select({ count: sql<number>`count(*)` })
      .from(relations)
      .where(and(...conditions))
    return result[0]?.count ?? 0
  },
}
