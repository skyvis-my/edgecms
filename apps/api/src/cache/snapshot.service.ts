import { and, eq, gt, inArray, isNull, like, or, sql, type SQL } from 'drizzle-orm'
import { collectionsRepository } from '@/collections/collections.repository'
import type { Database } from '@/database/db'
import { cacheTags } from '@/database/schema'
import { entriesRepository, type EntryRow } from '@/entries/entries.repository'
import { incrementMetric } from '@/observability/metrics'
import { logger } from '@/observability/logger'
import { relationsResolver, type PopulatedEntry } from '@/relations/relations.resolver'
import { buildLocaleFieldIndex, flattenLocaleFields } from '@/shared/locale'
import { publicEntryStatuses } from '@/shared/schemas/entry'

/**
 * Hard ceiling on the `cache_tags` rows written for a single snapshot key.
 *
 * Tag rows are the purge index: an unbounded payload per snapshot turns one
 * content read into an unbounded D1 insert, and every later tag-based
 * invalidation has to fan out KV writes over whatever accumulated. Truncation
 * is LOUD (warn + counter) because a dropped tag means a purge that quietly
 * stops working.
 */
export const CACHE_TAG_STORE_MAX_TAGS = 64

/**
 * Hard ceiling on the distinct snapshot keys ONE tag-based purge read may return.
 *
 * This is the read side of `CACHE_TAG_STORE_MAX_TAGS`, and the row volume is
 * anonymous-attacker-mintable: a list snapshot key embeds `filterHash`, and
 * `enforceSearchAllowlist` (public/query-filter.ts) returns filters untouched when
 * a collection has no `searchFields` — so `filter[data.x][eq]=<any value>` mints a
 * fresh base key that reaches KV and lands a `cache_tags` row per tag. Every later
 * `unpublishNow` for that collection then fans KV writes out over the whole
 * accumulated set.
 *
 * Why 500:
 * - It is >2x `INVALIDATION_FANOUT_WARN_AFTER` (200 tuples, cache/invalidation
 *   service), so an operator sees the *oversized* warning before ever seeing a
 *   *truncated* purge. Detection has to come before intervention.
 * - A legitimately large collection fits: 5 locales x 20 pages x 2 page sizes is
 *   already 200 distinct list keys, and cap-by-accident would silently
 *   UNDER-purge (stale published content) — strictly worse than over-purging.
 * - 500 rows x <=512B keys is ~256 KB, negligible in a 128 MB isolate; the real
 *   cost being bounded is the 500 KV writes the fan-out can now at worst attempt,
 *   issued in chunks of `INVALIDATION_FANOUT_CONCURRENCY`.
 *
 * Overflow is DETECTED, never assumed: each read selects `room + 1` rows and
 * reports `truncated` when the sentinel row comes back.
 */
export const CACHE_TAG_PURGE_INDEX_MAX_KEYS = 500

/** Tags resolved per statement (D1/SQLite variable limit), matching the historic chunk size. */
export const CACHE_TAG_PURGE_TAG_CHUNK_SIZE = 50

export interface CacheTagPurgeReadOptions {
  /**
   * Tenant scope (`tenantId`) to confine the read to. Optional and deliberately
   * NOT defaulted: no caller in this lane's scope provably has one, and a wrong
   * default here silently widens or narrows a purge.
   */
  tenantScope?: string | null
  /** Lower the cap for a specific call (clamped to [1, CACHE_TAG_PURGE_INDEX_MAX_KEYS]). */
  maxKeys?: number
}

export interface CacheTagPurgeReadResult {
  /** Distinct snapshot base keys, at most the effective cap. */
  keys: string[]
  /**
   * True when the read stopped on the cap (or left tags unprocessed) and MORE
   * matching rows may exist. A purge over a truncated read MUST NOT certify
   * success: the keys beyond the cap were never seen, so their version counters
   * were never bumped.
   */
  truncated: boolean
  /** Rows the read was capped at, for log/metric attribution. */
  limit: number
  /** Matching rows inspected (deduped into `keys`). */
  scanned: number
}

/**
 * Tenant predicate for a purge-index read.
 *
 * INCLUSIVE of unattributed rows on purpose. `cache_tags.tenant_id` is nullable
 * and only partially populated (pre-fix rows plus the 0033 backfill's unmatched
 * tail are NULL/'global' — see `storeCacheTags`), so a strict
 * `tenant_id = <scope>` predicate would DROP rows a purge used to reach and
 * silently turn a cross-tenant over-purge into a same-tenant UNDER-purge: stale
 * published content after an unpublish. This shape only excludes rows POSITIVELY
 * attributed to a different tenant, which is the actual defect (one tenant's
 * command evicting another tenant's hot snapshots), and it can never narrow a
 * purge that previously worked.
 */
