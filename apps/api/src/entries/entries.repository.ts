import { and, desc, eq, gt, inArray, isNull, like, lt, lte, or, sql } from 'drizzle-orm'
import { clampCount, clampPage, clampPerPage, MAX_PAGE_WINDOW } from '@/shared/utils/pagination'
import type { SQL } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { publicEntryStatuses } from '@/shared/schemas/entry'
import { collections, entries, entryVersions } from '@/database/schema'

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

function buildPublicVisibilityConditions(now: string): SQL[] {
  return [
    inArray(entries.status, publicEntryStatuses),
    or(isNull(entries.publishAt), lte(entries.publishAt, now))!,
    or(isNull(entries.unpublishAt), gt(entries.unpublishAt, now))!,
  ]
}

function resolveTenantScope(tenantId?: string): string {
  return tenantId ?? 'global'
}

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
      .limit(Math.max(filters.limit * 3, 20))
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
    const rows = await db
      .select({ entry: entries })
      .from(entries)
      .innerJoin(collections, eq(entries.collectionId, collections.id))
      .where(and(inArray(entries.id, uniqueIds), eq(collections.tenantId, tenantScope)))
      .limit(100)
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
