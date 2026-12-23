import { and, eq, gt, inArray, like, or, sql, type SQL } from 'drizzle-orm'
import { publicEntryStatuses } from '@/shared/schemas/entry'
import { collectionsRepository } from '@/collections/collections.repository'
import type { Database } from '@/database/db'
import { cacheTags } from '@/database/schema'
import { entriesRepository, type EntryRow } from '@/entries/entries.repository'
import {
  newPopulateBudget,
  PUBLIC_POPULATE_MAX_RELATION_ROWS,
  PUBLIC_POPULATE_MAX_RELATION_STATEMENTS,
  relationsResolver,
  type PopulatedEntry,
  type RelationTargetFilter,
} from '@/relations/relations.resolver'
import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'
import { buildLocaleFieldIndex, flattenLocaleFields } from '@/shared/locale'

/**
 * Ticket 6b (MAIN readPurgeIndex parity): a tag purge must never materialize
 * an unbounded key set. Filter-hash snapshot keys are caller-mintable, so
 * rows under one tag grow without limit; the read caps at 500 distinct keys
 * with a limit+1 sentinel row proving overflow (loudly logged + metered).
 */
const CACHE_TAG_PURGE_INDEX_MAX_KEYS = 500
const CACHE_TAG_STORE_MAX_TAGS = 64

function warnPurgeReadTruncated(tagCount: number, kept: number, scanned: number): void {
  incrementMetric('cache_tags_purge_read_truncated_total', {})
  logger.warn('cache_tags_purge_read_truncated', {
    tags: tagCount,
    kept,
    scanned,
    limit: CACHE_TAG_PURGE_INDEX_MAX_KEYS,
    detail:
      'purge index read hit its cap; snapshot keys beyond it were NOT invalidated by this purge',
  })
}

function dedupeWithinTagBudget(tags: string[], snapshotKey: string): string[] {
  const unique = Array.from(new Set(tags.filter((tag) => typeof tag === 'string' && tag.length > 0)))
  if (unique.length <= CACHE_TAG_STORE_MAX_TAGS) return unique
  incrementMetric('cache_tags_truncated_total', {})
  logger.warn('cache_tags_truncated', {
    snapshotKey,
    kept: CACHE_TAG_STORE_MAX_TAGS,
    dropped: unique.length - CACHE_TAG_STORE_MAX_TAGS,
    attempted: unique.length,
  })
  return unique.slice(0, CACHE_TAG_STORE_MAX_TAGS)
}

interface ListSnapshot {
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
  // R27 P2: populate degraded under the public budget (MAIN parity).
  populateTruncated?: true
}

interface EntrySnapshot {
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
  // R27 P2: populate degraded under the public budget (MAIN parity).
  populateTruncated?: true
}

interface SnapshotCacheTtls {
  dynamicTTL: number
  browserTTL: number
  cdnTTL: number
}

type CollectionSnapshotSeed = {
  id: string
  slug: string
  name: string
  fields: Array<{ name: string; localizable: boolean }>
  defaultLocale: string
}