function purgeTenantPredicate(scope: string | null | undefined): SQL | undefined {
  const normalized = normalizeCacheTagTenantScope(scope)
  if (normalized === null) return undefined
  return or(eq(cacheTags.tenantId, normalized), isNull(cacheTags.tenantId))
}

/**
 * The single bounded implementation behind every tag -> snapshot-key read.
 *
 * Index status (read-only finding, schema is owner-gated): `cache_tags` carries
 * the UNIQUE index `cache_tags_tag_snapshot_idx (tag, snapshotKey)` (migrations
 * 0025 -> 0032) and `cache_tags_tenant_idx (tenant_id)` (0033), so the read is
 * INDEXED on `tag`, not merely unbounded. Two caveats: (a) with a tenant
 * predicate the tag index no longer covers the projection — `tenant_id` is not in
 * it, so each candidate costs a row fetch; (b) there is no composite
 * `(tenant_id, tag)` index, so an `IN (…)` chunk rides the tag prefix and filters
 * tenant afterwards. Both are bounded by the cap.
 */
async function readPurgeIndex(
  db: Database,
  tags: string[],
  options?: CacheTagPurgeReadOptions
): Promise<CacheTagPurgeReadResult> {
  const limit = clampPositive(
    options?.maxKeys,
    CACHE_TAG_PURGE_INDEX_MAX_KEYS,
    CACHE_TAG_PURGE_INDEX_MAX_KEYS
  )
  if (tags.length === 0) return { keys: [], truncated: false, limit, scanned: 0 }

  const tenantPredicate = purgeTenantPredicate(options?.tenantScope)
  const uniqueKeys = new Set<string>()
  // Aggregate scanned-row budget (W5-03): DISTINCT collapses duplicates within
  // one chunk, but the same keys repeated across MANY chunks would otherwise
  // stream chunk-after-chunk without ever shrinking `room`. The budget stops
  // the read and reports truncation instead of scanning unbounded rows.
  const scannedBudget = limit * 4
  let scanned = 0
  let truncated = false

  for (let i = 0; i < tags.length; i += CACHE_TAG_PURGE_TAG_CHUNK_SIZE) {
    const room = limit - uniqueKeys.size
    if (room <= 0) {
      // Tags still queued could resolve keys we have not seen.
      truncated = true
      break
    }
    const scanRoom = scannedBudget - scanned
    if (scanRoom <= 0) {
      truncated = true
      break
    }
    const chunk = tags.slice(i, i + CACHE_TAG_PURGE_TAG_CHUNK_SIZE)
    const tagPredicate = inArray(cacheTags.tag, chunk)
    // SELECT DISTINCT + ORDER BY snapshotKey (W5-03): the sentinel must fire
    // on DISTINCT overflow, not raw row count — the same key stamped under
    // several tags in one chunk previously tripped `truncated` on a complete
    // set. Ordering makes the kept subset deterministic across chunks.
    // limit + 1: the sentinel row is the PROOF of overflow, dropped after reading.
    const chunkLimit = Math.min(room + 1, scanRoom)
    const rows = await db
      .selectDistinct({ snapshotKey: cacheTags.snapshotKey })
      .from(cacheTags)
      .where(tenantPredicate ? and(tagPredicate, tenantPredicate) : tagPredicate)
      .orderBy(cacheTags.snapshotKey)
      .limit(chunkLimit)
    scanned += rows.length
    if (rows.length > room) truncated = true
    else if (rows.length === chunkLimit && chunkLimit < room + 1) {
      // Stopped on the scanned-row budget mid-chunk: more distinct keys may
      // exist beyond what was read — that is truncation, not completeness.
      truncated = true
    }
    const kept = rows.length > room ? rows.slice(0, room) : rows
    for (const row of kept) uniqueKeys.add(row.snapshotKey)
  }

  if (truncated) {
    incrementMetric('cache_tags_purge_read_truncated_total', {})
    logger.warn('cache_tags_purge_read_truncated', {
      tags: tags.length,
      kept: uniqueKeys.size,
      scanned,
      limit,
      tenantScope: options?.tenantScope ?? null,
      detail:
        'purge index read hit its cap; snapshot keys beyond it were NOT invalidated and a purge over these tags cannot certify',
    })
  }

  return { keys: Array.from(uniqueKeys), truncated, limit, scanned }
}

