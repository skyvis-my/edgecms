import { and, eq, inArray, sql } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { relations } from '@/database/schema/relations.schema'

/** Row type inferred from the relations table. */
export type RelationRow = typeof relations.$inferSelect

/** Insert type inferred from the relations table. */
export type RelationInsert = typeof relations.$inferInsert

/** Fail-closed tenant scope for destructive operations: never delete unscoped. */
function requireTenantScope(tenantId?: string): string {
  if (!tenantId) {
    throw new Error('Tenant scope is required: pass an explicit tenantId (or "global")')
  }
  return tenantId
}

/**
 * Data access layer for the relations table.
 *
 * Every method receives a Drizzle DB instance as its first argument
 * (dependency injection) so callers can pass in the request-scoped
 * database connection created from the D1 binding.
 */
export const relationsRepository = {
  /** Create a new relation link. */
  async link(db: Database, data: RelationInsert): Promise<RelationRow> {
    const rows = await db.insert(relations).values(data).returning()
    if (!rows[0]) {
      throw new Error('Failed to create relation')
    }
    return rows[0]
  },

  /** Delete a relation by its primary key, always scoped to a tenant. */
  async unlink(db: Database, id: string, tenantId?: string): Promise<boolean> {
    const tenantScope = requireTenantScope(tenantId)
    const rows = await db
      .delete(relations)
      .where(and(eq(relations.id, id), eq(relations.tenantId, tenantScope)))
      .returning({ id: relations.id })
    return rows.length > 0
  },

  /** Delete a relation by source entry, target entry, and field name, always scoped to a tenant. */
  async unlinkByEntries(
    db: Database,
    sourceEntryId: string,
    targetEntryId: string,
    fieldName: string,
    tenantId?: string
  ): Promise<boolean> {
    const tenantScope = requireTenantScope(tenantId)
    const rows = await db
      .delete(relations)
      .where(
        and(
          eq(relations.sourceEntryId, sourceEntryId),
          eq(relations.targetEntryId, targetEntryId),
          eq(relations.fieldName, fieldName),
          eq(relations.tenantId, tenantScope)
        )
      )
      .returning({ id: relations.id })
    return rows.length > 0
  },

  /** Find all relations where the given entry is the source, optionally filtered by field. */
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

  /**
   * Find all relations where source entry is in the given list of IDs, optionally filtered by field.
   *
   * Queries are partitioned PER SOURCE so a shared LIMIT can never starve
   * later entries: each source gets its own bounded query (100 relations,
   * ordered by sortOrder). Sources are capped at 100 and queries run with
   * bounded concurrency (8), so the total stays bounded at 100 x 100 = 10,000
   * rows max. Results are concatenated in source order; per-source sortOrder
   * is preserved (the resolver groups by source anyway).
   */
  async findBySourceEntries(
    db: Database,
    sourceEntryIds: string[],
    fieldNames?: string[],
    tenantId?: string
  ): Promise<RelationRow[]> {
    if (sourceEntryIds.length === 0) return []
    const cappedIds = [...new Set(sourceEntryIds)].slice(0, 100)
    if (cappedIds.length === 0) return []

    const querySource = (sourceEntryId: string): Promise<RelationRow[]> => {
      const conditions = [eq(relations.sourceEntryId, sourceEntryId)]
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
    }

    const CONCURRENCY = 8
    const results: RelationRow[] = []
    for (let i = 0; i < cappedIds.length; i += CONCURRENCY) {
      const chunk = cappedIds.slice(i, i + CONCURRENCY)
      const rows = await Promise.all(chunk.map(querySource))
      for (const list of rows) results.push(...list)
    }
    return results
  },

  /** Find all relations where the given entry is the target (reverse lookup). */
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

  /** Find relations for a specific source entry and field. */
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

  /** Count relations for a specific source entry and field (for cardinality checks). */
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