async function populateSingleEntry(
  db: Database,
  entry: EntryRow,
  fieldNames: string[],
  maxDepth: number,
  tenantId: string | undefined,
  includeTarget: RelationTargetFilter
): Promise<PopulatedEntry> {
  if (typeof relationsResolver.populateMany === 'function') {
    // R27 P2 (MAIN parity): run under the tight public budget and surface
    // degradation on the entry instead of dropping the truncation signal.
    const budget = newPopulateBudget(
      PUBLIC_POPULATE_MAX_RELATION_STATEMENTS,
      PUBLIC_POPULATE_MAX_RELATION_ROWS
    )
    const [populated] = await relationsResolver.populateMany(
      db,
      [entry],
      fieldNames,
      1,
      maxDepth,
      new Set(),
      tenantId,
      includeTarget,
      budget
    )
    const result = populated ?? entry
    if (budget.truncated) {
      return { ...result, populateTruncated: true } as PopulatedEntry
    }
    return result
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

  // Mirrors buildPublicVisibilityConditions (entries/visibility.ts): a
  // 'scheduled' row with no publishAt has no window to be due against, and
  // the admin REST PUT can produce that state. publishAt && alone would let
  // it through, desynchronising this copy from the SQL predicate that hides it.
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

const ENTRY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function findEntryInCollection(
  db: Database,
  collectionId: string,
  entryIdOrSlug: string,
  tenantId: string | undefined
): Promise<EntryRow | undefined> {
  const isUuid = ENTRY_UUID_RE.test(entryIdOrSlug)
  let entry = isUuid
    ? await entriesRepository.findById(db, entryIdOrSlug, tenantId)
    : await entriesRepository.findByCollectionAndSlug(db, collectionId, entryIdOrSlug, tenantId)

  if (!entry) {
    entry = isUuid
      ? await entriesRepository.findByCollectionAndSlug(db, collectionId, entryIdOrSlug, tenantId)
      : await entriesRepository.findById(db, entryIdOrSlug, tenantId)
  }

  if (!entry || entry.collectionId !== collectionId) {
    return undefined
  }
  return entry
}

async function populateEntryForSnapshot(
  db: Database,
  entry: EntryRow,
  queryPattern: { populate?: string[]; depth?: number } | undefined,
  tenantId: string | undefined,
  includeTarget: RelationTargetFilter
): Promise<PopulatedEntry> {
  if (!queryPattern) {
    return populateSingleEntry(db, entry, [], 2, tenantId, includeTarget)
  }

  const requestedFields = queryPattern.populate ?? []
  if (requestedFields.length === 0) {
    return entry
  }

  const maxDepth = Math.min(Math.max(queryPattern.depth ?? 1, 1), 3)
  const relationFields =
    requestedFields.length === 1 && requestedFields[0] === '*' ? [] : requestedFields
  return populateSingleEntry(db, entry, relationFields, maxDepth, tenantId, includeTarget)
}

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

    const { rows: visibleEntries, total: matchingTotal } =
      await entriesRepository.findVisibleByCollection(db, {
        collectionId: collectionData.id,
        page: Math.max(1, pagination?.page ?? 1),
        perPage: Math.min(100, Math.max(1, pagination?.perPage ?? 20)),
        ...queryOptions,
      })

    const listNow = new Date().toISOString()
    const relationState = { hasRelationTargets: false }
    const includeTarget = (target: EntryRow) => {
      relationState.hasRelationTargets = true
      return isEntryVisibleAtRequestTime(target, listNow)
    }
    const populateBudget = newPopulateBudget(
      PUBLIC_POPULATE_MAX_RELATION_STATEMENTS,
      PUBLIC_POPULATE_MAX_RELATION_ROWS
    )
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
            includeTarget,
            populateBudget
          )
        : await Promise.all(
            visibleEntries.map((entry) =>
              relationsResolver.populate(db, entry, [], 1, 1, new Set(), tenantId, includeTarget)
            )
          )

    // R27 P2: a budget-degraded list must not be KV-cached as complete —
      // force the no-store marker path and stamp the truncation flag.
      const populateTruncated = populateBudget.truncated
    if (populateTruncated) relationState.hasRelationTargets = true

    const localeFieldIndex = buildLocaleFieldIndex(collectionData.fields)
    const processedEntries = populatedEntries.map((populated) => {
      const flattenedData = flattenLocaleFields(
        populated.data,
        collectionData.fields,
        locale,
        collectionData.defaultLocale,
        undefined,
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
      // R37 P2-13: matching count, not page length (was skipCount).
      total: matchingTotal >= 0 ? matchingTotal : processedEntries.length,
      ...(tenantId && { tenantId }),
      ...(relationState.hasRelationTargets && { hasRelationTargets: true as const }),
      ...(populateTruncated && { populateTruncated: true as const }),
    }
  },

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

    const entry = await findEntryInCollection(db, collectionData.id, entryIdOrSlug, tenantId)
    if (!entry) {
      return null
    }

    const now = new Date().toISOString()
    if (!isEntryVisibleAtRequestTime(entry, now)) {
      return null
    }

    // MAIN parity: predicate pins one request-time `now` for the whole
    // populate and records whether any relation target was included.
    const relationState = { hasRelationTargets: false }
    const includeTarget = (target: EntryRow) => {
      relationState.hasRelationTargets = true
      return isEntryVisibleAtRequestTime(target, now)
    }

    const populated = await populateEntryForSnapshot(db, entry, queryPattern, tenantId, includeTarget)
    const populateTruncated = populated.populateTruncated === true
    if (populateTruncated) relationState.hasRelationTargets = true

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
      ...(populateTruncated && { populateTruncated: true as const }),
    }
  },

  generateCacheTags(
    collectionId: string,
    entryId?: string,
    locale?: string,
    options?: { tenantId?: string; collectionSlug?: string }
  ): string[] {
    const tags = [`collection:${collectionId}`]

    // R14 P1-20: no unscoped slug tag in the purge index (cross-tenant
    // eviction); the id tag + tenant-scoped slug tag below remain.

    if (options?.tenantId) {
      tags.push(`t:${options.tenantId}:c:${collectionId}`)
      if (options?.collectionSlug) {
        tags.push(`t:${options.tenantId}:c:${options.collectionSlug}`)
      }
    }

    if (entryId) {
      tags.push(`entry:${entryId}`)
      if (options?.tenantId) {
        tags.push(`t:${options.tenantId}:e:${entryId}`)
      }
    }

    if (locale) {
      tags.push(`locale:${locale}`)
    }

    return tags
  },

  async storeCacheTags(db: Database, snapshotKey: string, tags: string[]): Promise<void> {
    const now = new Date().toISOString()
    const rows = dedupeWithinTagBudget(tags, snapshotKey).map((tag) => ({
      id: crypto.randomUUID(),
      tag,
      snapshotKey,
      createdAt: now,
    }))
    if (rows.length === 0) return
    // R20 P2-21 (SAAS pattern): DELETE+INSERT refreshes createdAt on
    // every re-store. Insert-or-ignore kept first-seen timestamps, so
    // hot tags aged past the 24h sweep and vanished while still being
    // re-stored. (PUBLIC has no unique (tag, snapshotKey) backstop
    // yet — owner-gated OG-A migration.)
    const hasBatch = typeof (db as unknown as { batch?: unknown }).batch === 'function'
    const deleteBuilder = db.delete(cacheTags).where(eq(cacheTags.snapshotKey, snapshotKey))
    const insertBuilder = db.insert(cacheTags).values(rows)
    if (hasBatch) {
      await (db as unknown as { batch: (q: unknown[]) => Promise<unknown> }).batch([
        deleteBuilder,
        insertBuilder,
      ])
      return
    }
    await deleteBuilder
    await insertBuilder
  },

  async getSnapshotKeysByTag(db: Database, tag: string): Promise<string[]> {
    // R21 P3-24: DISTINCT in SQL (multi-tag path parity) — duplicate rows
    // must not consume the key budget before the JS dedupe sees them.
    const rows = await db
      .selectDistinct({ snapshotKey: cacheTags.snapshotKey })
      .from(cacheTags)
      .where(eq(cacheTags.tag, tag))
      .orderBy(cacheTags.snapshotKey)
      .limit(CACHE_TAG_PURGE_INDEX_MAX_KEYS + 1)

    if (rows.length > CACHE_TAG_PURGE_INDEX_MAX_KEYS) {
      warnPurgeReadTruncated(1, CACHE_TAG_PURGE_INDEX_MAX_KEYS, rows.length)
    }
    const uniqueKeys = new Set(
      rows.slice(0, CACHE_TAG_PURGE_INDEX_MAX_KEYS).map((row) => row.snapshotKey)
    )
    return Array.from(uniqueKeys)
  },

  async getSnapshotKeysByTags(db: Database, tags: string[]): Promise<string[]> {
    const result = await snapshotService.getSnapshotKeysForPurge(db, tags)
    return result.keys
  },

  /**
   * Bounded purge-index read that REPORTS overflow (MAIN parity). A capped
   * read left unseen keys at their old version counter; reporting it complete
   * would disguise "could not do the work" as "nothing to do".
   */
  async getSnapshotKeysForPurge(
    db: Database,
    tags: string[]
  ): Promise<{ keys: string[]; truncated: boolean }> {
    if (tags.length === 0) return { keys: [], truncated: false }
    const uniqueKeys = new Set<string>()
    let scanned = 0
    let truncated = false
    const scannedBudget = CACHE_TAG_PURGE_INDEX_MAX_KEYS * 4
    for (let i = 0; i < tags.length; i += 50) {
      const room = CACHE_TAG_PURGE_INDEX_MAX_KEYS - uniqueKeys.size
      if (room <= 0 || scanned >= scannedBudget) {
        truncated = true
        break
      }
      const chunk = tags.slice(i, i + 50)
      // DISTINCT + ORDER BY in SQL (MAIN parity): duplicate keys shared
      // across 50-tag chunks must not consume the room sentinel, and the
      // truncation decision must be deterministic. The aggregate scanned
      // budget bounds total rows read across chunks, not just per chunk.
      const remainingBudget = scannedBudget - scanned
      const rows = await db
        .selectDistinct({ snapshotKey: cacheTags.snapshotKey })
        .from(cacheTags)
        .where(inArray(cacheTags.tag, chunk))
        .orderBy(cacheTags.snapshotKey)
        .limit(Math.min(room + 1, remainingBudget + 1))
      scanned += rows.length
      if (rows.length > room || scanned > scannedBudget) truncated = true
      for (const row of rows.slice(0, room)) uniqueKeys.add(row.snapshotKey)
      if (scanned > scannedBudget) break
    }
    if (truncated) warnPurgeReadTruncated(tags.length, uniqueKeys.size, scanned)
    return { keys: Array.from(uniqueKeys), truncated }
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
/** Hard per-run ceiling on raw rows stepped by the legacy scan (MAIN parity). */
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
 * `cache_tags_created_at_idx` / primary-key indexes respectively.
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
  //    are budgeted (MAIN parity): the previous SQL LIKE prefilter let
  //    SQLite step the whole PK range evaluating LIKE per non-matching row
  //    until scanBatchSize MATCHES accumulated — inspected count was
  //    unbounded and the per-run cursor reset re-stepped every survivor.
  //    Paging raw rows by id bounds stepped rows to what LIMIT returns;
  //    the orphan filter already runs in JS below.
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
