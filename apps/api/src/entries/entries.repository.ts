import { and, desc, eq, gt, inArray, isNotNull, isNull, lt, lte, or, sql } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { publicEntryStatuses } from '@/shared/schemas/entry'
import { clampCount, clampPage, clampPerPage, MAX_PAGE_WINDOW } from '@/shared/utils/pagination'
import { collections, entries, entryVersions } from '@/database/schema'

/** Row type inferred from the entries table. */
export type EntryRow = typeof entries.$inferSelect

/**
 * Maximum ids `findByIds` accepts in one call. Callers that legitimately hold
 * more ids (relation targets for a page) must chunk by this value — the
 * repository rejects and truncates above it, so a single oversized list would
 * otherwise throw or silently drop rows.
 */
export const ENTRY_BATCH_MAX_IDS = 100

/** Insert type inferred from the entries table. */
export type EntryInsert = typeof entries.$inferInsert

/** Row type inferred from the entry_versions table. */
export type EntryVersionRow = typeof entryVersions.$inferSelect

/** Insert type inferred from the entry_versions table. */
export type EntryVersionInsert = typeof entryVersions.$inferInsert

/** Filters for listing entries. */
export interface EntryFilters {
  collectionId?: string
  collectionSlug?: string
  tenantId?: string
  status?: string
  page?: number
  perPage?: number
  extraConditions?: SQL[]
  orderByClause?: SQL
  skipCount?: boolean
}

/** Filters for listing publicly visible entries at request time. */
export interface PublicVisibilityFilters {
  collectionId: string
  page?: number
  perPage?: number
  now?: string
  extraConditions?: SQL[]
  orderByClause?: SQL
  skipCount?: boolean
}

// Implementation lives in ./visibility (shared with the RAG fallback);
// re-exported here for existing importers.
import { buildPublicVisibilityConditions } from './visibility'
export { buildPublicVisibilityConditions }

/**
 * Fail-closed tenant scope: an undefined/empty tenantId is a programming
 * error, never an implicit 'global' read. Callers that legitimately operate
 * on the global scope must pass 'global' explicitly.
 */
function resolveTenantScope(tenantId?: string): string {
  if (!tenantId) {
    throw new Error('Tenant scope is required: pass an explicit tenantId (or "global")')
  }
  return tenantId
}

/**
 * Data access layer for the entries and entry_versions tables.
 *
 * Every method receives a Drizzle DB instance as its first argument
 * (dependency injection) so callers can pass in the request-scoped
 * database connection created from the D1 binding.
 */
