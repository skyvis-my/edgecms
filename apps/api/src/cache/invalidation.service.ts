import { inArray } from 'drizzle-orm'
import { cacheTags } from '@/database/schema'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import { entriesRepository } from '@/entries/entries.repository'
import { incrementMetric } from '@/observability/metrics'
import { logger } from '@/observability/logger'
import { cdnPurgeService } from './cdn-purge.service'
import { kvService } from './kv.service'
import { snapshotService } from './snapshot.service'

/**
 * Concurrent `incrementVersion` KV writes allowed for one invalidation sweep.
 * A wide `cache_tags` index (see `CACHE_TAG_STORE_MAX_TAGS`, and the public
 * locale validation that keeps it from flooding) otherwise turns a single
 * publish into one KV write per distinct snapshot locale variant, in flight at
 * the same time.
 */
export const INVALIDATION_FANOUT_CONCURRENCY = 10

/** Above this tuple count a sweep is abnormal and must be visible in logs. */
export const INVALIDATION_FANOUT_WARN_AFTER = 200

/**
 * Folded into `failedKeys` when the `cache_tags` read stopped on its cap.
 *
 * A truncated read means keys exist that this sweep NEVER SAW, so their version
 * counters cannot have been bumped. Reporting `invalidatedKeys` alone would let a
 * partial purge certify itself — indistinguishable from a complete one — which is
 * the exact failure mode `failedKeys` was introduced for. Consumers that only
 * check `failedKeys.length > 0` (commands/engine.ts withholds the Cache-Tag-Purge
 * certification on it) therefore behave correctly with no change of their own.
 * Exported so a consumer can tell a truncated fan-out apart from a failed bump.
 */
export const PURGE_INDEX_TRUNCATED_MARKER = '__purge_index_truncated__'

export interface InvalidateByTagsOptions {
  /**
   * Tenant scope (`tenantId`) to confine the purge-index read to.
   *
   * Intentionally optional with NO default. Unattributed (`tenant_id IS NULL`)
   * rows always stay in scope, so supplying this can only EXCLUDE rows positively
   * owned by another tenant; omitting it reproduces today's cross-scope read.
   * `commands/engine.ts` is the caller that has the scope on hand
   * (`ctx.tenantScope ?? tenantScope`) and is the follow-up for this seam.
   */
  tenantScope?: string | null
}

export interface InvalidateByTagsResult {
  /** Snapshot base keys whose version counter moved. */
  invalidatedKeys: string[]
  /** Keys whose bump failed, plus {@link PURGE_INDEX_TRUNCATED_MARKER} on truncation. */
  failedKeys: string[]
  /** True when the purge-index read was capped, i.e. the fan-out is known-partial. */
  truncated: boolean
}

/**
 * Cache Invalidation Service — Tag-based invalidation for content snapshots.
 *
 * This service coordinates cache invalidation triggered by command execution.
 * When content changes (e.g., entry updated, relation linked), the engine calls
 * this service with relevant cache tags, and all affected snapshots are invalidated.
 *
 * Invalidation strategy:
 * 1. Look up all snapshot keys associated with each tag (via cache_tags table)
 * 2. Parse the base key and extract collectionSlug/locale
 * 3. Increment the version counter for that collection+locale
 * 4. Old versioned keys become stale; next read will generate a new snapshot
 *
 * This approach avoids physically deleting keys — KV handles stale key cleanup via TTL.
 */

/**
 * Extract tenant slug, collection slug, and locale from a snapshot key.
 *
 * Snapshot keys follow these patterns:
 * - Single-tenant: `snapshot:{collectionSlug}:{locale}:list`
 * - Multi-tenant: `{tenantSlug}:snapshot:{collectionSlug}:{locale}:list`
 *
 * @param snapshotKey - Base snapshot key (may have tenant and/or version prefix)
 * @returns Object with tenantSlug, collectionSlug, and locale, or null if parsing fails
 */