/**
 * List snapshot structure returned by generateListSnapshot.
 * Contains all published entries for a collection, localized to a specific locale.
 */
export interface ListSnapshot {
  collection: {
    id: string
    name: string
    slug: string
  }
  locale: string
  entries: Array<{
    id: string
    slug: string
    data: Record<string, unknown>
    version: number
    createdAt: string
    updatedAt: string
  }>
  generatedAt: string
  total: number
  tenantId?: string
  cache?: SnapshotCacheTtls
  hasRelationTargets?: true
}

/**
 * Entry snapshot structure returned by generateEntrySnapshot.
 * Contains a single published entry with resolved relations, localized to a specific locale.
 */
export interface EntrySnapshot {
  collection: {
    id: string
    name: string
    slug: string
  }
  locale: string
  entry: {
    id: string
    slug: string
    data: Record<string, unknown>
    version: number
    createdAt: string
    updatedAt: string
  }
  generatedAt: string
  tenantId?: string
  cache?: SnapshotCacheTtls
  hasRelationTargets?: true
}

/**
 * Header TTLs embedded in a snapshot on write so KV-hit responses can reuse
 * them without recomputing (avoids D1 reads on the hot path).
 */
export interface SnapshotCacheTtls {
  dynamicTTL: number
  browserTTL: number
  cdnTTL: number
}

export type CollectionSnapshotSeed = {
  id: string
  slug: string
  name: string
  fields: Array<{ name: string; localizable: boolean }>
  defaultLocale: string
}

/**
 * Populate relations for a single entry via the batch populateMany API.
 * Even for one entry this avoids the per-target sequential recursion of
 * populate(): nested relations resolve across all targets per depth level.
 */
async function populateSingleEntry(
  db: Database,
  entry: EntryRow,
  fieldNames: string[],
  maxDepth: number,
  tenantId: string | undefined,
  includeTarget: (entry: EntryRow) => boolean
): Promise<PopulatedEntry> {
  if (typeof relationsResolver.populateMany === 'function') {
    const [populated] = await relationsResolver.populateMany(
      db,
      [entry],
      fieldNames,
      1,
      maxDepth,
      new Set(),
      tenantId,
      includeTarget
    )
    return populated ?? entry
  }
  return relationsResolver.populate(db, entry, fieldNames, 1, maxDepth, new Set(), tenantId, includeTarget)
}

function isEntryVisibleAtRequestTime(
  entry: {
    status: string
    publishAt?: string | null
    unpublishAt?: string | null
  },
  nowIso: string
): boolean {
  if (!(publicEntryStatuses as readonly string[]).includes(entry.status)) {
    return false
  }

  // Mirrors buildPublicVisibilityConditions in entries/entries.repository.ts: a
  // 'scheduled' row with no publishAt has no window to be due against, and the
  // admin REST PUT can produce that state. `publishAt &&` alone would let it
  // through, which desynchronises this copy from the SQL predicate that hides it.
  if (entry.status === 'scheduled' && !entry.publishAt) {
    return false
  }

  if (entry.publishAt && entry.publishAt > nowIso) {
    return false
  }

  if (entry.unpublishAt && entry.unpublishAt <= nowIso) {
    return false
  }

  return true
}

/** Matches a `v{n}` key segment (version prefix), never a tenant id. */
const VERSION_SCOPE_RE = /^v\d+$/

/**
 * Sentinel cache scope used by the public read path when no tenant context is
 * present (`public.service.ts` GLOBAL_CACHE_SCOPE). It is NOT a tenant id, so
 * rows written under it must stay NULL in `cache_tags.tenant_id`.
 */
const GLOBAL_TENANT_SCOPE_SENTINEL = 'global'

function normalizeCacheTagTenantScope(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed === GLOBAL_TENANT_SCOPE_SENTINEL) return null
  return trimmed
}

/**
 * Derive the tenant scope from a snapshot BASE key.
 *
 * Keys are written as `{tenantScope}:snapshot:{collection}:{locale}:…` by the
 * public cache path and as `snapshot:…` by legacy/unscoped callers. Only the
 * tenant-shaped form yields a scope; anything else returns NULL so the row is
 * explicitly "unknown scope" instead of a guessed tenant. No DB lookups here:
 * this runs on the snapshot-write hot path.
 */
