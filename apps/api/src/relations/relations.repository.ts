import { and, eq, inArray, sql } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { relations } from '@/database/schema/relations.schema'

export type RelationRow = typeof relations.$inferSelect

type RelationInsert = typeof relations.$inferInsert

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
  ): Promise<RelationRow[]> {
    if (sourceEntryIds.length === 0) return []
    const cappedIds = [...new Set(sourceEntryIds)].slice(0, 100)
    if (cappedIds.length === 0) return []
    const conditions = [inArray(relations.sourceEntryId, cappedIds)]
    if (fieldNames && fieldNames.length > 0) {
      conditions.push(inArray(relations.fieldName, fieldNames))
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
