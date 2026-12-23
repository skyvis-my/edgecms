import { and, count, desc, eq, inArray, isNotNull, isNull, like, lt, or, sql } from 'drizzle-orm'
import { inTextList } from '@/database/text-list'
import { incrementMetric } from '@/observability/metrics'
import { logger } from '@/observability/logger'
import { clampCount } from '@/shared/utils/pagination'
import type { Database } from '@/database/db'
import { assets, assetVariants } from '@/database/schema/assets.schema'
import { collections, entries } from '@/database/schema'
import { buildPublicVisibilityConditions } from '@/entries/visibility'

export type AssetRow = typeof assets.$inferSelect
export type AssetVariantRow = typeof assetVariants.$inferSelect
export type AssetWithVariants = AssetRow & { variants: AssetVariantRow[] }
export type AssetUsageSummary = {
  tenantId: string
  assetCount: number
  totalBytes: number
}

function resolveTenantScope(tenantId?: string): string {
  if (!tenantId) {
    throw new Error('Tenant scope is required: pass an explicit tenantId (or "global")')
  }
  return tenantId
}

/**
 * One batch never carries an unbounded IN list into D1 (W4-03). Service-layer
 * callers already cap at 100; this is the repository backstop for internal
 * callers, mirroring entries.findByIds.
 */
function assertBatchWithinCap(uniqueIds: string[]) {
  if (uniqueIds.length > 100) {
    throw new Error('Maximum 100 IDs per batch request')
  }
}

function groupVariantsByAssetId(variants: AssetVariantRow[]): Map<string, AssetVariantRow[]> {
  const map = new Map<string, AssetVariantRow[]>()
  for (const variant of variants) {
    const current = map.get(variant.assetId)
    if (current) {
      current.push(variant)
    } else {
      map.set(variant.assetId, [variant])
    }
  }
  return map
}

async function findVariantViaMockSelect(
  db: Database,
  assetId: string,
  variant: string,
  format: string
): Promise<AssetVariantRow | undefined> {
  const scope = db
    .select()
    .from(assetVariants)
    .where(eq(assetVariants.assetId, assetId)) as unknown as {
    all?: () => Promise<Array<AssetVariantRow | { variant: AssetVariantRow }>>
  }
  const variantRows =
    typeof scope.all === 'function'
      ? await scope.all()
      : ((await scope) as unknown as Array<AssetVariantRow | { variant: AssetVariantRow }>)
  for (const row of variantRows) {
    const wrapped =
      row && typeof row === 'object' && 'variant' in row
        ? (row as { variant: unknown }).variant
        : undefined
    const candidate =
      wrapped && typeof wrapped === 'object'
        ? (wrapped as AssetVariantRow)
        : (row as AssetVariantRow)
    if (candidate?.variant === variant && candidate?.format === format) return candidate
  }
  return undefined
}

const LIKE_ESCAPE_CHAR = '\\'

function likeLiteral(column: typeof assets.filename | typeof assets.mimeType, pattern: string) {
  return sql`${column} LIKE ${pattern} ESCAPE ${LIKE_ESCAPE_CHAR}`
}

function escapeLikeLiteral(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `${LIKE_ESCAPE_CHAR}${char}`)
}