function deriveTenantScope(snapshotKey: string): string | null {
  if (typeof snapshotKey !== 'string' || snapshotKey.length === 0) return null
  const firstSeparator = snapshotKey.indexOf(':')
  if (firstSeparator <= 0) return null
  const prefix = snapshotKey.slice(0, firstSeparator)
  const rest = snapshotKey.slice(firstSeparator + 1)
  if (!rest.startsWith('snapshot:')) return null
  if (prefix === 'snapshot') return null
  // `{tenant}:v3:snapshot:…` is a versioned legacy key, not a tenant prefix.
  if (VERSION_SCOPE_RE.test(prefix)) return null
  return normalizeCacheTagTenantScope(prefix)
}

/**
 * Normalize a tag payload to the distinct tags that fit the per-snapshot
 * budget. Duplicates are removed BEFORE the cap so a repeated tag cannot eat
 * the budget of a distinct one; anything past the cap is reported, not dropped
 * in silence.
 */
function dedupeWithinTagBudget(tags: string[], snapshotKey: string): string[] {
  const unique = Array.from(new Set(tags.filter((tag) => typeof tag === 'string' && tag.length > 0)))
  if (unique.length <= CACHE_TAG_STORE_MAX_TAGS) return unique

  const dropped = unique.length - CACHE_TAG_STORE_MAX_TAGS
  incrementMetric('cache_tags_truncated_total', {})
  logger.warn('cache_tags_truncated', {
    snapshotKey,
    kept: CACHE_TAG_STORE_MAX_TAGS,
    dropped,
    attempted: unique.length,
  })
  return unique.slice(0, CACHE_TAG_STORE_MAX_TAGS)
}

/**
 * Snapshot generation service for creating pre-computed JSON snapshots
 * of published content with resolved relations and localized fields.
 *
 * These snapshots are designed to be stored in KV for fast public API access.
 */
