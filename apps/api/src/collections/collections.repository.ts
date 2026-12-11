import { and, desc, eq, gt, inArray, sql } from 'drizzle-orm'
import { logger } from '@/observability/logger'
import type { Database } from '@/database/db'
import { collections, entries } from '@/database/schema'

/** Row type inferred from the collections table. */
export type CollectionRow = typeof collections.$inferSelect

/** Insert type inferred from the collections table. */
export type CollectionInsert = typeof collections.$inferInsert

/**
 * Fail-closed tenant scope: an undefined/empty tenantId throws instead of
 * silently reading the 'global' scope. Global callers pass 'global' explicitly.
 */
function resolveTenantScope(tenantId?: string): string {
  if (!tenantId) {
    throw new Error('Tenant scope is required: pass an explicit tenantId (or "global")')
  }
  return tenantId
}

/**
 * Data access layer for the collections table.
 *
 * Every method receives a Drizzle DB instance as its first argument
 * (dependency injection) so callers can pass in the request-scoped
 * database connection created from the D1 binding.
 */
export const COLLECTIONS_BATCH_MAX_IDS = 1000

export const collectionsRepository = {
  /**
   * List all collections ordered by creation date (newest first).
   *
   * The 100-row cap is a hard ceiling with NO truncation signal in this
   * shape — callers that must not silently lose collections (schema
   * snapshots, cache warming, MCP) use `findAllWithTruncation` instead.
   * The ORDER BY is load-bearing: without it the surviving 100 of >100
   * rows are nondeterministic between calls (W5-03 P2).
   */
  async findAll(db: Database, tenantId?: string): Promise<CollectionRow[]> {
    const tenantScope = resolveTenantScope(tenantId)
    return db
      .select()
      .from(collections)
      .where(eq(collections.tenantId, tenantScope))
      .orderBy(desc(collections.createdAt), desc(collections.id))
      .limit(100)
      .all()
  },

  /**
   * `findAll` variant that PROVES truncation with a limit+1 sentinel row:
   * reads one extra row and drops it, so `truncated` is observed fact, not
   * inferred from `rows.length === limit` at an exact-fit boundary.
   */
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

  /** Find a single collection by its primary key. */
  async findById(db: Database, id: string, tenantId?: string): Promise<CollectionRow | undefined> {
    const tenantScope = resolveTenantScope(tenantId)
    const condition = and(eq(collections.id, id), eq(collections.tenantId, tenantScope))
    const rows = await db.select().from(collections).where(condition).limit(1)
    return rows[0]
  },

  /** Find a single collection by its unique slug. */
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

  /** Find existing slugs matching a base slug prefix. */
  async findSlugsByPrefix(db: Database, slugPrefix: string, tenantId?: string): Promise<string[]> {
    const escapedPrefix = slugPrefix.replace(/[%_\\]/g, (char) => `\\${char}`)
    const pattern = `${escapedPrefix}%`
    const tenantScope = resolveTenantScope(tenantId)
    // ESCAPE '\' is required so backslash-escaped %/_ match literally.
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

  /** Find multiple collections by ID in a single query (batch loader for N+1 avoidance). */
  async findByIds(db: Database, ids: string[], tenantId?: string): Promise<CollectionRow[]> {
    const uniqueIds = [...new Set(ids)]
    // Hard cap (W5-03 P3): chunking made the call unbounded — a future caller
    // with a large id set would fan out into unbounded sequential queries
    // and accumulate every row in memory. Legit callers hold <=100 ids.
    if (uniqueIds.length > COLLECTIONS_BATCH_MAX_IDS) {
      throw new Error(`Maximum ${COLLECTIONS_BATCH_MAX_IDS} IDs per batch request`)
    }
    if (uniqueIds.length === 0) return []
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

  /** Insert a new collection row. */
  async create(db: Database, data: CollectionInsert): Promise<CollectionRow> {
    const rows = await db.insert(collections).values(data).returning()
    const created = rows[0]
    if (!created) {
      throw new Error('Failed to create collection')
    }
    return created
  },

  /** Update an existing collection by ID. Returns the updated row or undefined if not found. */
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

  /**
   * Entry ids owned by a collection, capped at `limit`.
   *
   * Exists for the delete path only: `entries.collectionId` is declared
   * `ON DELETE CASCADE` (drizzle/migrations/0001_stiff_ultimatum.sql:23) and D1
   * enforces foreign keys, so the rows are physically gone the instant the
   * collection row is deleted. Anything that has to describe those entries — the
   * sync tombstones `collections.service.deleteById` writes — therefore has to
   * read them first, exactly like the collection row itself.
   *
   * Deliberately NOT tenant-scoped, and that is not a tenancy hole: `collectionId`
   * is the owner's primary key, so this can only return rows belonging to that one
   * collection. The caller has already confined the collection itself to a tenant
   * (the guarded `deleteById` below), which is what makes the delete legal. Adding
   * `resolveTenantScope` here would only make the read throw on the no-tenant
   * branch that `deleteById` already rejects one statement later.
   *
   * The `LIMIT` is the point, not an optimization: it keeps both the result set
   * and the caller's follow-up write count bounded regardless of how large the
   * collection grew. Callers ask for `cap + 1` and treat the extra row as "there
   * were more" without paying for a second COUNT.
   */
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

  /** Delete a collection by ID. Returns true if a row was deleted. */
  async deleteById(db: Database, id: string, tenantId?: string): Promise<boolean> {
    const tenantScope = resolveTenantScope(tenantId)
    const condition = and(eq(collections.id, id), eq(collections.tenantId, tenantScope))
    const rows = await db
      .delete(collections)
      .where(condition)
      .returning({ id: collections.id })
    return rows.length > 0
  },
}
