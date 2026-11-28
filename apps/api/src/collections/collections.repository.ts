import { and, eq, inArray, like, or } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { collections, entries, entryVersions, relations } from '@/database/schema'

export type CollectionRow = typeof collections.$inferSelect

type CollectionInsert = typeof collections.$inferInsert

function resolveTenantScope(tenantId?: string): string {
  return tenantId ?? 'global'
}

export const collectionsRepository = {
  async findAll(db: Database, tenantId?: string): Promise<CollectionRow[]> {
    const tenantScope = resolveTenantScope(tenantId)
    return db
      .select()
      .from(collections)
      .where(eq(collections.tenantId, tenantScope))
      .limit(100)
      .all()
  },

  async findById(db: Database, id: string, tenantId?: string): Promise<CollectionRow | undefined> {
    const tenantScope = resolveTenantScope(tenantId)
    const condition = and(eq(collections.id, id), eq(collections.tenantId, tenantScope))
    const rows = await db.select().from(collections).where(condition).limit(1)
    return rows[0]
  },

  async findBySlug(
    db: Database,
    slug: string,
    tenantId?: string
  ): Promise<CollectionRow | undefined> {
    const tenantScope = resolveTenantScope(tenantId)
    const condition = and(eq(collections.slug, slug), eq(collections.tenantId, tenantScope))
    const rows = await db.select().from(collections).where(condition).limit(1)
    return rows[0]
  },

  async findSlugsByPrefix(db: Database, slugPrefix: string, tenantId?: string): Promise<string[]> {
    const escapedPrefix = slugPrefix.replace(/[%_]/g, (char) => `\\${char}`)
    const pattern = `${escapedPrefix}%`
    const tenantScope = resolveTenantScope(tenantId)
    const condition = and(eq(collections.tenantId, tenantScope), like(collections.slug, pattern))
    const rows = await db
      .select({ slug: collections.slug })
      .from(collections)
      .where(condition)
      .limit(100)
    return rows.map((row) => row.slug)
  },

  async findByIds(db: Database, ids: string[], tenantId?: string): Promise<CollectionRow[]> {
    const uniqueIds = [...new Set(ids)].slice(0, 100)
    if (uniqueIds.length === 0) return []
    const { inArray, and } = await import('drizzle-orm')
    const conditions = [inArray(collections.id, uniqueIds)]
    if (tenantId) conditions.push(eq(collections.tenantId, resolveTenantScope(tenantId)))
    return db.select().from(collections).where(and(...conditions)).limit(100).all()
  },

  async create(db: Database, data: CollectionInsert): Promise<CollectionRow> {
    const rows = await db.insert(collections).values(data).returning()
    const created = rows[0]
    if (!created) {
      throw new Error('Failed to create collection')
    }
    return created
  },

  async update(
    db: Database,
    id: string,
    data: Partial<Omit<CollectionInsert, 'id'>>,
    tenantId?: string
  ): Promise<CollectionRow | undefined> {
    const tenantScope = resolveTenantScope(tenantId)
    const condition = and(eq(collections.id, id), eq(collections.tenantId, tenantScope))
    const rows = await db.update(collections).set(data).where(condition).returning()
    return rows[0]
  },

  async deleteById(db: Database, id: string, tenantId?: string): Promise<boolean> {
    const tenantScope = resolveTenantScope(tenantId)
    const condition = and(eq(collections.id, id), eq(collections.tenantId, tenantScope))

    try {
      const entryRows = await db
        .select({ id: entries.id })
        .from(entries)
        .where(eq(entries.collectionId, id))
      const entryIds = entryRows.map((r) => r.id)

      const hasBatch = typeof (db as unknown as { batch?: unknown }).batch === 'function'

      if (entryIds.length > 0) {
        if (hasBatch) {
          const batchOps = [
            db.delete(entryVersions).where(inArray(entryVersions.entryId, entryIds)),
            db.delete(relations).where(or(inArray(relations.sourceEntryId, entryIds), inArray(relations.targetEntryId, entryIds))),
            db.delete(entries).where(eq(entries.collectionId, id)),
            db.delete(collections).where(condition),
          ]
          await (db as unknown as { batch: (ops: unknown[]) => Promise<unknown> }).batch(batchOps)
          return true
        } else {
          await db.delete(entryVersions).where(inArray(entryVersions.entryId, entryIds))
          await db.delete(relations).where(or(inArray(relations.sourceEntryId, entryIds), inArray(relations.targetEntryId, entryIds)))
          await db.delete(entries).where(eq(entries.collectionId, id))
        }
      }
    } catch {
    }

    const rows = await db
      .delete(collections)
      .where(condition)
      .returning({ id: collections.id })
    return rows.length > 0
  },
}