export const snapshotService = {
  async getCollectionContext(
    db: Database,
    collectionSlug: string,
    tenantId: string | undefined,
    preloadedCollection?: CollectionSnapshotSeed
  ): Promise<CollectionSnapshotSeed | null> {
    if (preloadedCollection) {
      return preloadedCollection
    }

    const collection = await collectionsRepository.findBySlug(db, collectionSlug, tenantId)
    return collection ?? null
  },

  /**
   * Generate a list snapshot of all published entries in a collection.
   *
   * This snapshot includes:
   * - Collection metadata (id, name, slug)
   * - All published entries with localized fields flattened to the target locale
   * - Relations resolved to depth 1
   * - Total count and generation timestamp
   *
   * @param db - Database instance
   * @param collectionSlug - Slug of the collection to generate snapshot for
   * @param locale - Locale to flatten localized fields to
   * @param tenantId - Optional tenant ID for tenant context metadata
   * @returns List snapshot structure ready for KV storage
   */
  async generateListSnapshot(
    db: Database,
    collectionSlug: string,
    locale: string,
    tenantId?: string,
    pagination?: { page?: number; perPage?: number },
    queryOptions?: {
      extraConditions?: SQL[]
      orderByClause?: SQL
    },
    collection?: CollectionSnapshotSeed
  ): Promise<ListSnapshot | null> {
    const collectionContext = await snapshotService.getCollectionContext(
      db,
      collectionSlug,
      tenantId,
      collection
    )

    const collectionData = collectionContext
    if (!collectionData) {
      return null
    }

    const now = new Date().toISOString()
    const { rows: visibleEntries } = await entriesRepository.findVisibleByCollection(db, {
      collectionId: collectionData.id,
      now,
      page: Math.max(1, pagination?.page ?? 1),
      perPage: Math.min(100, Math.max(1, pagination?.perPage ?? 20)),
      skipCount: true,
      ...queryOptions,
    })

    const relationState = { hasRelationTargets: false }
    const includeTarget = (entry: EntryRow) => {
      relationState.hasRelationTargets = true
      return isEntryVisibleAtRequestTime(entry, now)
    }

    // Resolve relation fields in batch across all visible entries (depth 1 for list snapshots)
    const populatedEntries =
      typeof relationsResolver.populateMany === 'function'
        ? await relationsResolver.populateMany(
            db,
            visibleEntries,
            [],
            1,
            1,
            new Set(),
            tenantId,
            includeTarget
          )
        : await Promise.all(
            visibleEntries.map((entry) =>
              relationsResolver.populate(db, entry, [], 1, 1, new Set(), tenantId, includeTarget)
            )
          )

    // Flatten localized fields to the target locale (index built once per collection)
    const localeFieldIndex = buildLocaleFieldIndex(collectionData.fields)
    const processedEntries = populatedEntries.map((populated) => {
      const flattenedData = flattenLocaleFields(
        populated.data,
        collectionData.fields,
        locale,
        collectionData.defaultLocale,
        localeFieldIndex
      )

      return {
        id: populated.id,
        slug: populated.slug,
        data: flattenedData,
        version: populated.version,
        createdAt: populated.createdAt,
        updatedAt: populated.updatedAt,
      }
    })

    return {
      collection: {
        id: collectionData.id,
        name: collectionData.name,
        slug: collectionData.slug,
      },
      locale,
      entries: processedEntries,
      generatedAt: new Date().toISOString(),
      total: processedEntries.length,
      ...(tenantId && { tenantId }),
      ...(relationState.hasRelationTargets && { hasRelationTargets: true as const }),
    }
  },

  /**
   * Generate a single entry snapshot with full detail.
   *
   * This snapshot includes:
   * - Collection metadata (id, name, slug)
   * - Single published entry with localized fields flattened to the target locale
   * - Relations resolved to depth 2 (more detail than list snapshots)
   * - Generation timestamp
   *
   * @param db - Database instance
   * @param collectionSlug - Slug of the collection
   * @param entryIdOrSlug - Entry ID or slug to generate snapshot for
   * @param locale - Locale to flatten localized fields to
   * @param tenantId - Optional tenant ID for tenant context metadata
   * @returns Entry snapshot structure ready for KV storage, or null if not found
   */
  async generateEntrySnapshot(
    db: Database,
    collectionSlug: string,
    entryIdOrSlug: string,
    locale: string,
    tenantId?: string,
    queryPattern?: {
      populate?: string[]
      depth?: number
    },
    collection?: CollectionSnapshotSeed
  ): Promise<EntrySnapshot | null> {
    const collectionData = await snapshotService.getCollectionContext(
      db,
      collectionSlug,
      tenantId,
      collection
    )
    if (!collectionData) {
      return null
    }

    // Lookup: UUIDs prefer findById, slugs prefer slug lookup (1 query on hit),
    // with a miss fallback for legacy short ids. Non-UUID callers (e.g. "e1"
    // in tests, singleton entry.id which is a UUID) resolve in one trip.
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    const isUuid = UUID_RE.test(entryIdOrSlug)
    let entry = isUuid
      ? await entriesRepository.findById(db, entryIdOrSlug, tenantId)
      : await entriesRepository.findByCollectionAndSlug(
          db,
          collectionData.id,
          entryIdOrSlug,
          tenantId
        )
    if (!entry) {
      // Miss fallback: the other shape (covers legacy short ids).
      entry = isUuid
        ? await entriesRepository.findByCollectionAndSlug(
            db,
            collectionData.id,
            entryIdOrSlug,
            tenantId
          )
        : await entriesRepository.findById(db, entryIdOrSlug, tenantId)
    }
    if (entry && entry.collectionId !== collectionData.id) {
      entry = undefined
    }

    if (!entry) {
      return null
    }

    const now = new Date().toISOString()
    if (!isEntryVisibleAtRequestTime(entry, now)) {
      return null
    }

    const relationState = { hasRelationTargets: false }
    const includeTarget = (target: EntryRow) => {
      relationState.hasRelationTargets = true
      return isEntryVisibleAtRequestTime(target, now)
    }

    let populated = entry
    if (queryPattern) {
      const maxDepth = Math.min(Math.max(queryPattern.depth ?? 1, 1), 3)
      const requestedFields = queryPattern.populate ?? []
      if (requestedFields.length > 0) {
        const relationFields =
          requestedFields.length === 1 && requestedFields[0] === '*' ? [] : requestedFields
        populated = await populateSingleEntry(db, entry, relationFields, maxDepth, tenantId, includeTarget)
      }
    } else {
      // Preserve historical behavior when no explicit query pattern is provided.
      populated = await populateSingleEntry(db, entry, [], 2, tenantId, includeTarget)
    }

    // Flatten localized fields to the target locale
    const flattenedData = flattenLocaleFields(
      populated.data,
      collectionData.fields,
      locale,
      collectionData.defaultLocale
    )

    return {
      collection: {
        id: collectionData.id,
        name: collectionData.name,
        slug: collectionData.slug,
      },
      locale,
      entry: {
        id: entry.id,
        slug: entry.slug,
        data: flattenedData,
        version: entry.version,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
      },
      generatedAt: new Date().toISOString(),
      ...(tenantId && { tenantId }),
      ...(relationState.hasRelationTargets && { hasRelationTargets: true as const }),
    }
  },

  /**
   * Generate cache tag strings for a snapshot.
   *
   * Cache tags enable tag-based invalidation. When content changes,
   * we can identify all affected snapshots by their tags and invalidate them.
   *
   * Tags generated:
   * - `collection:{collectionId}` — always included, for collection-wide invalidation
   * - `entry:{entryId}` — included for entry-specific snapshots
   * - `locale:{locale}` — included for locale-specific snapshots
   *
   * @param collectionId - Collection ID
   * @param entryId - Entry ID (optional, for entry-specific snapshots)
   * @param locale - Locale code (optional, for locale-specific snapshots)
   * @returns Array of cache tag strings
   */
  generateCacheTags(collectionId: string, entryId?: string, locale?: string): string[] {
    const tags = [`collection:${collectionId}`]

    if (entryId) {
      tags.push(`entry:${entryId}`)
    }

    if (locale) {
      tags.push(`locale:${locale}`)
    }

    return tags
  },

  /**
   * Store cache tags in the database for a snapshot BASE key.
   *
   * This method:
   * 1. Deletes existing cache_tags rows for this snapshotKey (to handle updates)
   * 2. Inserts new cache_tag rows for each tag
   *
   * The snapshotKey MUST be the stable base key (tenant-scoped, without the
   * `v{version}:` prefix). Versioned keys change on every invalidation, so
   * storing tags against them orphans rows on each version bump; base keys
   * let re-stores replace the prior rows in place.
   *
   * `tenant_id` is populated for every row written (DEFECT 3): callers pass
   * keys shaped `{tenantScope}:snapshot:...`, where tenantScope is either a
   * real tenant id or the literal 'global' sentinel. An explicit
   * `options.tenantId` wins; otherwise the scope is derived from the key
   * prefix. Genuinely unscoped rows (unrecognized key shape, legacy
   * `snapshot:...` keys, 'global' scope) stay NULL — they must not masquerade
   * as a tenant's rows. Backward compatibility: rows written before this fix
   * (and the 0033 backfill's unmatched tail, which it stamped 'global') are
   * NULL-or-'global', so any tenant-scoped purge MUST keep matching on tags
   * too; no reader may assume tenant_id is fully populated.
   *
   * @param db - Database instance
   * @param snapshotKey - Stable base KV key of the snapshot (no version prefix)
   * @param tags - Array of cache tag strings to associate with this snapshot
   * @param options.tenantId - Tenant scope when the caller already knows it
   */
  async storeCacheTags(
    db: Database,
    snapshotKey: string,
    tags: string[],
    options?: { tenantId?: string | null }
  ): Promise<void> {
    const hasBatch = typeof (db as unknown as { batch?: unknown }).batch === 'function'
    const now = new Date().toISOString()
    // An explicit option always wins — including an explicit "unscoped" signal
    // ('global'/''/null), which must fall to NULL instead of re-deriving a
    // tenant from the key prefix.
    const explicit = options?.tenantId
    const tenantId =
      explicit === undefined ? deriveTenantScope(snapshotKey) : normalizeCacheTagTenantScope(explicit)
    const rows = dedupeWithinTagBudget(tags, snapshotKey).map((tag) => ({
      id: crypto.randomUUID(),
      tag,
      snapshotKey,
      createdAt: now,
      tenantId,
    }))
    const deleteBuilder = db.delete(cacheTags).where(eq(cacheTags.snapshotKey, snapshotKey))
    if (rows.length === 0) {
      await deleteBuilder
      return
    }
    const insertBuilder = db.insert(cacheTags).values(rows)
    // Atomic replace when the driver supports batch; else sequential delete-then-insert.
    if (hasBatch) {
      await (db as unknown as { batch: (q: unknown[]) => Promise<unknown> }).batch([
        deleteBuilder,
        insertBuilder,
      ])
      return
    }
    // Delete existing cache tags for this snapshot key
    await deleteBuilder
    await insertBuilder
  },

  /**
   * Get all snapshot keys associated with a cache tag.
   *
   * This is used for cache invalidation: when content changes, we query
   * for all snapshots that have the relevant tag, and invalidate them from KV.
   *
   * BOUNDED (DEFECT 2): at most `CACHE_TAG_PURGE_INDEX_MAX_KEYS` distinct keys,
   * optionally confined to a tenant scope. Truncation is loud (warn + counter) but
   * NOT visible in this signature — callers that must act on it (invalidateByTags)
   * use `getSnapshotKeysForPurge`, which returns `{ keys, truncated }`.
   *
   * @param db - Database instance
   * @param tag - Cache tag to query (e.g., 'collection:articles', 'entry:abc123')
   * @param options.tenantScope - Optional tenant id to confine the read to
   * @returns Array of unique snapshot keys, capped
   */
  async getSnapshotKeysByTag(
    db: Database,
    tag: string,
    options?: CacheTagPurgeReadOptions
  ): Promise<string[]> {
    const result = await readPurgeIndex(db, [tag], options)
    return result.keys
  },

  /**
   * Get all snapshot keys associated with any of the provided cache tags.
   * Tags are chunked (CACHE_TAG_PURGE_TAG_CHUNK_SIZE/query) to respect D1/SQLite
   * variable limits, and the ACCUMULATED distinct key set is capped — the cap is
   * on the total fan-out, not per statement, because the fan-out is the cost an
   * attacker controls. See `getSnapshotKeysByTag` for the truncation contract.
   */
  async getSnapshotKeysByTags(
    db: Database,
    tags: string[],
    options?: CacheTagPurgeReadOptions
  ): Promise<string[]> {
    const result = await readPurgeIndex(db, tags, options)
    return result.keys
  },

  /**
   * Bounded, tenant-confined purge-index read that REPORTS overflow.
   *
   * This is what an invalidation sweep must use: a purge that stopped on the cap
   * left unseen keys at their old version counter, and reporting it as complete is
   * the same "could not do the work" disguised as "there was nothing to do" that
   * `failedKeys` exists to prevent.
   */
  async getSnapshotKeysForPurge(
    db: Database,
    tags: string[],
    options?: CacheTagPurgeReadOptions
  ): Promise<CacheTagPurgeReadResult> {
    return readPurgeIndex(db, tags, options)
  },
}