function parseSnapshotKey(snapshotKey: string): {
  tenantSlug?: string
  collectionSlug: string
  locale: string
} | null {
  let key = snapshotKey

  // Remove version prefix if present at the start
  // Patterns: 'v1:snapshot:...' or 'acme:v1:snapshot:...'
  if (key.match(/^v\d+:/)) {
    // Single-tenant versioned: 'v1:snapshot:...'
    key = key.replace(/^v\d+:/, '')
  } else if (key.match(/^[^:]+:v\d+:/)) {
    // Multi-tenant versioned: 'acme:v1:snapshot:...'
    key = key.replace(/:v\d+:/, ':')
  }

  // Now parse: either 'snapshot:...' or 'tenantSlug:snapshot:...'
  const parts = key.split(':')
  if (!parts || parts.length < 4) {
    return null
  }

  let tenantSlug: string | undefined
  let startIdx = 0

  // If first part is not 'snapshot', it's a tenant slug
  if (parts[0] !== 'snapshot') {
    tenantSlug = parts[0]
    startIdx = 1
  }

  // Now parse: snapshot:{collectionSlug}:{locale}:...
  if (parts[startIdx] !== 'snapshot' || !parts[startIdx + 1] || !parts[startIdx + 2]) {
    return null
  }

  return {
    tenantSlug,
    collectionSlug: parts[startIdx + 1] as string,
    locale: parts[startIdx + 2] as string,
  }
}

/**
 * Resolve the purge index for a set of tags, bounded and optionally scoped.
 *
 * Prefers `getSnapshotKeysForPurge` (reports overflow). The two older entry points
 * stay as fallbacks because `snapshotService` is routinely stubbed with a PARTIAL
 * object in tests (`invalidation.service.fanout.test.ts:9`, `tests/cache/
 * invalidation.service.test.ts:23`), and those seams cannot express truncation —
 * they yield `truncated: false` by construction, which is why the capability check
 * is ordered rather than assumed.
 *
 * `getSnapshotKeysByTag` is called with 2 args when there is no scope, matching the
 * pinned call-shape assertion in `tests/cache/invalidation.service.test.ts:67`.
 */
async function resolvePurgeKeys(
  db: Database,
  tags: string[],
  tenantScope: string | null | undefined
): Promise<{ keys: string[]; truncated: boolean }> {
  if (typeof snapshotService.getSnapshotKeysForPurge === 'function') {
    const result = await snapshotService.getSnapshotKeysForPurge(db, tags, { tenantScope })
    return { keys: result.keys, truncated: result.truncated }
  }
  if (typeof snapshotService.getSnapshotKeysByTags === 'function') {
    return { keys: await snapshotService.getSnapshotKeysByTags(db, tags, { tenantScope }), truncated: false }
  }
  const lists = await Promise.all(
    tags.map((tag) =>
      tenantScope === undefined || tenantScope === null
        ? snapshotService.getSnapshotKeysByTag(db, tag)
        : snapshotService.getSnapshotKeysByTag(db, tag, { tenantScope })
    )
  )
  return { keys: lists.flat(), truncated: false }
}

/**
 * Invalidate all snapshots associated with the given cache tags.
 *
 * For each tag:
 * 1. Query cache_tags table for all associated snapshot keys (bounded + scoped read)
 * 2. Parse keys to extract collection+locale pairs
 * 3. Increment version counter for each unique collection+locale
 * 4. Return list of invalidated keys for logging/debugging
 *
 * Note: Invalidation failures are non-blocking. If a KV write fails, the error
 * is logged and the command execution continues — but the un-bumped snapshot keys
 * are reported through `failedKeys` so callers can distinguish "nothing was
 * invalidated because nothing is indexed under these tags" from "invalidation
 * failed" and MUST NOT certify a purge while `failedKeys` is non-empty.
 *
 * TRUNCATION CONTRACT (DEFECT 2): when the purge-index read stops on
 * `CACHE_TAG_PURGE_INDEX_MAX_KEYS`, `truncated` is true and
 * {@link PURGE_INDEX_TRUNCATED_MARKER} is appended to `failedKeys`. A capped read
 * is a KNOWN-PARTIAL purge: the keys past the cap were never enumerated, so they
 * keep serving until KV TTL plus CDN `stale-if-error`. Callers must treat
 * `failedKeys.length > 0` as "do not certify", exactly as they already do.
 *
 * A read that THROWS is deliberately not caught here. It propagates to the caller,
 * which turns it into an explicit un-certification (`kv_invalidate_threw` in
 * commands/engine.ts) — swallowing it would make "could not read the purge index"
 * look like "nothing to purge".
 *
 * @param db - Database instance (for querying cache_tags)
 * @param kv - KV namespace binding (for incrementing version counters)
 * @param tags - Array of cache tags (e.g., 'collection:articles', 'entry:abc123')
 * @param options.tenantScope - Optional tenant id confining the purge-index read
 * @returns Invalidated (successfully bumped) snapshot keys, the keys whose version
 *          increment failed (plus the truncation marker), and the truncation flag
 */
