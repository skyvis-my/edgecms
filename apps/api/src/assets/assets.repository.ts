import { desc, eq, inArray } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { assets, assetVariants } from '@/database/schema/assets.schema'

export type AssetRow = typeof assets.$inferSelect
export type AssetVariantRow = typeof assetVariants.$inferSelect

export const assetsRepository = {
  async createAsset(db: Database, data: typeof assets.$inferInsert): Promise<AssetRow> {
    const rows = await db.insert(assets).values(data).returning()
    return rows[0] as AssetRow
  },

  async createVariants(db: Database, rows: (typeof assetVariants.$inferInsert)[]): Promise<void> {
    if (rows.length === 0) return
    await db.insert(assetVariants).values(rows)
  },

  async findAll(db: Database): Promise<Array<AssetRow & { variants: AssetVariantRow[] }>> {
    const assetRows = await db.select().from(assets).orderBy(desc(assets.createdAt)).all()
    if (assetRows.length === 0) return []

    const variants = await db.select().from(assetVariants).all()
    return assetRows.map((asset) => ({
      ...asset,
      variants: variants.filter((v) => v.assetId === asset.id),
    }))
  },

  async findById(
    db: Database,
    id: string
  ): Promise<(AssetRow & { variants: AssetVariantRow[] }) | undefined> {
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
  ): Promise<(AssetRow & { variants: AssetVariantRow[] }) | undefined> {
    const now = new Date().toISOString()
    await db.update(assets).set({ filename, updatedAt: now }).where(eq(assets.id, id))
    return this.findById(db, id)
  },

  async deleteByIds(db: Database, ids: string[]): Promise<string[]> {
    if (ids.length === 0) return []
    const existing = await db.select({ id: assets.id }).from(assets).where(inArray(assets.id, ids)).all()
    const existingIds = existing.map((row) => row.id)
    if (existingIds.length === 0) return []
    await db.delete(assets).where(inArray(assets.id, existingIds))
    return existingIds
  },
}