/** Matches legacy versioned keys: `v1:snapshot:...` or `tenant:v1:snapshot:...`. */
const VERSIONED_KEY_RE = /^(?:[^:]+:)?v\d+:/

/** Rows removed per DELETE statement in the tag sweep (bounded by SQLite variable limits). */
export const CACHE_TAG_SWEEP_CHUNK_SIZE = 200
/** Candidate rows read per scan batch while hunting legacy versioned-key rows. */
export const CACHE_TAG_SWEEP_SCAN_BATCH_SIZE = 500
/** Hard per-run deletion budget: the cron must never drain the table unboundedly. */
export const CACHE_TAG_SWEEP_MAX_DELETIONS = 5000
/** Cap on scan batches per run so a table full of near-miss keys cannot spin. */
export const CACHE_TAG_SWEEP_MAX_SCAN_BATCHES = 10
const CACHE_TAG_SWEEP_MAX_INSPECTED = 10_000

function clampPositive(value: number | undefined, fallback: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) return fallback
  return Math.min(Math.floor(value), max)
}

function resultChanges(result: unknown): number | undefined {
  const candidate = result as
    | { meta?: { changes?: unknown }; changes?: unknown }
    | null
    | undefined
  if (typeof candidate?.meta?.changes === 'number') return candidate.meta.changes
  if (typeof candidate?.changes === 'number') return candidate.changes
  return undefined
}

