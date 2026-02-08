import { and, desc, eq, inArray, like, or, sql } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { assets, assetVariants } from '@/database/schema/assets.schema'

export type AssetRow = typeof assets.$inferSelect
export type AssetVariantRow = typeof assetVariants.$inferSelect
export type AssetWithVariants = AssetRow & { variants: AssetVariantRow[] }

export const assetsRepository = {
  async createAsset(db: Database, data: typeof assets.$inferInsert): Promise<AssetRow> {
    const rows = await db.insert(assets).values(data).returning()
    return rows[0] as AssetRow
  },

  async createVariants(db: Database, rows: (typeof assetVariants.$inferInsert)[]): Promise<void> {
    if (rows.length === 0) return
    await db.insert(assetVariants).values(rows)
  },

  async findAll(db: Database): Promise<AssetWithVariants[]> {
    const assetRows = await db.select().from(assets).orderBy(desc(assets.createdAt)).all()
    if (assetRows.length === 0) return []

    const variants = await db.select().from(assetVariants).all()
    return assetRows.map((asset) => ({
      ...asset,
      variants: variants.filter((v) => v.assetId === asset.id),
    }))
  },

  async findById(db: Database, id: string): Promise<AssetWithVariants | undefined> {
    const rows = await db.select().from(assets).where(eq(assets.id, id)).limit(1)
    const asset = rows[0]
    if (!asset) return undefined
    const variants = await db
      .select()
      .from(assetVariants)
      .where(eq(assetVariants.assetId, id))
      .all()
    return { ...asset, variants }
  },

  async findVariant(
    db: Database,
    assetId: string,
    variant: string,
    format: string
  ): Promise<AssetVariantRow | undefined> {
    const rows = await db
      .select()
      .from(assetVariants)
      .where(eq(assetVariants.assetId, assetId))
      .all()

    return rows.find((row) => row.variant === variant && row.format === format)
  },

  async updateFilename(
    db: Database,
    id: string,
    filename: string
  ): Promise<AssetWithVariants | undefined> {
    const now = new Date().toISOString()
    await db.update(assets).set({ filename, updatedAt: now }).where(eq(assets.id, id))
    return this.findById(db, id)
  },

  async deleteByIds(db: Database, ids: string[]): Promise<string[]> {
    if (ids.length === 0) return []
    const existing = await db
      .select({ id: assets.id })
      .from(assets)
      .where(inArray(assets.id, ids))
      .all()
    const existingIds = existing.map((row) => row.id)
    if (existingIds.length === 0) return []
    await db.delete(assets).where(inArray(assets.id, existingIds))
    return existingIds
  },

  async findByIds(db: Database, ids: string[]): Promise<AssetWithVariants[]> {
    if (ids.length === 0) return []
    const uniqueIds = [...new Set(ids)]
    const assetRows = await db.select().from(assets).where(inArray(assets.id, uniqueIds)).all()
    if (assetRows.length === 0) return []

    const variants = await db
      .select()
      .from(assetVariants)
      .where(
        inArray(
          assetVariants.assetId,
          assetRows.map((row) => row.id)
        )
      )
      .all()

    const byId = new Map(
      assetRows.map((asset) => [
        asset.id,
        {
          ...asset,
          variants: variants.filter((variant) => variant.assetId === asset.id),
        },
      ])
    )

    return uniqueIds
      .map((id) => byId.get(id))
      .filter((asset): asset is AssetWithVariants => Boolean(asset))
  },

  async searchByTerm(
    db: Database,
    input: { term: string; limit: number; folder?: string; mimeTypePrefix?: string }
  ): Promise<AssetWithVariants[]> {
    const escapedTerm = input.term.replace(/[%_]/g, (char) => `\\${char}`)
    const likeTerm = `%${escapedTerm}%`
    const filters = [
      or(like(assets.filename, likeTerm), like(assets.mimeType, likeTerm)),
      input.folder
        ? like(assets.filename, `${input.folder.replace(/[%_]/g, (char) => `\\${char}`)}/%`)
        : undefined,
      input.mimeTypePrefix ? like(assets.mimeType, `${input.mimeTypePrefix}%`) : undefined,
    ].filter((value) => value !== undefined)

    const rows = await db
      .select()
      .from(assets)
      .where(and(...filters))
      .orderBy(
        // Prioritize prefix filename matches before generic contains matches.
        sql`CASE WHEN lower(${assets.filename}) LIKE lower(${`${input.term}%`}) THEN 0 ELSE 1 END`,
        desc(assets.createdAt)
      )
      .limit(input.limit)
      .all()

    if (rows.length === 0) return []
    return this.findByIds(
      db,
      rows.map((row) => row.id)
    )
  },
}