export const entriesRepository = {
  /** One bounded search pool. The parent join enforces scope even on legacy NULL tenant_id rows. */
  async findRagCandidates(db: Database, filters: { tenantId: string; collectionSlug?: string }) {
    const rows = await db
      .select({
        id: entries.id,
        slug: entries.slug,
        status: entries.status,
        publishAt: entries.publishAt,
        unpublishAt: entries.unpublishAt,
        data: entries.data,
        collectionSlug: collections.slug,
      })
      .from(entries)
      .innerJoin(collections, eq(entries.collectionId, collections.id))
      .where(and(
        eq(collections.tenantId, resolveTenantScope(filters.tenantId)),
        filters.collectionSlug ? eq(collections.slug, filters.collectionSlug) : undefined,
        eq(entries.status, 'published'),
        ...buildPublicVisibilityConditions(new Date().toISOString()),
      ))
      .orderBy(desc(entries.createdAt))
      .limit(500)
    return { rows }
  },

  /**
   * Most recently updated published entries across tenants (id + owning
   * tenant from the collections join). Feeds the RAG reindex sweep: rows
   * whose deferred indexing failed transiently are retried here instead
   * of staying unsearchable until republish.
   */
  async findRecentlyPublished(db: Database, limit = 25) {
    const boundedLimit = Math.min(100, Math.max(1, Math.trunc(limit) || 25))
    const rows = await db
      .select({ id: entries.id, tenantId: collections.tenantId })
      .from(entries)
      .innerJoin(collections, eq(entries.collectionId, collections.id))
      .where(eq(entries.status, 'published'))
      .orderBy(desc(entries.updatedAt))
      .limit(boundedLimit)
    return rows.map((row) => ({ id: row.id, tenantId: row.tenantId ?? 'global' }))
  },

  /** List entries with optional filtering and pagination. */
  async findAll(
    db: Database,
    filters: EntryFilters = {}
  ): Promise<{ rows: EntryRow[]; total: number }> {
    const {
      collectionId,
      status,
      tenantId,
      page = 1,
      perPage = 20,
      extraConditions = [],
      orderByClause,
    } = filters
    const safePerPage = clampPerPage(perPage, 20, 100)
    const safePage = clampPage(page, safePerPage)
    // Always tenant-scope admin reads. A missing tenantId throws (fail-closed);
    // global callers must pass 'global' explicitly.
    const tenantScope = resolveTenantScope(tenantId)
    const conditions = [eq(collections.tenantId, tenantScope)]

    if (collectionId) {
      conditions.push(eq(entries.collectionId, collectionId))
    }
    if (status) {
      conditions.push(eq(entries.status, status))
    }

    // Add extra conditions from query filters
    conditions.push(...extraConditions)

    const where = and(...conditions)
    const offset = (safePage - 1) * safePerPage

    const runRows = async (): Promise<EntryRow[]> => {
      const baseQuery = db
        .select({ entry: entries })
        .from(entries)
        .innerJoin(collections, eq(collections.id, entries.collectionId))
        .where(where)
      const orderedQuery = orderByClause
        ? baseQuery.orderBy(orderByClause)
        : baseQuery.orderBy(desc(entries.createdAt))
      return (await orderedQuery.limit(safePerPage).offset(offset)).map(
        (row) => (row as unknown as { entry: EntryRow }).entry
      )
    }

    // Count + rows in parallel (count skipped when caller sets skipCount).
    const [countRows, rows] = await Promise.all([
      filters.skipCount
        ? Promise.resolve(null)
        : db
            .select({ count: sql<number>`count(*)` })
            .from(entries)
            .innerJoin(collections, eq(collections.id, entries.collectionId))
            .where(where),
      runRows(),
    ])
    const total = filters.skipCount ? -1 : (countRows?.[0]?.count ?? 0)

    return { rows, total }
  },

  /** List entries that are publicly visible at the provided time (or now). */
  async findVisibleByCollection(
    db: Database,
    filters: PublicVisibilityFilters
  ): Promise<{ rows: EntryRow[]; total: number }> {
    const {
      collectionId,
      page = 1,
      perPage = 20,
      now = new Date().toISOString(),
      extraConditions = [],
      orderByClause,
    } = filters

    const safePerPage = clampPerPage(perPage, 20, 100)
    const safePage = clampPage(page, safePerPage)

    const baseConditions = [
      eq(entries.collectionId, collectionId),
      ...buildPublicVisibilityConditions(now),
    ]

    const where = and(...baseConditions, ...extraConditions)
    const offset = (safePage - 1) * safePerPage

    const runRows = async (): Promise<EntryRow[]> => {
      const query = db
        .select()
        .from(entries)
        .where(where)
        .limit(safePerPage)
        .offset(offset)
      return orderByClause
        ? await query.orderBy(orderByClause)
        : await query.orderBy(desc(entries.createdAt))
    }

    const [countResult, rows] = await Promise.all([
      filters.skipCount
        ? Promise.resolve(null)
        : db.select({ count: sql<number>`count(*)` }).from(entries).where(where),
      runRows(),
    ])
    const total = filters.skipCount ? -1 : (countResult?.[0]?.count ?? 0)

    return { rows, total }
  },

  /** Find a single entry by its primary key. */
  async findById(db: Database, id: string, tenantId?: string): Promise<EntryRow | undefined> {
    const tenantScope = resolveTenantScope(tenantId)
    const rows = await db
      .select({ entry: entries })
      .from(entries)
      .innerJoin(collections, eq(collections.id, entries.collectionId))
      .where(and(eq(entries.id, id), eq(collections.tenantId, tenantScope)))
      .limit(1)
    return rows[0]?.entry
  },

  /** Find an entry by collection ID and slug. */
  async findByCollectionAndSlug(
    db: Database,
    collectionId: string,
    slug: string,
    tenantId?: string
  ): Promise<EntryRow | undefined> {
    const tenantScope = resolveTenantScope(tenantId)
    const rows = await db
      .select({ entry: entries })
      .from(entries)
      .innerJoin(collections, eq(collections.id, entries.collectionId))
      .where(
        and(
          eq(entries.collectionId, collectionId),
          eq(entries.slug, slug),
          eq(collections.tenantId, tenantScope)
        )
      )
      .limit(1)
    return rows[0]?.entry
  },

  /** Find multiple entries by ID using a single query, scoped to a tenant. */
  async findByIds(db: Database, ids: string[], tenantId?: string): Promise<EntryRow[]> {
    const uniqueIds = [...new Set(ids)]
    if (uniqueIds.length === 0) {
      return []
    }
    // Cap one batch to keep the IN list bounded; internal read paths with more
    // ids must chunk through ENTRY_BATCH_MAX_IDS rather than trip this throw.
    if (uniqueIds.length > ENTRY_BATCH_MAX_IDS) {
      throw new Error(`Maximum ${ENTRY_BATCH_MAX_IDS} IDs per batch request`)
    }
    // Always tenant-scope batch reads. A missing tenantId throws (fail-closed);
    // global callers must pass 'global' explicitly.
    const tenantScope = resolveTenantScope(tenantId)
    const rows = await db
      .select({ entry: entries })
      .from(entries)
      .innerJoin(collections, eq(entries.collectionId, collections.id))
      .where(and(inArray(entries.id, uniqueIds), eq(collections.tenantId, tenantScope)))
      .limit(ENTRY_BATCH_MAX_IDS)
    return rows.map((r) => r.entry)
  },

  /** Insert a new entry row. */
  async create(db: Database, data: EntryInsert): Promise<EntryRow> {
    const rows = await db.insert(entries).values(data).returning()
    const row = rows[0]
    if (!row) {
      throw new Error('Failed to create entry: insert returned no rows')
    }
    return row
  },

  /** Update an existing entry by ID. Returns the updated row or undefined if not found. */
  async update(
    db: Database,
    id: string,
    data: Partial<Omit<EntryInsert, 'id'>>,
    tenantId?: string,
    expectedStatus?: string
  ): Promise<EntryRow | undefined> {
    // Single-statement tenant-scoped update (no read-then-write round-trip).
    // Fail-closed: a missing tenantId throws instead of an unscoped write.
    const tenantScope = resolveTenantScope(tenantId)
    const rows = await db
      .update(entries)
      .set(data)
      .where(
        and(
          eq(entries.id, id),
          ...(expectedStatus !== undefined ? [eq(entries.status, expectedStatus)] : []),
          sql`EXISTS (SELECT 1 FROM ${collections} WHERE ${collections.id} = ${entries.collectionId} AND ${collections.tenantId} = ${tenantScope})`
        )
      )
      .returning()
    return rows[0]
  },

  /**
   * Compare-and-swap update by entry id and expected version.
   * Returns undefined when no row matches (deleted or version conflict).
   */
  async updateWithVersion(
    db: Database,
    id: string,
    expectedVersion: number,
    data: Partial<Omit<EntryInsert, 'id'>>,
    tenantId?: string,
    expectedStatus?: string
  ): Promise<EntryRow | undefined> {
    const tenantScope = resolveTenantScope(tenantId)
    const rows = await db
      .update(entries)
      .set(data)
      .where(
        and(
          eq(entries.id, id),
          eq(entries.version, expectedVersion),
          ...(expectedStatus !== undefined ? [eq(entries.status, expectedStatus)] : []),
          sql`EXISTS (SELECT 1 FROM ${collections} WHERE ${collections.id} = ${entries.collectionId} AND ${collections.tenantId} = ${tenantScope})`
        )
      )
      .returning()
    return rows[0]
  },

  /** Delete an entry by ID. Returns true if a row was deleted. */
  async deleteById(db: Database, id: string, tenantId?: string): Promise<boolean> {
    const tenantScope = resolveTenantScope(tenantId)
    const rows = await db
      .delete(entries)
      .where(
        and(
          eq(entries.id, id),
          sql`EXISTS (SELECT 1 FROM ${collections} WHERE ${collections.id} = ${entries.collectionId} AND ${collections.tenantId} = ${tenantScope})`
        )
      )
      .returning({ id: entries.id })
    return rows.length > 0
  },

  /** Create a version snapshot in the entry_versions table. */
  async createVersion(db: Database, data: EntryVersionInsert): Promise<EntryVersionRow> {
    const rows = await db.insert(entryVersions).values(data).returning()
    const row = rows[0]
    if (!row) {
      throw new Error('Failed to create entry version: insert returned no rows')
    }
    return row
  },

  /** List version history for an entry. */
  async findVersions(
    db: Database,
    entryId: string,
    options: { limit?: number; offset?: number } = {}
  ): Promise<EntryVersionRow[]> {
    const limit = clampCount(options.limit, 50, 100)
    // Offset is floored/non-negative AND ceiling-bounded by the shared
    // page window (W4-03): a hostile offset must not force a deep scan.
    const offset = Math.min(
      MAX_PAGE_WINDOW,
      Math.max(0, Number.isFinite(options.offset) ? Math.floor(options.offset as number) : 0)
    )
    return db
      .select()
      .from(entryVersions)
      .where(eq(entryVersions.entryId, entryId))
      .orderBy(desc(entryVersions.version))
      .limit(limit)
      .offset(offset)
  },

  /**
   * List version metadata (excluding `data` JSON payloads) for retention pruning.
   * `beforeVersion` is the keyset cursor for retention's scan loop: rows with
   * `version < beforeVersion`, newest first. Undefined reads the newest page.
   */
  async findVersionMetadata(
    db: Database,
    entryId: string,
    options: { limit?: number; beforeVersion?: number } = {}
  ): Promise<Array<Pick<EntryVersionRow, 'id' | 'entryId' | 'version' | 'createdBy' | 'createdAt'>>> {
    const limit = clampCount(options.limit, 200, 500)
    const conditions = [eq(entryVersions.entryId, entryId)]
    if (options.beforeVersion !== undefined) {
      conditions.push(lt(entryVersions.version, options.beforeVersion))
    }
    return db
      .select({
        id: entryVersions.id,
        entryId: entryVersions.entryId,
        version: entryVersions.version,
        createdBy: entryVersions.createdBy,
        createdAt: entryVersions.createdAt,
      })
      .from(entryVersions)
      .where(and(...conditions))
      .orderBy(desc(entryVersions.version))
      .limit(limit)
  },

  /** Find existing entry slugs with a prefix (single LIKE query; suffix resolved in memory). */
  async findSlugsByPrefix(
    db: Database,
    collectionId: string,
    slugPrefix: string,
    tenantId?: string
  ): Promise<string[]> {
    const escaped = slugPrefix.replace(/[%_\\]/g, (c) => `\\${c}`)
    const tenantScope = resolveTenantScope(tenantId)
    // ESCAPE '\' is required: without it SQLite treats % and _ as wildcards
    // even when backslash-prefixed, so escaped prefixes would over-match.
    const conds = [
      eq(entries.collectionId, collectionId),
      sql`${entries.slug} LIKE ${`${escaped}%`} ESCAPE '\\'`,
    ]
    const rows = await db
      .select({ slug: entries.slug })
      .from(entries)
      .innerJoin(collections, eq(collections.id, entries.collectionId))
      .where(and(...conds, eq(collections.tenantId, tenantScope)))
      .limit(100)
    return rows.map((r) => r.slug)
  },

  /** Find a specific version by its version ID. */
  async findVersionById(db: Database, versionId: string): Promise<EntryVersionRow | undefined> {
    const rows = await db
      .select()
      .from(entryVersions)
      .where(eq(entryVersions.id, versionId))
      .limit(1)
    return rows[0]
  },
}
