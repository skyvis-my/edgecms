import type { Database } from '@/database/db'
import { collectionsRepository } from '@/collections/collections.repository'
import { entriesRepository } from '@/entries/entries.repository'
import { logger } from '@/observability/logger'
import { kvService } from './kv.service'
import { snapshotService } from './snapshot.service'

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
  key = stripVersionPrefix(key)

  // Now parse: either 'snapshot:...' or 'tenantSlug:snapshot:...'
  const parts = key.split(':')
  if (!parts || parts.length < 4) {
    return null
  }

  // If first part is not 'snapshot', it's a tenant slug
  const hasTenant = parts[0] !== 'snapshot'
  const tenantSlug = hasTenant ? parts[0] : undefined
  const snapshotIdx = hasTenant ? 1 : 0

  // Now parse: snapshot:{collectionSlug}:{locale}:...
  if (parts[snapshotIdx] !== 'snapshot' || !parts[snapshotIdx + 1] || !parts[snapshotIdx + 2]) {
    return null
  }

  return {
    tenantSlug,
    collectionSlug: parts[snapshotIdx + 1] as string,
    locale: parts[snapshotIdx + 2] as string,
  }
}

/** Strip a leading ('v1:snapshot:…') or tenant-embedded ('acme:v1:snapshot:…') version prefix. */
function stripVersionPrefix(key: string): string {
  if (key.match(/^v\d+:/)) {
    return key.replace(/^v\d+:/, '')
  }
  if (key.match(/^[^:]+:v\d+:/)) {
    return key.replace(/:v\d+:/, ':')
  }
  return key
}

/**
 * Split a `tenantSlug:collectionSlug:locale` (multi-tenant) or
 * `collectionSlug:locale` (single-tenant) tuple back into its parts.
 * Returns null for any other shape.
 */
function splitTuple(tuple: string): {
  tenantSlug?: string
  collectionSlug: string
  locale: string
} | null {
  const parts = tuple.split(':')
  if (parts.length === 3) {
    return {
      tenantSlug: parts[0],
      collectionSlug: parts[1] as string,
      locale: parts[2] as string,
    }
  }
  if (parts.length === 2) {
    return { collectionSlug: parts[0] as string, locale: parts[1] as string }
  }
  return null
}

/**
 * Invalidate all snapshots associated with the given cache tags.
 *
 * For each tag:
 * 1. Query cache_tags table for all associated snapshot keys
 * 2. Parse keys to extract collection+locale pairs
 * 3. Increment version counter for each unique collection+locale
 * 4. Return list of invalidated keys for logging/debugging
 *
 * Note: Invalidation failures are non-blocking. If KV write fails, the error
 * is logged but does not prevent command execution from succeeding.
 *
 * @param db - Database instance (for querying cache_tags)
 * @param kv - KV namespace binding (for incrementing version counters)
 * @param tags - Array of cache tags (e.g., 'collection:articles', 'entry:abc123')
 * @returns Object with list of invalidated snapshot keys
 */
export async function invalidateByTags(
  db: Database,
  kv: KVNamespace,
  tags: string[]
): Promise<{ invalidatedKeys: string[] }> {
  if (tags.length === 0) {
    return { invalidatedKeys: [] }
  }

  // Step 1: Collect all unique snapshot keys affected by these tags in a single batch query
  const affectedKeysList =
    typeof snapshotService.getSnapshotKeysByTags === 'function'
      ? await snapshotService.getSnapshotKeysByTags(db, tags)
      : (
          await Promise.all(tags.map((tag) => snapshotService.getSnapshotKeysByTag(db, tag)))
        ).flat()
  const affectedKeys = new Set<string>(affectedKeysList)

  // Step 2: Parse keys to extract unique tenant+collection+locale tuples
  const tuples = new Set<string>()
  const parsedKeyCache = new Map<string, ReturnType<typeof parseSnapshotKey>>()
  for (const key of affectedKeys) {
    const parsed = parseSnapshotKey(key)
    parsedKeyCache.set(key, parsed)
    if (parsed) {
      const tuple = parsed.tenantSlug
        ? `${parsed.tenantSlug}:${parsed.collectionSlug}:${parsed.locale}`
        : `${parsed.collectionSlug}:${parsed.locale}`
      tuples.add(tuple)
    }
  }

  // Step 3: Increment version counter for each tenant+collection+locale tuple in parallel.
  const invalidatedKeys: string[] = []
  await Promise.all(
    [...tuples].map((tuple) =>
      incrementTupleVersion(kv, tuple, affectedKeys, parsedKeyCache, invalidatedKeys)
    )
  )

  return { invalidatedKeys }
}