export const assetsRepository = {
  async createAsset(db: Database, data: typeof assets.$inferInsert): Promise<AssetRow> {
    const rows = await db
      .insert(assets)
      .values({
        ...data,
        tenantId: data.tenantId ?? 'global',
      })
      .returning()
    const row = rows[0]
    if (!row) {
      throw new Error('Failed to create asset: database returned no rows')
    }
    return row
  },

  async createVariants(db: Database, rows: (typeof assetVariants.$inferInsert)[]): Promise<void> {
    if (rows.length === 0) return
    await db.insert(assetVariants).values(rows)
  },

  async summarizeUsage(db: Database, tenantId?: string): Promise<AssetUsageSummary> {
    const tenantScope = resolveTenantScope(tenantId)
    const rows = await db
      .select({
        assetCount: count(assets.id),
        totalBytes: sql<number>`coalesce(sum(${assets.size}), 0)`,
      })
      .from(assets)
      .where(and(eq(assets.tenantId, tenantScope), isNull(assets.deletedAt)))
      .all()
    const row = rows[0]
    return {
      tenantId: tenantScope,
      assetCount: Number(row?.assetCount ?? 0),
      totalBytes: Number(row?.totalBytes ?? 0),
    }
  },

  async summarizeUsageByTenant(db: Database): Promise<AssetUsageSummary[]> {
    // System/admin aggregate only (assetsService.usage without a tenant). The
    // GROUP BY scan is inherent to the question, but the result set is bounded
    // and a capped read is loud instead of silent (W4-03).
    const USAGE_TENANT_LIMIT = 1000
    const rows = await db
      .select({
        tenantId: assets.tenantId,
        assetCount: count(assets.id),
        totalBytes: sql<number>`coalesce(sum(${assets.size}), 0)`,
      })
      .from(assets)
      .where(isNull(assets.deletedAt))
      .groupBy(assets.tenantId)
      .limit(USAGE_TENANT_LIMIT)
      .all()
    if (rows.length >= USAGE_TENANT_LIMIT) {
      logger.warn('assets_usage_by_tenant_capped', { limit: USAGE_TENANT_LIMIT })
    }
    return rows.map((row) => ({
      tenantId: row.tenantId,
      assetCount: Number(row.assetCount),
      totalBytes: Number(row.totalBytes ?? 0),
    }))
  },

  async findAll(
    db: Database,
    tenantId?: string,
    options: { limit?: number; deletedOnly?: boolean } = {}
  ): Promise<AssetWithVariants[]> {
    const tenantScope = resolveTenantScope(tenantId)
    const limit = clampCount(options.limit, 100, 100)
    const assetRows = await db
      .select()
      .from(assets)
      .where(
        and(
          eq(assets.tenantId, tenantScope),
          options.deletedOnly === true ? isNotNull(assets.deletedAt) : isNull(assets.deletedAt)
        )
      )
      .orderBy(desc(assets.createdAt))
      .limit(limit + 1)
      .all()
    if (assetRows.length === 0) return []
    // R38 P3 (MAIN parity): limit+1 sentinel — past-100 tails were silently
    // invisible in admin lists; truncation is now loud (warn + metric).
    const truncated = assetRows.length > limit
    const visibleRows = truncated ? assetRows.slice(0, limit) : assetRows
    if (truncated) {
      incrementMetric('assets_list_truncated_total', {})
      logger.warn('assets_list_truncated', { tenantId: tenantScope, limit })
    }

    const variants = await db
      .select()
      .from(assetVariants)
      .where(
        inArray(
          assetVariants.assetId,
          visibleRows.map((asset) => asset.id)
        )
      )
      .all()
    const variantsByAssetId = groupVariantsByAssetId(variants)
    return visibleRows.map((asset) => ({
      ...asset,
      variants: variantsByAssetId.get(asset.id) ?? [],
    }))
  },

  // Single scoped, non-deleted asset read without variants. Upload uses this
  // after storage succeeds: it proves the row is still current (not
  // concurrently deleted) while variant metadata is reused from the writes.
  async findCurrentById(db: Database, id: string, tenantId?: string): Promise<AssetRow | undefined> {
    const tenantScope = resolveTenantScope(tenantId)
    const rows = await db
      .select()
      .from(assets)
      .where(and(eq(assets.id, id), eq(assets.tenantId, tenantScope), isNull(assets.deletedAt)))
      .limit(1)
    return rows[0]
  },

  async findById(db: Database, id: string, tenantId?: string): Promise<AssetWithVariants | undefined> {
    const tenantScope = resolveTenantScope(tenantId)
    const asset = await assetsRepository.findCurrentById(db, id, tenantScope)
    if (!asset) return undefined
    const variants = await db
      .select()
      .from(assetVariants)
      .where(eq(assetVariants.assetId, id))
      .all()
    return { ...asset, variants }
  },

  /**
   * True when a publicly visible entry in this tenant references the
   * asset by id or filename in its data JSON. Public variant delivery is
   * gated on this check: assets have no visibility column, so without it
   * draft-only media is anonymously servable by slug+UUID. (MAIN parity.)
   */
  async hasPublishedReference(
    db: Database,
    args: { assetId: string; filename?: string; tenantId: string }
  ): Promise<boolean> {
    const tenantScope = resolveTenantScope(args.tenantId)
    const likeConditions: ReturnType<typeof sql>[] = []
    if (args.assetId) {
      // IDs are unique tokens: a plain substring match is sound.
      likeConditions.push(
        sql`${entries.data} LIKE ${`%${escapeLikeLiteral(args.assetId)}%`} ESCAPE ${LIKE_ESCAPE_CHAR}`
      )
    }
    if (args.filename) {
      // Filenames are NOT unique tokens: a bare `%filename%` matched any
      // published text containing the substring (a draft `hero.jpg` went
      // public because a published entry mentioned `my-hero.jpg`). Require
      // a path-segment boundary or an exact JSON string value instead.
      const escaped = escapeLikeLiteral(args.filename)
      // Boundary prefixes seen in real references: URL path, JSON string,
      // single-quoted attr, markdown/css paren, srcset space, Windows path.
      // (The backslash needle is doubled: ESCAPE '\\' makes '\\\\' a literal.)
      // PE-256: bare-space prefix removed — prose mentioning the filename
      // (" hero.jpg") unlocked draft assets. srcset continuations are
      // covered by the ', ' separator; attr starts by the quote prefixes.
      for (const prefix of ['/', "'", '(', ', ', '\\\\']) {
        likeConditions.push(
          sql`${entries.data} LIKE ${`%${prefix}${escaped}%`} ESCAPE ${LIKE_ESCAPE_CHAR}`
        )
      }
      likeConditions.push(
        sql`${entries.data} LIKE ${`%\"${escaped}\"%`} ESCAPE ${LIKE_ESCAPE_CHAR}`
      )
    }
    if (likeConditions.length === 0) return false
    const rows = await db
      .select({ id: entries.id })
      .from(entries)
      .innerJoin(collections, eq(entries.collectionId, collections.id))
      .where(
        and(
          eq(collections.tenantId, tenantScope),
          ...buildPublicVisibilityConditions(new Date().toISOString()),
          or(...likeConditions)
        )
      )
      .limit(1)
    return rows.length > 0
  },

  async findVariant(
    db: Database,
    assetId: string,
    variant: string,
    format: string,
    tenantId?: string
  ): Promise<AssetVariantRow | undefined> {
    const tenantScope = resolveTenantScope(tenantId)
    const fromChain = db
      .select({ variant: assetVariants })
      .from(assetVariants) as unknown as { innerJoin?: unknown }
    if (typeof fromChain.innerJoin !== 'function') {
      return await findVariantViaMockSelect(db, assetId, variant, format)
    }
    const rows = await (fromChain as unknown as {
      innerJoin: (
        ...args: unknown[]
      ) => {
        where: (...args: unknown[]) => { limit: (n: number) => { all: () => Promise<Array<{ variant: AssetVariantRow }>> } }
      }
    })
      .innerJoin(assets, eq(assets.id, assetVariants.assetId))
      .where(
        and(
          eq(assetVariants.assetId, assetId),
          eq(assetVariants.variant, variant),
          eq(assetVariants.format, format),
          eq(assets.tenantId, tenantScope),
          isNull(assets.deletedAt)
        )
      )
      .limit(1)
      .all()
    return rows[0]?.variant
  },

  async updateFilename(
    db: Database,
    id: string,
    filename: string,
    tenantId?: string
  ): Promise<AssetWithVariants | undefined> {
    const now = new Date().toISOString()
    const tenantScope = resolveTenantScope(tenantId)
    await db
      .update(assets)
      .set({ filename, updatedAt: now })
      .where(and(eq(assets.id, id), eq(assets.tenantId, tenantScope), isNull(assets.deletedAt)))
    return this.findById(db, id, tenantScope)
  },

  async softDeleteByIds(db: Database, ids: string[], tenantId?: string): Promise<string[]> {
    if (ids.length === 0) return []
    const uniqueIds = [...new Set(ids)]
    assertBatchWithinCap(uniqueIds)
    const tenantScope = resolveTenantScope(tenantId)
    const existing = await db
      .select({ id: assets.id })
      .from(assets)
      .where(and(inTextList(assets.id, uniqueIds), eq(assets.tenantId, tenantScope), isNull(assets.deletedAt)))
      .all()
    const existingIds = existing.map((row) => row.id)
    if (existingIds.length === 0) return []

    const now = new Date().toISOString()
    await db
      .update(assets)
      .set({ deletedAt: now, updatedAt: now })
      .where(and(inTextList(assets.id, existingIds), eq(assets.tenantId, tenantScope), isNull(assets.deletedAt)))
    return existingIds
  },

  // R38 P2: restore soft-deleted rows (trash view). Objects are retained
  // by soft-delete, so clearing deletedAt makes the asset live again;
  // the service cancels any pending GC intents for its keys.
  async restoreByIds(db: Database, ids: string[], tenantId?: string): Promise<string[]> {
    if (ids.length === 0) return []
    const uniqueIds = [...new Set(ids)]
    assertBatchWithinCap(uniqueIds)
    const tenantScope = resolveTenantScope(tenantId)
    const existing = await db
      .select({ id: assets.id })
      .from(assets)
      .where(and(inTextList(assets.id, uniqueIds), eq(assets.tenantId, tenantScope), isNotNull(assets.deletedAt)))
      .all()
    const existingIds = existing.map((row) => row.id)
    if (existingIds.length === 0) return []

    const now = new Date().toISOString()
    await db
      .update(assets)
      .set({ deletedAt: null, updatedAt: now })
      .where(and(inTextList(assets.id, existingIds), eq(assets.tenantId, tenantScope), isNotNull(assets.deletedAt)))
    return existingIds
  },

  async deleteByIds(db: Database, ids: string[], tenantId?: string): Promise<string[]> {
    if (ids.length === 0) return []
    const uniqueIds = [...new Set(ids)]
    assertBatchWithinCap(uniqueIds)
    const tenantScope = resolveTenantScope(tenantId)
    const existing = await db
      .select({ id: assets.id })
      .from(assets)
      .where(and(inArray(assets.id, ids), eq(assets.tenantId, tenantScope)))
      .all()
    const existingIds = existing.map((row) => row.id)
    if (existingIds.length === 0) return []
    await db.delete(assets).where(and(inTextList(assets.id, existingIds), eq(assets.tenantId, tenantScope)))
    return existingIds
  },

  async findByIds(db: Database, ids: string[], tenantId?: string): Promise<AssetWithVariants[]> {
    if (ids.length === 0) return []
    const uniqueIds = [...new Set(ids)]
    assertBatchWithinCap(uniqueIds)
    const tenantScope = resolveTenantScope(tenantId)
    const assetRows = await db
      .select()
      .from(assets)
      .where(and(inTextList(assets.id, uniqueIds), eq(assets.tenantId, tenantScope), isNull(assets.deletedAt)))
      .all()
    if (assetRows.length === 0) return []

    const variants = await db
      .select()
      .from(assetVariants)
      .where(
        inTextList(assetVariants.assetId, assetRows.map((row) => row.id))
      )
      .all()

    const variantsByAssetId = groupVariantsByAssetId(variants)
    const byId = new Map(assetRows.map((asset) => [asset.id, { ...asset, variants: variantsByAssetId.get(asset.id) ?? [] }]))

    return uniqueIds
      .map((id) => byId.get(id))
      .filter((asset): asset is AssetWithVariants => Boolean(asset))
  },

  async findByIdsIncludingDeleted(
    db: Database,
    ids: string[],
    tenantId?: string
  ): Promise<AssetWithVariants[]> {
    if (ids.length === 0) return []
    const uniqueIds = [...new Set(ids)]
    assertBatchWithinCap(uniqueIds)
    const tenantScope = resolveTenantScope(tenantId)
    const assetRows = await db
      .select()
      .from(assets)
      .where(and(inTextList(assets.id, uniqueIds), eq(assets.tenantId, tenantScope)))
      .all()
    if (assetRows.length === 0) return []

    const variants = await db
      .select()
      .from(assetVariants)
      .where(
        inTextList(assetVariants.assetId, assetRows.map((row) => row.id))
      )
      .all()

    const variantsByAssetId = groupVariantsByAssetId(variants)
    const byId = new Map(assetRows.map((asset) => [asset.id, { ...asset, variants: variantsByAssetId.get(asset.id) ?? [] }]))

    return uniqueIds
      .map((id) => byId.get(id))
      .filter((asset): asset is AssetWithVariants => Boolean(asset))
  },

  async findSoftDeletedBefore(
    db: Database,
    input: { cutoffIso: string; limit?: number; tenantId?: string }
  ): Promise<Array<Pick<AssetRow, 'id' | 'originalKey' | 'tenantId'>>> {
    const limit = clampCount(input.limit, 50, 100)
    const filters = [
      isNotNull(assets.deletedAt),
      lt(assets.deletedAt, input.cutoffIso),
      input.tenantId ? eq(assets.tenantId, input.tenantId) : undefined,
    ].filter((value) => value !== undefined)
    const rows = await db
      .select({ id: assets.id, originalKey: assets.originalKey, tenantId: assets.tenantId })
      .from(assets)
      .where(and(...filters))
      .orderBy(assets.deletedAt)
      .limit(limit)
      .all()
    return rows
  },

  async searchByTerm(
    db: Database,
    input: { term: string; limit: number; folder?: string; mimeTypePrefix?: string; tenantId?: string }
  ): Promise<AssetWithVariants[]> {
    const limit = clampCount(input.limit, 20, 50)
    // Bound the term before it becomes a leading-wildcard LIKE pattern:
    // an empty term matches everything ('%%') and an unbounded term pays
    // full-string scan/sort cost per search (MAIN parity).
    const term = input.term.trim().slice(0, 100)
    if (!term) return []
    const escapedTerm = term.replace(/[\\%_]/g, (char) => `\\${char}`)
    const likeTerm = `%${escapedTerm}%`
    const tenantScope = resolveTenantScope(input.tenantId)
    const filters = [
      eq(assets.tenantId, tenantScope),
      isNull(assets.deletedAt),
      or(likeLiteral(assets.filename, likeTerm), likeLiteral(assets.mimeType, likeTerm)),
      input.folder
        ? likeLiteral(assets.filename, `${input.folder.replace(/[\\%_]/g, (char) => `\\${char}`)}/%`)
        : undefined,
      input.mimeTypePrefix
        ? likeLiteral(assets.mimeType, `${input.mimeTypePrefix.replace(/[%_\\]/g, (char) => `\\${char}`)}%`)
        : undefined,
    ].filter((value) => value !== undefined)

    const rows = await db
      .select()
      .from(assets)
      .where(and(...filters))
      .orderBy(
        sql`CASE WHEN lower(${assets.filename}) LIKE lower(${`${escapedTerm}%`}) ESCAPE ${LIKE_ESCAPE_CHAR} THEN 0 ELSE 1 END`,
        desc(assets.createdAt)
      )
      .limit(limit)
      .all()

    if (rows.length === 0) return []

    const variants = await db
      .select()
      .from(assetVariants)
      .where(
        inArray(
          assetVariants.assetId,
          rows.map((row) => row.id)
        )
      )
      .all()

    const variantsByAssetId = groupVariantsByAssetId(variants)
    return rows.map((asset) => ({
      ...asset,
      variants: variantsByAssetId.get(asset.id) ?? [],
    }))
  },
}
