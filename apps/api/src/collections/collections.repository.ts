import { eq } from 'drizzle-orm'
import { collections } from '@/database/schema'
import type { Database } from '@/database/db'

/** Row type inferred from the collections table. */
export type CollectionRow = typeof collections.$inferSelect

/** Insert type inferred from the collections table. */
export type CollectionInsert = typeof collections.$inferInsert

/**
 * Data access layer for the collections table.
 *
 * Every method receives a Drizzle DB instance as its first argument
 * (dependency injection) so callers can pass in the request-scoped
 * database connection created from the D1 binding.
 */
export const collectionsRepository = {
  /** List all collections ordered by creation date (newest first). */
  async findAll(db: Database): Promise<CollectionRow[]> {
    return db.select().from(collections).all()
  },

  /** Find a single collection by its primary key. */
  async findById(db: Database, id: string): Promise<CollectionRow | undefined> {
    const rows = await db.select().from(collections).where(eq(collections.id, id)).limit(1)
    return rows[0]
  },

  /** Find a single collection by its unique slug. */
  async findBySlug(db: Database, slug: string): Promise<CollectionRow | undefined> {
    const rows = await db.select().from(collections).where(eq(collections.slug, slug)).limit(1)
    return rows[0]
  },

  /** Insert a new collection row. */
  async create(db: Database, data: CollectionInsert): Promise<CollectionRow> {
    const rows = await db.insert(collections).values(data).returning()
    return rows[0]!
  },

  /** Update an existing collection by ID. Returns the updated row or undefined if not found. */
  async update(
    db: Database,
    id: string,
    data: Partial<Omit<CollectionInsert, 'id'>>,
  ): Promise<CollectionRow | undefined> {
    const rows = await db
      .update(collections)
      .set(data)
      .where(eq(collections.id, id))
      .returning()
    return rows[0]
  },

  /** Delete a collection by ID. Returns true if a row was deleted. */
  async deleteById(db: Database, id: string): Promise<boolean> {
    const rows = await db
      .delete(collections)
      .where(eq(collections.id, id))
      .returning({ id: collections.id })
    return rows.length > 0
  },
}
