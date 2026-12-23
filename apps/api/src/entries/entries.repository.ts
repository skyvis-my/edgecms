import { and, asc, desc, eq, gt, inArray, isNull, like, lt, lte, or, sql } from 'drizzle-orm'
import { clampCount, clampPage, clampPerPage, MAX_PAGE_WINDOW } from '@/shared/utils/pagination'
import type { SQL } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { publicEntryStatuses } from '@/shared/schemas/entry'
import { collections, entries, entryVersions } from '@/database/schema'
import { buildPublicVisibilityConditions } from '@/entries/visibility'

export type EntryRow = typeof entries.$inferSelect

type EntryInsert = typeof entries.$inferInsert

export type EntryVersionRow = typeof entryVersions.$inferSelect

type EntryVersionInsert = typeof entryVersions.$inferInsert

export interface EntryFilters {
  collectionId?: string
  collectionSlug?: string
  tenantId?: string
  status?: string
  page?: number
  perPage?: number
  q?: string
  extraConditions?: SQL[]
  orderByClause?: SQL
  skipCount?: boolean
}

interface PublicVisibilityFilters {
  collectionId: string
  page?: number
  perPage?: number
  now?: string
  extraConditions?: SQL[]
  orderByClause?: SQL
  skipCount?: boolean
}

function resolveTenantScope(tenantId?: string): string {
  return tenantId ?? 'global'
}

/** Batch id-list cap shared by handlers and dry-run previews (MAIN parity). */
export const ENTRY_BATCH_MAX_IDS = 100