export interface CacheTagSweepOptions {
  /** Age threshold for stale rows (floor 3600s). */
  maxAgeSeconds?: number
  /** Rows deleted per DELETE statement. */
  chunkSize?: number
  /** Candidate rows read per legacy scan batch. */
  scanBatchSize?: number
  /** Total rows this run may delete before it stops and reports `truncated`. */
  maxDeletions?: number
  /** Legacy scan batches allowed before the run stops. */
  maxScanBatches?: number
}

export interface CacheTagSweepResult {
  /** Rows deleted by this run (aged + legacy). */
  deleted: number
  agedDeleted: number
  legacyDeleted: number
  /** Legacy candidate rows inspected. */
  scanned: number
  /** True when the run stopped on a budget/cap with work possibly remaining. */
  truncated: boolean
}

/**
 * Prune orphaned cache_tags rows. Intended for a periodic (cron) trigger.
 *
 * Two classes of orphans are removed:
 * 1. Rows older than maxAgeSeconds (default 24h). KV snapshots expire at
 *    <= 3600s, so a tag row that has not been refreshed within the window no
 *    longer points at a live snapshot.
 * 2. Legacy rows stored against VERSIONED keys (`v{n}:` prefix). Tags are now
 *    stored against stable base keys, so versioned-key rows can never be
 *    replaced by a re-store and would accumulate forever.
 *
 * Bounded by construction (DEFECT 2): every DELETE carries a LIMIT-ed
 * `id IN (SELECT … LIMIT n)` subquery or an explicit id chunk, the legacy scan
 * pages with an `id` keyset cursor instead of materializing the whole match
 * set, and the whole run stops once `maxDeletions` rows have gone. Remaining
 * backlog is picked up by the next cron tick (`truncated: true` reports it).
 * The aged DELETE and the scan ORDER BY both ride the
 * `cache_tags_created_at_idx` / primary-key indexes added in 0035.
 *
 * @param db - Database instance
 * @returns Deleted counts plus truncation state (counts are best-effort when
 *          the driver reports no change count)
 */