export async function invalidateByTags(
  db: Database,
  kv: KVNamespace,
  tags: string[],
  options?: InvalidateByTagsOptions
): Promise<InvalidateByTagsResult> {
  if (tags.length === 0) {
    return { invalidatedKeys: [], failedKeys: [], truncated: false }
  }

  // Step 1: Collect the unique snapshot keys affected by these tags, bounded and
  // optionally tenant-scoped. Overflow is detected (limit + 1), never assumed.
  const purgeRead = await resolvePurgeKeys(db, tags, options?.tenantScope)
  const affectedKeys = new Set<string>(purgeRead.keys)

  // Group keys in one pass so each completed bump only visits its own keys.
  const tuples = new Map<
    string,
    { tenantSlug?: string; collectionSlug: string; locale: string; keys: string[] }
  >()
  for (const key of affectedKeys) {
    const parsed = parseSnapshotKey(key)
    if (!parsed) continue
    const tuple = parsed.tenantSlug
      ? `${parsed.tenantSlug}:${parsed.collectionSlug}:${parsed.locale}`
      : `${parsed.collectionSlug}:${parsed.locale}`
    const existing = tuples.get(tuple)
    if (existing) existing.keys.push(key)
    else tuples.set(tuple, { ...parsed, keys: [key] })
  }

  // Step 3: Increment version counter for each tenant+collection+locale tuple.
  const tupleList = [...tuples]
  if (tupleList.length > INVALIDATION_FANOUT_WARN_AFTER) {
    incrementMetric('cache_invalidation_fanout_oversized_total', {})
    logger.warn('cache_invalidation_fanout_oversized', {
      tuples: tupleList.length,
      tags: tags.length,
      threshold: INVALIDATION_FANOUT_WARN_AFTER,
      detail: 'one invalidation is bumping many version counters; check cache_tags cardinality',
    })
  }

  const invalidatedKeys: string[] = []
  const failedKeys: string[] = []
  // Bounded chunks rather than one Promise.all: no tuple may be skipped (a
  // skipped bump leaves stale published content reachable at an old version
  // key), but a wide tag index must not open thousands of concurrent KV writes
  // from a single command.
  for (let i = 0; i < tupleList.length; i += INVALIDATION_FANOUT_CONCURRENCY) {
    await Promise.all(
      tupleList.slice(i, i + INVALIDATION_FANOUT_CONCURRENCY).map(async ([tuple, group]) => {
        const { collectionSlug, locale, tenantSlug, keys } = group
        try {
          await kvService.incrementVersion(kv, collectionSlug, locale, tenantSlug)
          for (const key of keys) invalidatedKeys.push(key)
        } catch (err) {
          logger.error('cache_version_increment_failed', {
            tuple,
            error: err instanceof Error ? err.message : String(err),
          })
          // Report, do not certify: these keys are still reachable at their old
          // version. The caller must treat the containing tags as unconfirmed.
          failedKeys.push(...keys)
          // Continue with remaining invalidations even if one fails
        }
      })
    )
  }

  if (purgeRead.truncated) {
    // Keys past the cap were never enumerated: this fan-out is known-partial, so
    // it must not read as a complete purge to any `failedKeys.length > 0` consumer.
    failedKeys.push(PURGE_INDEX_TRUNCATED_MARKER)
    incrementMetric('cache_invalidation_purge_truncated_total', {})
    logger.error('cache_invalidation_purge_truncated', {
      tags: tags.length,
      keys: affectedKeys.size,
      tuples: tupleList.length,
      bumped: invalidatedKeys.length,
      failed: failedKeys.length - 1,
      tenantScope: options?.tenantScope ?? null,
      detail:
        'purge index read was capped; snapshots beyond the cap still serve the old version and the purge cannot be certified',
    })
  }

  return { invalidatedKeys, failedKeys, truncated: purgeRead.truncated }
}