/**
 * Increment the cache version for one tuple and collect every affected
 * snapshot key it covers into `invalidatedKeys`. Failures are logged and
 * swallowed so one bad KV write never aborts the remaining invalidations.
 */
async function incrementTupleVersion(
  kv: KVNamespace,
  tuple: string,
  affectedKeys: Set<string>,
  parsedKeyCache: Map<string, ReturnType<typeof parseSnapshotKey>>,
  invalidatedKeys: string[]
): Promise<void> {
  const split = splitTuple(tuple)
  if (!split) return
  const { tenantSlug, collectionSlug, locale } = split

  try {
    await kvService.incrementVersion(kv, collectionSlug, locale, tenantSlug)
    // Record all keys affected by this tuple for logging
    for (const key of affectedKeys) {
      const parsed = parsedKeyCache.get(key)
      if (
        parsed?.collectionSlug === collectionSlug &&
        parsed?.locale === locale &&
        parsed?.tenantSlug === tenantSlug
      ) {
        invalidatedKeys.push(key)
      }
    }
  } catch (err) {
    const logTuple = tenantSlug
      ? `${tenantSlug}:${collectionSlug}:${locale}`
      : `${collectionSlug}:${locale}`
    logger.error('cache_version_increment_failed', {
      tuple: logTuple,
      error: err instanceof Error ? err.message : String(err),
    })
    // Continue with remaining invalidations even if one fails
  }
}

/**
 * Read the collection id/slug directly from a command payload, falling back to
 * the collection of the first affected entry (`entryId`, else `entryIds[0]`).
 */
async function readCollectionRef(
  db: Database,
  payload: Record<string, unknown>,
  resolvedTenantId: string | undefined
): Promise<{ collectionId?: string; collectionSlug?: string }> {
  const collectionId =
    typeof payload.collectionId === 'string' && payload.collectionId
      ? payload.collectionId
      : await findCollectionIdFromEntryPayload(db, payload, resolvedTenantId)
  const collectionSlug =
    typeof payload.collectionSlug === 'string' && payload.collectionSlug
      ? payload.collectionSlug
      : undefined

  return { collectionId, collectionSlug }
}

/** Collection of the first affected entry (`entryId`, else `entryIds[0]`). */
async function findCollectionIdFromEntryPayload(
  db: Database,
  payload: Record<string, unknown>,
  resolvedTenantId: string | undefined
): Promise<string | undefined> {
  const firstEntryId =
    typeof payload.entryId === 'string' && payload.entryId
      ? payload.entryId
      : Array.isArray(payload.entryIds) && typeof payload.entryIds[0] === 'string'
        ? payload.entryIds[0]
        : undefined
  if (!firstEntryId) return undefined
  const entry = await entriesRepository.findById(db, firstEntryId, resolvedTenantId)
  return entry?.collectionId
}

/**
 * Resolve the collection id/slug referenced by a command payload.
 *
 * Prefers explicit payload fields (`collectionId`, `collectionSlug`), falls
 * back to the collection of the first affected entry, then cross-resolves the
 * missing half through the collections repository (tenant-scoped first, then
 * unscoped). Returns undefined when nothing resolves.
 */
async function resolveCollectionInfo(
  db: Database,
  payload: Record<string, unknown>,
  resolvedTenantId: string | undefined
): Promise<{ id?: string; slug?: string } | undefined> {
  const ref = await readCollectionRef(db, payload, resolvedTenantId)
  let collectionId = ref.collectionId
  let collectionSlug = ref.collectionSlug

  if (collectionId && !collectionSlug) {
    collectionSlug = await findCollectionSlugById(db, collectionId, resolvedTenantId)
  } else if (collectionSlug && !collectionId) {
    collectionId = await findCollectionIdBySlug(db, collectionSlug, resolvedTenantId)
  }

  if (collectionId || collectionSlug) {
    return { id: collectionId, slug: collectionSlug }
  }
  return undefined
}