export async function sweepCacheTags(
  db: Database,
  options?: CacheTagSweepOptions
): Promise<CacheTagSweepResult> {
  const maxAgeSeconds = Math.max(3600, options?.maxAgeSeconds ?? 86400)
  const chunkSize = clampPositive(options?.chunkSize, CACHE_TAG_SWEEP_CHUNK_SIZE, 1000)
  const scanBatchSize = clampPositive(
    options?.scanBatchSize,
    CACHE_TAG_SWEEP_SCAN_BATCH_SIZE,
    2000
  )
  const maxScanBatches = clampPositive(
    options?.maxScanBatches,
    CACHE_TAG_SWEEP_MAX_SCAN_BATCHES,
    500
  )
  const cutoff = new Date(Date.now() - maxAgeSeconds * 1000).toISOString()
  let budget = clampPositive(options?.maxDeletions, CACHE_TAG_SWEEP_MAX_DELETIONS, 200_000)
  let agedDeleted = 0
  let legacyDeleted = 0
  let scanned = 0
  let truncated = false

  // 1. Age-based prune, LIMIT-ed chunks of the created_at index range.
  while (budget > 0) {
    const take = Math.min(chunkSize, budget)
    const result = await db
      .delete(cacheTags)
      .where(
        sql`${cacheTags.id} IN (SELECT ${cacheTags.id} FROM ${cacheTags} WHERE ${cacheTags.createdAt} < ${cutoff} ORDER BY ${cacheTags.createdAt} ASC LIMIT ${take})`
      )
    const changed = resultChanges(result) ?? 0
    agedDeleted += changed
    budget -= changed
    if (changed < take) break
    if (budget === 0) truncated = true
  }

  // 2. Legacy versioned-key rows, paged by id keyset cursor. Rows INSPECTED
  //    are budgeted (W5-03 P3): the previous SQL LIKE prefilter let SQLite
  //    step the whole PK range evaluating LIKE per non-matching row until
  //    `scanBatchSize` MATCHES accumulated — inspected count was unbounded
  //    and the cursor reset each run re-stepped every survivor. Paging raw
  //    rows by id bounds stepped rows to exactly what LIMIT returns; the
  //    orphan filter already runs in JS below.
  if (budget > 0) {
    let cursor = ''
    let inspected = 0
    for (let batch = 0; batch < maxScanBatches && budget > 0; batch++) {
      if (inspected >= CACHE_TAG_SWEEP_MAX_INSPECTED) {
        truncated = true
        break
      }
      const rows = await db
        .select({ id: cacheTags.id, snapshotKey: cacheTags.snapshotKey })
        .from(cacheTags)
        .where(gt(cacheTags.id, cursor))
        .orderBy(cacheTags.id)
        .limit(Math.min(scanBatchSize, CACHE_TAG_SWEEP_MAX_INSPECTED - inspected))
      if (rows.length === 0) break
      inspected += rows.length
      const lastRow = rows[rows.length - 1]
      if (lastRow) cursor = lastRow.id
      scanned += rows.length

      const orphanIds = rows
        .filter((row) => VERSIONED_KEY_RE.test(row.snapshotKey))
        .map((row) => row.id)
      let deletedFromBatch = 0
      for (let i = 0; i < orphanIds.length && budget > 0; i += chunkSize) {
        const room = Math.min(chunkSize, budget)
        const chunk = orphanIds.slice(i, i + room)
        const result = await db.delete(cacheTags).where(inArray(cacheTags.id, chunk))
        legacyDeleted += resultChanges(result) ?? chunk.length
        budget -= chunk.length
        deletedFromBatch += chunk.length
      }
      // Orphans we could not remove because the run budget ran out.
      if (deletedFromBatch < orphanIds.length) truncated = true
      // Scan cap reached with a full batch still outstanding.
      if (rows.length === scanBatchSize && batch === maxScanBatches - 1) truncated = true
    }
  }

  return {
    deleted: agedDeleted + legacyDeleted,
    agedDeleted,
    legacyDeleted,
    scanned,
    truncated,
  }
}
