import { eq, and, sql, desc } from 'drizzle-orm'
import { entries, entryVersions } from '@/database/schema'
import type { Database } from '@/database/db'

/** Row type inferred from the entries table. */
export type EntryRow = typeof entries.$inferSelect

/** Insert type inferred from the entries table. */
export type EntryInsert = typeof entries.$inferInsert

/** Row type inferred from the entry_versions table. */
export type EntryVersionRow = typeof entryVersions.$inferSelect

/** Insert type inferred from the entry_versions table. */
export type EntryVersionInsert = typeof entryVersions.$inferInsert

/** Filters for listing entries. */
export interface EntryFilters {
  collectionId?: string
  status?: string
  page?: number
  perPage?: number
}

/**
 * Data access layer for the entries and entry_versions tables.
 *
 * Every method receives a Drizzle DB instance as its first argument
 * (dependency injection) so callers can pass in the request-scoped
 * database connection created from the D1 binding.
 */
export const entriesRepository = {
  /** List entries with optional filtering and pagination. */
  async findAll(
    db: Database,
    filters: EntryFilters = {},
  ): Promise<{ rows: EntryRow[]; total: number }> {
    const { collectionId, status, page = 1, perPage = 20 } = filters
    const conditions = []

    if (collectionId) {
      conditions.push(eq(entries.collectionId, collectionId))
    }
    if (status) {
      conditions.push(eq(entries.status, status))
    }

    const where = conditions.length > 0 ? and(...conditions) : undefined
    const offset = (page - 1) * perPage

    // Get total count
    const countResult = await db
      .select({ count: sql<number>`count(*)` })
      .from(entries)
      .where(where)
    const total = countResult[0]?.count ?? 0

    // Get paginated rows
    const rows = await db
      .select()
      .from(entries)
      .where(where)
      .orderBy(desc(entries.createdAt))
      .limit(perPage)
      .offset(offset)

    return { rows, total }
  },

  /** Find a single entry by its primary key. */
  async findById(db: Database, id: string): Promise<EntryRow | undefined> {
    const rows = await db.select().from(entries).where(eq(entries.id, id)).limit(1)
    return rows[0]
  },

  /** Find an entry by collection ID and slug. */
  async findByCollectionAndSlug(
    db: Database,
    collectionId: string,
    slug: string,
  ): Promise<EntryRow | undefined> {
    const rows = await db
      .select()
      .from(entries)
      .where(and(eq(entries.collectionId, collectionId), eq(entries.slug, slug)))
      .limit(1)
    return rows[0]
  },

  /** Insert a new entry row. */
  async create(db: Database, data: EntryInsert): Promise<EntryRow> {
    const rows = await db.insert(entries).values(data).returning()
    return rows[0]!
  },

  /** Update an existing entry by ID. Returns the updated row or undefined if not found. */
  async update(
    db: Database,
    id: string,
    data: Partial<Omit<EntryInsert, 'id'>>,
  ): Promise<EntryRow | undefined> {
    const rows = await db
      .update(entries)
      .set(data)
      .where(eq(entries.id, id))
      .returning()
    return rows[0]
  },

  /** Delete an entry by ID. Returns true if a row was deleted. */
  async deleteById(db: Database, id: string): Promise<boolean> {
    const rows = await db
      .delete(entries)
      .where(eq(entries.id, id))
      .returning({ id: entries.id })
    return rows.length > 0
  },

  /** Create a version snapshot in the entry_versions table. */
  async createVersion(db: Database, data: EntryVersionInsert): Promise<EntryVersionRow> {
    const rows = await db.insert(entryVersions).values(data).returning()
    return rows[0]!
  },

  /** List version history for an entry. */
  async findVersions(db: Database, entryId: string): Promise<EntryVersionRow[]> {
    return db
      .select()
      .from(entryVersions)
      .where(eq(entryVersions.entryId, entryId))
      .orderBy(desc(entryVersions.version))
  },
}