/**
 * Extract cache tags from a command envelope for invalidation.
 *
 * Maps command types and payloads to the relevant cache tags that should
 * be invalidated after successful command execution.
 *
 * Tag generation rules:
 * - `createEntry` / `updateEntry` / `deleteEntry` → `collection:{collectionId}`, `entry:{entryId}`
 * - `publishNow` / `unpublishNow` / scheduled lifecycle commands → `entry:{entryId}`, `collection:{collectionId}`
 * - `linkRelation` / `unlinkRelation` → `entry:{sourceEntryId}`, `entry:{targetEntryId}`
 * - `bulkUpdate` → Tags for each affected entry
 * - `updateSingleton` → `collection:{collectionId}`
 * - `transaction` → No tags (sub-commands handle their own invalidation)
 *
 * @param commandType - Command type discriminant
 * @param payload - Command-specific payload
 * @param tenantId - Optional tenant scope for entry lookups
 * @returns Array of cache tag strings
 */
export async function extractCacheTagsFromCommand(
  db: Database,
  commandType: string,
  payload: Record<string, unknown>,
  tenantId?: string
): Promise<string[]> {
  const tags = new Set<string>()

  async function resolveCollectionId(): Promise<string | undefined> {
    if (payload.collectionId && typeof payload.collectionId === 'string') {
      return payload.collectionId
    }
    if (payload.entryId && typeof payload.entryId === 'string') {
      const entry = await entriesRepository.findById(db, payload.entryId, tenantId)
      return entry?.collectionId
    }
    if (Array.isArray(payload.entryIds) && payload.entryIds.length > 0) {
      const firstEntryId = payload.entryIds[0]
      if (typeof firstEntryId === 'string') {
        const entry = await entriesRepository.findById(db, firstEntryId, tenantId)
        return entry?.collectionId
      }
    }
    return undefined
  }

  switch (commandType) {
    case 'createEntry':
    case 'updateEntry':
    case 'deleteEntry': {
      const collectionId = await resolveCollectionId()
      if (collectionId) {
        tags.add(`collection:${collectionId}`)
      }
      if (payload.entryId && typeof payload.entryId === 'string') {
        tags.add(`entry:${payload.entryId}`)
      }
      break
    }

    case 'publishNow':
    case 'unpublishNow':
    case 'schedulePublish':
    case 'scheduleUnpublish':
    case 'cancelSchedule': {
      const collectionId = await resolveCollectionId()
      if (collectionId) {
        tags.add(`collection:${collectionId}`)
      }
      if (payload.entryId && typeof payload.entryId === 'string') {
        tags.add(`entry:${payload.entryId}`)
      }
      break
    }

    case 'linkRelation':
    case 'unlinkRelation': {
      if (payload.sourceEntryId && typeof payload.sourceEntryId === 'string') {
        tags.add(`entry:${payload.sourceEntryId}`)
      }
      if (payload.targetEntryId && typeof payload.targetEntryId === 'string') {
        tags.add(`entry:${payload.targetEntryId}`)
      }
      break
    }

    case 'bulkUpdate': {
      if (Array.isArray(payload.entryIds)) {
        for (const entryId of payload.entryIds.slice(0, 100)) {
          if (typeof entryId === 'string') {
            tags.add(`entry:${entryId}`)
          }
        }
      }

      const collectionId = await resolveCollectionId()
      if (collectionId) {
        tags.add(`collection:${collectionId}`)
      }
      break
    }

    case 'updateSingleton': {
      if (payload.collectionId && typeof payload.collectionId === 'string') {
        tags.add(`collection:${payload.collectionId}`)
      }
      break
    }

    case 'transaction':
      // Transaction commands don't have direct tags — sub-commands handle invalidation
      break

    default:
      // Unknown command type — no tags
      break
  }

  return [...tags]
}