/** Best-effort tenant-scoped-then-unscoped slug lookup; undefined when unresolvable. */
async function findCollectionSlugById(
  db: Database,
  collectionId: string,
  resolvedTenantId: string | undefined
): Promise<string | undefined> {
  try {
    let col = await collectionsRepository.findById(db, collectionId, resolvedTenantId)
    if (!col && resolvedTenantId) {
      col = await collectionsRepository.findById(db, collectionId)
    }
    return col?.slug
  } catch {
    return undefined
  }
}

/** Best-effort tenant-scoped-then-unscoped id lookup; undefined when unresolvable. */
async function findCollectionIdBySlug(
  db: Database,
  collectionSlug: string,
  resolvedTenantId: string | undefined
): Promise<string | undefined> {
  try {
    let col = await collectionsRepository.findBySlug(db, collectionSlug, resolvedTenantId)
    if (!col && resolvedTenantId) {
      col = await collectionsRepository.findBySlug(db, collectionSlug)
    }
    return col?.id
  } catch {
    return undefined
  }
}

/**
 * Add the collection-scoped cache tags (unscoped and tenant-scoped, both id-
 * and slug-indexed) for a resolved collection.
 */
async function addCollectionTags(
  tags: Set<string>,
  db: Database,
  payload: Record<string, unknown>,
  resolvedTenantId: string | undefined
): Promise<void> {
  const col = await resolveCollectionInfo(db, payload, resolvedTenantId)
  if (!col) return
  // Dual-indexed collection tags (id and slug), plus tenant-scoped twins when
  // the command ran inside a tenant scope. Either half may be unresolved.
  if (col.id) {
    tags.add(`collection:${col.id}`)
  }
  if (col.slug) {
    tags.add(`collection:${col.slug}`)
  }
  if (resolvedTenantId) {
    if (col.id) {
      tags.add(`t:${resolvedTenantId}:c:${col.id}`)
    }
    if (col.slug) {
      tags.add(`t:${resolvedTenantId}:c:${col.slug}`)
    }
  }
}

/**
 * Add an entry-scoped cache tag (`entry:{id}`), plus the tenant-scoped twin
 * (`t:{tenant}:e:{id}`) when a tenant is provided.
 */
function addEntryTags(tags: Set<string>, resolvedTenantId: string | undefined, entryId: unknown) {
  if (entryId && typeof entryId === 'string') {
    tags.add(`entry:${entryId}`)
    if (resolvedTenantId) {
      tags.add(`t:${resolvedTenantId}:e:${entryId}`)
    }
  }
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
  const resolvedTenantId =
    tenantId ?? (typeof payload.tenantId === 'string' ? payload.tenantId : undefined)

  if (commandType === 'transaction') {
    // Transaction commands don't have direct tags — sub-commands handle invalidation
    return []
  }

  if (commandType === 'linkRelation' || commandType === 'unlinkRelation') {
    addEntryTags(tags, undefined, payload.sourceEntryId)
    addEntryTags(tags, undefined, payload.targetEntryId)
    return [...tags]
  }

  // All remaining command shapes resolve to collection + optional entry tags.
  await addCollectionTags(tags, db, payload, resolvedTenantId)

  if (commandType === 'bulkUpdate') {
    // bulkUpdate tags each affected entry directly from the payload list.
    if (Array.isArray(payload.entryIds)) {
      for (const entryId of payload.entryIds.slice(0, 100)) {
        addEntryTags(tags, undefined, entryId)
      }
    }
    return [...tags]
  }

  // Entry-lifecycle commands (create/update/delete/publish/schedule and
  // updateSingleton). Unknown command types fall through here too, but only
  // produce tags when the payload actually carries collection/entry
  // references — resolvers return nothing for anything unresolvable.
  addEntryTags(tags, resolvedTenantId, payload.entryId)
  return [...tags]
}
