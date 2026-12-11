import { and, eq, inArray, like, or } from 'drizzle-orm'
import { logger } from '@/observability/logger'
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
    const uniqueIds = [...new Set(ids)]
    if (uniqueIds.length === 0) return []
    // Ticket 49 (W6-08 P1): scope UNCONDITIONALLY. Omitting tenantId used to
    // skip the predicate entirely, returning rows across every tenant; now an
    // omitted scope resolves to 'global' like every sibling method here.
    const tenantScope = resolveTenantScope(tenantId)
    if (uniqueIds.length > 100) {
      // Chunked instead of silently truncated (W4-03): callers passing
      // >100 ids previously lost every row past the first slice, silently.
      logger.warn('collections_findbyids_chunked', { requested: uniqueIds.length })
    }
    const rows: CollectionRow[] = []
    for (let offset = 0; offset < uniqueIds.length; offset += 100) {
      const chunk = uniqueIds.slice(offset, offset + 100)
      const conditions = [inArray(collections.id, chunk), eq(collections.tenantId, tenantScope)]
      rows.push(...(await db.select().from(collections).where(and(...conditions)).limit(100).all()))
    }
    return rows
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

    // Ticket 6b: children (entries, entry_versions, relations) all carry
    // ON DELETE CASCADE from collections/entries, so one indexed delete
    // removes the whole graph. The previous implementation first loaded
    // EVERY entry id of the collection into memory and issued IN(...)
    // deletes sized by collection cardinality — unbounded memory and
    // statements past D1 bind limits on large collections.
    const rows = await db
      .delete(collections)
      .where(condition)
      .returning({ id: collections.id })
    return rows.length > 0
  },
}