/** `cache_tags` rows removed per DELETE statement (matches the tag read chunk). */
export const CACHE_TAG_TEARDOWN_CHUNK_SIZE = 50

/**
 * Purge-index read for a destroy teardown: bounded, and reports whether the cap
 * stopped it. Falls back to the unreporting seam when `snapshotService` is stubbed
 * without `getSnapshotKeysForPurge` (same ordering rationale as
 * {@link resolvePurgeKeys}).
 */
async function resolveTeardownKeys(
  db: Database,
  tags: string[],
  tenantScope?: string
): Promise<{ keys: string[]; truncated: boolean }> {
  // Unscoped callers keep the exact historical 2-arg shape (pinned by tests);
  // scoped callers confine the read to their tenant.
  const options = tenantScope ? { tenantScope } : undefined
  if (typeof snapshotService.getSnapshotKeysForPurge === 'function') {
    const result = options
      ? await snapshotService.getSnapshotKeysForPurge(db, tags, options)
      : await snapshotService.getSnapshotKeysForPurge(db, tags)
    return { keys: result.keys, truncated: result.truncated }
  }
  const keys = options
    ? await snapshotService.getSnapshotKeysByTags(db, tags, options)
    : await snapshotService.getSnapshotKeysByTags(db, tags)
  return { keys, truncated: false }
}

function deletedRowCount(result: unknown): number {
  const candidate = result as { meta?: { changes?: unknown }; changes?: unknown } | null | undefined
  if (typeof candidate?.meta?.changes === 'number') return candidate.meta.changes
  if (typeof candidate?.changes === 'number') return candidate.changes
  return 0
}

export interface CollectionCacheDestroyResult {
  /** Snapshot base keys whose version counter moved (KV blobs age out on TTL). */
  invalidatedKeys: string[]
  /** `cache_tags` mirror rows physically removed for this collection. */
  tagRowsRemoved: number
  /** CDN purge outcome, or `not_attempted` when no env was supplied. */
  cdnPurge: string
  /** Set when part of the teardown could not run. */
  reason?: string
  /**
   * True when either purge-index read stopped on `CACHE_TAG_PURGE_INDEX_MAX_KEYS`:
   * some snapshots of the destroyed collection kept their old version counter and
   * some mirror rows survived. Those rows are still swept by age; the counters are
   * the residue that matters.
   */
  purgeIndexTruncated?: boolean
}

/**
 * Tear down the whole cache family of a collection that no longer exists.
 *
 * `invalidateByTags` is the churn path: it bumps version counters and leaves the
 * `cache_tags` rows for the periodic sweep. A destroyed collection has no future
 * write to refresh those rows, so they would keep the purge index (and the stale
 * payload behind it) alive for the sweep window. This entry point does three
 * things the churn path cannot:
 *
 * 1. bumps every (tenant, collection, locale) version counter the collection is
 *     indexed under, so the cached payload stops being addressable;
 *  2. deletes the `cache_tags` rows resolved from those keys (by snapshot key,
 *     never by tag — `locale:<code>` rows belong to other collections too);
 *  3. purges both edge tag forms the public response carried: `collection:<id>`
 *     (mirror tag) and `collection:<slug>` (response `Cache-Tag`). `locale:<code>`
 *     is deliberately NOT purged: it is zone-wide and shared by every collection,
 *     so purging it would evict unrelated tenants' hot content for one delete.
 *
 * Nothing here may fail the mutation it follows: a missing KV binding or a dead
 * CDN API must leave the operator a loud record, not a rolled-back delete.
 */