export const entriesRepository = {
  /** One bounded search pool. Resolve slugs without a second collection query. */
  async findRagCandidates(db: Database, filters: { tenantId: string; collectionSlug?: string; limit: number }) {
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
      // R28 P2 (A22, MAIN parity): fixed 500-row pool — max(limit*3,20)
      // starved fallback ranking to 20-60 candidates.
      .limit(500)
    return { rows }
  },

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
    const tenantScope = resolveTenantScope(tenantId)
    const conditions = [eq(collections.tenantId, tenantScope)]

    if (collectionId) {
      conditions.push(eq(entries.collectionId, collectionId))
    }
    if (status) {
      conditions.push(eq(entries.status, status))
    }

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

  // R33 P2 (#9): MAIN-parity sweep source — most recently updated published
  // entries (id + owning tenant via collections join).
  async findRecentlyPublished(
    db: Database,
    limit = 25,
    cursor?: { updatedAt: string; id: string } | null
  ) {
    const boundedLimit = Math.min(100, Math.max(1, Math.trunc(limit) || 25))
    const selectPage = () =>
      db
        .select({ id: entries.id, tenantId: collections.tenantId, updatedAt: entries.updatedAt })
        .from(entries)
        .innerJoin(collections, eq(entries.collectionId, collections.id))
    // R41 PE-101: cursor omitted keeps the legacy most-recent window; the
    // sweep passes an explicit cursor (null = corpus start) and pages
    // ASCENDING so repeated ticks drain instead of re-processing the
    // newest `limit` rows forever.
    if (cursor === undefined) {
      const rows = await selectPage()
        .where(eq(entries.status, 'published'))
        .orderBy(desc(entries.updatedAt))
        .limit(boundedLimit)
      return rows.map((row) => ({ id: row.id, tenantId: row.tenantId ?? 'global', updatedAt: row.updatedAt }))
    }
    const rows = await selectPage()
      .where(
        and(
          eq(entries.status, 'published'),
          ...(cursor
            ? [
                or(
                  gt(entries.updatedAt, cursor.updatedAt),
                  and(eq(entries.updatedAt, cursor.updatedAt), gt(entries.id, cursor.id))
                ),
              ]
            : [])
        )
      )
      .orderBy(asc(entries.updatedAt), asc(entries.id))
      .limit(boundedLimit)
    return rows.map((row) => ({ id: row.id, tenantId: row.tenantId ?? 'global', updatedAt: row.updatedAt }))
  },

  /**
   * R41 PE-100: one ascending (updatedAt, id) page of published entries
   * (full rows + owning tenant) behind the FTS sweep cursor.
   */
  async findPublishedForSweep(
    db: Database,
    cursor: { updatedAt: string; id: string } | null,
    limit = 25
  ) {
    const boundedLimit = Math.min(100, Math.max(1, Math.trunc(limit) || 25))
    const rows = await db
      .select({ entry: entries, tenantId: collections.tenantId })
      .from(entries)
      .innerJoin(collections, eq(entries.collectionId, collections.id))
      .where(
        and(
          eq(entries.status, 'published'),
          ...(cursor
            ? [
                or(
                  gt(entries.updatedAt, cursor.updatedAt),
                  and(eq(entries.updatedAt, cursor.updatedAt), gt(entries.id, cursor.id))
                ),
              ]
            : [])
        )
      )
      .orderBy(asc(entries.updatedAt), asc(entries.id))
      .limit(boundedLimit)
    return rows.map((row) => ({ ...row.entry, tenantId: row.tenantId ?? 'global' }))
  },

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

  async findByIds(db: Database, ids: string[], tenantId?: string): Promise<EntryRow[]> {
    const uniqueIds = [...new Set(ids)]
    if (uniqueIds.length === 0) {
      return []
    }
    if (uniqueIds.length > 100) {
      throw new Error('Maximum 100 IDs per batch request')
    }
    const tenantScope = resolveTenantScope(tenantId)
    // R30 P2 (A6): chunk at 98 — 100 ids + tenant bind overflowed D1's
    // 100-bind ceiling at exactly 100 ids.
    const rows: Array<{ entry: typeof entries.$inferSelect }> = []
    for (let i = 0; i < uniqueIds.length; i += 98) {
      const chunk = uniqueIds.slice(i, i + 98)
      rows.push(
        ...(await db
          .select({ entry: entries })
          .from(entries)
          .innerJoin(collections, eq(entries.collectionId, collections.id))
          .where(and(inArray(entries.id, chunk), eq(collections.tenantId, tenantScope)))
          .limit(98))
      )
    }
    return rows.map((r) => r.entry)
  },

  async create(db: Database, data: EntryInsert): Promise<EntryRow> {
    const rows = await db.insert(entries).values(data).returning()
    const row = rows[0]
    if (!row) {
      throw new Error('Failed to create entry: insert returned no rows')
    }
    return row
  },

  async update(
    db: Database,
    id: string,
    data: Partial<Omit<EntryInsert, 'id'>>,
    tenantId?: string,
    expectedStatus?: string
  ): Promise<EntryRow | undefined> {
    if (tenantId) {
      const rows = await db
        .update(entries)
        .set(data)
        .where(
          and(
            eq(entries.id, id),
            ...(expectedStatus !== undefined ? [eq(entries.status, expectedStatus)] : []),
            sql`EXISTS (SELECT 1 FROM ${collections} WHERE ${collections.id} = ${entries.collectionId} AND ${collections.tenantId} = ${tenantId})`
          )
        )
        .returning()
      return rows[0]
    }
    const rows = await db
      .update(entries)
      .set(data)
      .where(
        and(eq(entries.id, id), ...(expectedStatus !== undefined ? [eq(entries.status, expectedStatus)] : []))
      )
      .returning()
    return rows[0]
  },

  async updateWithVersion(
    db: Database,
    id: string,
    expectedVersion: number,
    data: Partial<Omit<EntryInsert, 'id'>>,
    tenantId?: string,
    expectedStatus?: string
  ): Promise<EntryRow | undefined> {
    if (tenantId) {
      const rows = await db
        .update(entries)
        .set(data)
        .where(
          and(
            eq(entries.id, id),
            eq(entries.version, expectedVersion),
            ...(expectedStatus !== undefined ? [eq(entries.status, expectedStatus)] : []),
            sql`EXISTS (SELECT 1 FROM ${collections} WHERE ${collections.id} = ${entries.collectionId} AND ${collections.tenantId} = ${tenantId})`
          )
        )
        .returning()
      return rows[0]
    }
    const rows = await db
      .update(entries)
      .set(data)
      .where(
        and(
          eq(entries.id, id),
          eq(entries.version, expectedVersion),
          ...(expectedStatus !== undefined ? [eq(entries.status, expectedStatus)] : [])
        )
      )
      .returning()
    return rows[0]
  },

  async deleteById(db: Database, id: string, tenantId?: string): Promise<boolean> {
    if (tenantId) {
      const rows = await db
        .delete(entries)
        .where(
          and(
            eq(entries.id, id),
            sql`EXISTS (SELECT 1 FROM ${collections} WHERE ${collections.id} = ${entries.collectionId} AND ${collections.tenantId} = ${tenantId})`
          )
        )
        .returning({ id: entries.id })
      return rows.length > 0
    }
    const rows = await db.delete(entries).where(eq(entries.id, id)).returning({ id: entries.id })
    return rows.length > 0
  },

  async createVersion(db: Database, data: EntryVersionInsert): Promise<EntryVersionRow> {
    const rows = await db.insert(entryVersions).values(data).returning()
    const row = rows[0]
    if (!row) {
      throw new Error('Failed to create entry version: insert returned no rows')
    }
    return row
  },

  async findVersions(
    db: Database,
    entryId: string,
    options: { limit?: number; offset?: number } = {}
  ): Promise<EntryVersionRow[]> {
    // NaN-safe bounds (ticket 6a): Math.min/Math.max propagate NaN, and
    // Drizzle omits LIMIT for NaN — a full scan. Offset is window-capped.
    const limit = clampCount(options.limit, 50, 100)
    const offset = Number.isFinite(options.offset)
      ? Math.min(MAX_PAGE_WINDOW, Math.max(0, Math.floor(options.offset as number)))
      : 0
    return db
      .select()
      .from(entryVersions)
      .where(eq(entryVersions.entryId, entryId))
      .orderBy(desc(entryVersions.version))
      .limit(limit)
      .offset(offset)
  },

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

  async findSlugsByPrefix(
    db: Database,
    collectionId: string,
    slugPrefix: string,
    tenantId?: string
  ): Promise<string[]> {
    const escaped = slugPrefix.replace(/[%_\\]/g, (c) => `\\${c}`)
    const conds = [eq(entries.collectionId, collectionId), sql`${entries.slug} LIKE ${`${escaped}%`} ESCAPE '\\'`]
    if (tenantId) {
      const rows = await db
        .select({ slug: entries.slug })
        .from(entries)
        .innerJoin(collections, eq(collections.id, entries.collectionId))
        .where(and(...conds, eq(collections.tenantId, tenantId)))
        .limit(100)
      return rows.map((r) => r.slug)
    }
    const rows = await db
      .select({ slug: entries.slug })
      .from(entries)
      .where(and(...conds))
      .limit(100)
    return rows.map((r) => r.slug)
  },

  async findVersionById(db: Database, versionId: string): Promise<EntryVersionRow | undefined> {
    const rows = await db
      .select()
      .from(entryVersions)
      .where(eq(entryVersions.id, versionId))
      .limit(1)
    return rows[0]
  },
}
