import { and, eq, gt, inArray, like, or, desc, sql } from 'drizzle-orm'
import { logger } from '@/observability/logger'
import type { Database } from '@/database/db'
import { collections, entries, entryVersions, relations } from '@/database/schema'

export type CollectionRow = typeof collections.$inferSelect

type CollectionInsert = typeof collections.$inferInsert

function resolveTenantScope(tenantId?: string): string {
  return tenantId ?? 'global'
}

export const collectionsRepository = {
  /** R13 P2 (MAIN parity): capped read that reports truncation so snapshot
   * writers can refuse to persist a partial payload as the latest. */
  async findAllWithTruncation(
    db: Database,
    tenantId?: string,
    limit = 100
  ): Promise<{ rows: CollectionRow[]; truncated: boolean }> {
    const tenantScope = resolveTenantScope(tenantId)
    const capped = Number.isFinite(limit) ? Math.min(1000, Math.max(1, Math.floor(limit))) : 100
    const rows = await db
      .select()
      .from(collections)
      .where(eq(collections.tenantId, tenantScope))
      .orderBy(desc(collections.createdAt), desc(collections.id))
      .limit(capped + 1)
      .all()
    return { rows: rows.slice(0, capped), truncated: rows.length > capped }
  },

  /** R11 P1-5 (MAIN/SAAS parity): page entry ids of a collection (delete tombstones + vector teardown). */
  async findEntryIds(
    db: Database,
    collectionId: string,
    limit: number,
    afterId?: string
  ): Promise<string[]> {
    if (limit <= 0) return []
    const condition = afterId
      ? and(eq(entries.collectionId, collectionId), gt(entries.id, afterId))
      : eq(entries.collectionId, collectionId)
    const rows = await db
      .select({ id: entries.id })
      .from(entries)
      .where(condition)
      .orderBy(entries.id)
      .limit(limit)
      .all()
    return rows.map((row) => row.id)
  },

  async findAll(db: Database, tenantId?: string): Promise<CollectionRow[]> {
    const tenantScope = resolveTenantScope(tenantId)
    return db
      .select()
      .from(collections)
      .where(eq(collections.tenantId, tenantScope))
      // R36 AC: deterministic survivor set for the 100 cap (MAIN parity).
      .orderBy(desc(collections.createdAt), desc(collections.id))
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
    const escapedPrefix = slugPrefix.replace(/[%_\\]/g, (char) => `\\${char}`)
    const pattern = `${escapedPrefix}%`
    const tenantScope = resolveTenantScope(tenantId)
    // R34 P3 (C1): ESCAPE clause so backslash-escaped %/_ match literally
    // (bare LIKE has no escape char; MAIN parity).
    const condition = and(
      eq(collections.tenantId, tenantScope),
      sql`${collections.slug} LIKE ${pattern} ESCAPE '\\'`
    )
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
    tenantId?: string,
    // R16 P22 (MAIN parity): compare-and-swap on updatedAt when supplied.
    expectedUpdatedAt?: string
  ): Promise<CollectionRow | undefined> {
    const tenantScope = resolveTenantScope(tenantId)
    const condition = and(
      eq(collections.id, id),
      eq(collections.tenantId, tenantScope),
      ...(expectedUpdatedAt !== undefined ? [eq(collections.updatedAt, expectedUpdatedAt)] : [])
    )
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