export async function destroyCollectionCache(params: {
  db: Database
  kv?: KVNamespace
  env?: Partial<Env>
  collectionId: string
  collectionSlug: string
  /** Confines both purge-index reads to this tenant (W4-03). */
  tenantScope?: string
}): Promise<CollectionCacheDestroyResult> {
  const { db, kv, env, collectionId, collectionSlug, tenantScope } = params
  const mirrorTags = [`collection:${collectionId}`]
  let invalidatedKeys: string[] = []
  let tagRowsRemoved = 0
  let reason: string | undefined
  let purgeIndexTruncated = false

  if (!kv) {
    incrementMetric('collection_cache_destroy_skipped_total', { reason: 'missing_kv_binding' })
    logger.warn('collection_cache_destroy_skipped', {
      reason: 'missing_kv_binding',
      collectionId,
      collectionSlug,
      detail: 'no KV binding: stale snapshots stay reachable until their TTL on this tenant',
    })
    reason = 'missing_kv_binding'
  } else {
    try {
      const result = await invalidateByTags(db, kv, mirrorTags, tenantScope ? { tenantScope } : undefined)
      invalidatedKeys = result.invalidatedKeys
      // A capped read is a known-partial purge. `failedKeys` already carries the
      // marker for certification purposes; record it on the result too so a
      // destroy caller can tell "nothing indexed" from "index too wide to drain".
      purgeIndexTruncated = result.truncated
      if (result.truncated && !reason) reason = 'purge_index_truncated'
    } catch (err) {
      reason = 'kv_invalidate_failed'
      incrementMetric('collection_cache_destroy_skipped_total', { reason })
      logger.error('collection_cache_destroy_failed', {
        collectionId,
        collectionSlug,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  // Purge-index teardown runs even without KV: the rows are D1 state and would
  // otherwise keep pointing at a collection that no longer exists.
  try {
    const teardown = await resolveTeardownKeys(db, mirrorTags, tenantScope)
    const snapshotKeys = teardown.keys
    if (teardown.truncated) {
      purgeIndexTruncated = true
      if (!reason) reason = 'purge_index_truncated'
    }
    for (let i = 0; i < snapshotKeys.length; i += CACHE_TAG_TEARDOWN_CHUNK_SIZE) {
      const chunk = snapshotKeys.slice(i, i + CACHE_TAG_TEARDOWN_CHUNK_SIZE)
      const result = await db.delete(cacheTags).where(inArray(cacheTags.snapshotKey, chunk))
      tagRowsRemoved += deletedRowCount(result) || chunk.length
    }
  } catch (err) {
    logger.error('collection_cache_tag_teardown_failed', {
      collectionId,
      collectionSlug,
      error: err instanceof Error ? err.message : String(err),
    })
  }

  let cdnPurge = 'not_attempted'
  if (env) {
    try {
      const result = await cdnPurgeService.purgeCloudflareCacheTags(env, [
        ...mirrorTags,
        `collection:${collectionSlug}`,
      ])
      cdnPurge = result.outcome
      if (result.skipped) {
        incrementMetric('cdn_purge_skipped_total', {
          reason: result.reason ?? 'unconfigured',
          path: 'collection_destroy',
        })
        logger.warn('cdn_purge_skipped', {
          path: 'collection_destroy',
          reason: result.reason ?? 'unconfigured',
          collectionSlug,
          detail: 'edge cache still holds the deleted collection until TTL',
        })
      }
    } catch (err) {
      cdnPurge = 'failed'
      logger.error('cdn_purge_error', {
        path: 'collection_destroy',
        collectionSlug,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  if (invalidatedKeys.length > 0 || tagRowsRemoved > 0) {
    logger.info('collection_cache_destroyed', {
      collectionSlug,
      invalidatedKeys: invalidatedKeys.length,
      tagRowsRemoved,
      cdnPurge,
      purgeIndexTruncated,
    })
  }

  return {
    invalidatedKeys,
    tagRowsRemoved,
    cdnPurge,
    ...(reason ? { reason } : {}),
    ...(purgeIndexTruncated ? { purgeIndexTruncated } : {}),
  }
}
