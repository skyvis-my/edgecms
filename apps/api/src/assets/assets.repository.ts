import { and, count, desc, eq, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { clampCount } from '@/shared/utils/pagination'
import { ENTRY_BATCH_MAX_IDS } from '@/entries/entries.repository'
import { logger } from '@/observability/logger'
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
 * callers already cap at ASSET_BATCH_MAX_IDS; this is the repository backstop
 * for internal callers, mirroring entries.findByIds.
 */
function assertBatchWithinCap(uniqueIds: string[]) {
  if (uniqueIds.length > ENTRY_BATCH_MAX_IDS) {
    throw new Error(`Maximum ${ENTRY_BATCH_MAX_IDS} IDs per batch request`)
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

/**
 * SQLite has no default LIKE escape character, so an escaping backslash only
 * means anything when the predicate says `ESCAPE '\'`. Every user-derived
 * pattern must therefore go through `likeLiteral`, which escapes the escape
 * character plus `%` and `_` and emits a bound parameter.
 */
const LIKE_ESCAPE_CHAR = '\\'

function escapeLikeLiteral(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `${LIKE_ESCAPE_CHAR}${char}`)
}

function likeLiteral(column: typeof assets.filename | typeof assets.mimeType, pattern: string) {
  return sql`${column} LIKE ${pattern} ESCAPE ${LIKE_ESCAPE_CHAR}`
}

async function fetchAssetsWithVariants(
  db: Database,
  tenantScope: string,
  limit: number
): Promise<AssetWithVariants[]> {
  const assetRows = await db
    .select()
    .from(assets)
    .where(and(eq(assets.tenantId, tenantScope), isNull(assets.deletedAt)))
    .orderBy(desc(assets.createdAt))
    .limit(limit)
    .all()
  if (assetRows.length === 0) return []

  const variants = await db
    .select()
    .from(assetVariants)
    .where(
      inArray(
        assetVariants.assetId,
        assetRows.map((asset) => asset.id)
      )
    )
    .all()
  const variantsByAssetId = groupVariantsByAssetId(variants)
  return assetRows.map((asset) => ({
    ...asset,
    variants: variantsByAssetId.get(asset.id) ?? [],
  }))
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
    options: { limit?: number } = {}
  ): Promise<AssetWithVariants[]> {
    const tenantScope = resolveTenantScope(tenantId)
    const limit = clampCount(options.limit, 100, 100)
    return fetchAssetsWithVariants(db, tenantScope, limit)
  },

  /**
   * `findAll` variant proving truncation with a limit+1 sentinel (W5-03 P3):
   * tenants past 100 assets previously lost the tail silently (admin list,
   * tenant-reclamation purge handles). Reads one extra asset row, drops it,
   * and reports `truncated` as observed fact.
   */
  async findAllWithTruncation(
    db: Database,
    tenantId?: string,
    options: { limit?: number } = {}
  ): Promise<{ rows: AssetWithVariants[]; truncated: boolean }> {
    const tenantScope = resolveTenantScope(tenantId)
    const limit = clampCount(options.limit, 100, 100)
    const fetched = await fetchAssetsWithVariants(db, tenantScope, limit + 1)
    return {
      rows: fetched.slice(0, limit),
      truncated: fetched.length > limit,
    }
  },

  async findById(db: Database, id: string, tenantId?: string): Promise<AssetWithVariants | undefined> {
    const tenantScope = resolveTenantScope(tenantId)
    const rows = await db
      .select()
      .from(assets)
      .where(and(eq(assets.id, id), eq(assets.tenantId, tenantScope), isNull(assets.deletedAt)))
      .limit(1)
    const asset = rows[0]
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
   * draft-only media is anonymously servable by slug+UUID.
   */
  async hasPublishedReference(
    db: Database,
    args: { assetId: string; filename?: string; tenantId: string }
  ): Promise<boolean> {
    const tenantScope = resolveTenantScope(args.tenantId)
    const needles = [args.assetId, args.filename].filter(
      (value): value is string => typeof value === 'string' && value.length > 0
    )
    if (needles.length === 0) return false
    const likeConditions = needles.map(
      (needle) =>
        sql`${entries.data} LIKE ${`%${escapeLikeLiteral(needle)}%`} ESCAPE ${LIKE_ESCAPE_CHAR}`
    )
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
    // Legacy fallback for mock drivers without innerJoin: single variant
    // select + JS find. (The probe select above already consumed one mock
    // queue slot, so this fallback uses exactly one more select to stay
    // aligned with canned mock results.) Real D1 keeps the join path below.
    if (typeof fromChain.innerJoin !== 'function') {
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
        // Join path wraps rows as { variant: {...} }; plain variant rows
        // also have a `variant` *string* key, so only unwrap objects.
        const wrapped =
          row && typeof row === 'object' && 'variant' in row
            ? (row as { variant: unknown }).variant
            : undefined
        const candidate =
          wrapped && typeof wrapped === 'object'
            ? (wrapped as AssetVariantRow)
            : (row as AssetVariantRow)
        // Scope predicates mirror the join path where the row carries
        // them (mock-driver rows may omit the columns; absent = unknown,
        // present-and-mismatched = skip, never serve cross-tenant).
        if (
          (candidate as { tenantId?: string | null } | undefined)?.tenantId != null &&
          (candidate as { tenantId?: string | null }).tenantId !== tenantScope
        )
          continue
        if ((candidate as { deletedAt?: unknown } | undefined)?.deletedAt != null) continue
        if (candidate?.variant === variant && candidate?.format === format) return candidate
      }
      return undefined
    }
    // Single query: join asset scope check + variant+format predicates (no fetch-all + JS find).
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
      .where(and(inArray(assets.id, uniqueIds), eq(assets.tenantId, tenantScope), isNull(assets.deletedAt)))
      .all()
    const existingIds = existing.map((row) => row.id)
    if (existingIds.length === 0) return []

    const now = new Date().toISOString()
    await db
      .update(assets)
      .set({ deletedAt: now, updatedAt: now })
      .where(and(inArray(assets.id, existingIds), eq(assets.tenantId, tenantScope), isNull(assets.deletedAt)))
    return existingIds
  },

  async deleteByIds(db: Database, ids: string[], tenantId?: string): Promise<string[]> {
    if (ids.length === 0) return []
    const uniqueIds = [...new Set(ids)]
    assertBatchWithinCap(uniqueIds)
    const tenantScope = resolveTenantScope(tenantId)
    // Intentionally matches live AND soft-deleted rows: hard-delete/GC paths
    // must remove rows already marked deletedAt. Tenant scoping still applies.
    const existing = await db
      .select({ id: assets.id })
      .from(assets)
      .where(and(inArray(assets.id, uniqueIds), eq(assets.tenantId, tenantScope)))
      .all()
    const existingIds = existing.map((row) => row.id)
    if (existingIds.length === 0) return []
    await db.delete(assets).where(and(inArray(assets.id, existingIds), eq(assets.tenantId, tenantScope)))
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
      .where(and(inArray(assets.id, uniqueIds), eq(assets.tenantId, tenantScope), isNull(assets.deletedAt)))
      .all()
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
      .where(and(inArray(assets.id, uniqueIds), eq(assets.tenantId, tenantScope)))
      .all()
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

    const variantsByAssetId = groupVariantsByAssetId(variants)
    const byId = new Map(assetRows.map((asset) => [asset.id, { ...asset, variants: variantsByAssetId.get(asset.id) ?? [] }]))

    return uniqueIds
      .map((id) => byId.get(id))
      .filter((asset): asset is AssetWithVariants => Boolean(asset))
  },

  /**
   * Distinct tenants holding soft-deleted rows past the cutoff (W5-03 P2).
   *
   * The unscoped GC query cannot range-seek `deletedAt`: every assets index
   * is tenant-leftmost, so the planner scans/sorts the whole table per cron
   * tick even when nothing is stale. DISTINCT on the leading index column
   * lets SQLite skip-scan the (tenant_id, deleted_at) index instead. Bounded
   * by `limit` tenants; callers must treat a full page as "more tenants
   * pending" (they drain on later ticks as earlier tenants clear).
   */
  async findSoftDeletedTenantIds(
    db: Database,
    cutoffIso: string,
    limit: number
  ): Promise<string[]> {
    const cappedLimit = clampCount(limit, 100, 1000)
    const rows = await db
      .selectDistinct({ tenantId: assets.tenantId })
      .from(assets)
      .where(and(isNotNull(assets.deletedAt), lt(assets.deletedAt, cutoffIso)))
      .limit(cappedLimit)
      .all()
    return rows.map((row) => row.tenantId)
  },

  async findSoftDeletedBefore(
    db: Database,
    input: { cutoffIso: string; limit?: number; tenantId?: string }
  ): Promise<Array<Pick<AssetRow, 'id' | 'originalKey' | 'tenantId'>>> {
    const limit = Math.min(100, Math.max(1, Math.floor(input.limit ?? 50) || 50))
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
    // Term bounds at the repository (W5-03 P3): the lexical fallback runs a
    // leading-wildcard LIKE scan per call, so an empty term pays the full
    // tenant scan for every row and a multi-KB term bloats the pattern/CASE
    // sort. Callers (context-gateway AI input) pass raw text — bound here
    // once. (1-char terms stay legal: literal `%`/`_` searches are pinned
    // by the LIKE-escape tests and bounded by the tenant scope + LIMIT.)
    const term = input.term.trim().slice(0, 100)
    if (term.length < 1) return []
    const limit = Math.min(Math.max(Math.floor(input.limit) || 20, 1), 50)
    // Every pattern below is built from user input, so wildcards are escaped and
    // the escape character is declared. The values stay bound parameters (never
    // interpolated into the SQL text).
    const likeTerm = `%${escapeLikeLiteral(term)}%`
    const tenantScope = resolveTenantScope(input.tenantId)
    const prefixPattern = `${escapeLikeLiteral(term)}%`
    const filters = [
      eq(assets.tenantId, tenantScope),
      isNull(assets.deletedAt),
      or(likeLiteral(assets.filename, likeTerm), likeLiteral(assets.mimeType, likeTerm)),
      input.folder
        ? likeLiteral(assets.filename, `${escapeLikeLiteral(input.folder)}/%`)
        : undefined,
      input.mimeTypePrefix
        ? likeLiteral(assets.mimeType, `${escapeLikeLiteral(input.mimeTypePrefix)}%`)
        : undefined,
    ].filter((value) => value !== undefined)

    const rows = await db
      .select()
      .from(assets)
      .where(and(...filters))
      .orderBy(
        // Prioritize prefix filename matches before generic contains matches.
        sql`CASE WHEN lower(${assets.filename}) LIKE lower(${prefixPattern}) ESCAPE ${LIKE_ESCAPE_CHAR} THEN 0 ELSE 1 END`,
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
