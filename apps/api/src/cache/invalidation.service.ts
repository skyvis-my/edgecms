import type { Database } from '@/database/db'
import { collectionsRepository } from '@/collections/collections.repository'
import { entriesRepository } from '@/entries/entries.repository'
import { logger } from '@/observability/logger'
import { kvService } from './kv.service'
import type { Env } from '@/env'
import { incrementMetric } from '@/observability/metrics'
import { cdnPurgeService } from './cdn-purge.service'
import { snapshotService } from './snapshot.service'


function parseSnapshotKey(snapshotKey: string): {
  tenantSlug?: string
  collectionSlug: string
  locale: string
} | null {
  let key = snapshotKey

  key = stripVersionPrefix(key)

  const parts = key.split(':')
  if (!parts || parts.length < 4) {
    return null
  }

  const hasTenant = parts[0] !== 'snapshot'
  const tenantSlug = hasTenant ? parts[0] : undefined
  const snapshotIdx = hasTenant ? 1 : 0

  if (parts[snapshotIdx] !== 'snapshot' || !parts[snapshotIdx + 1] || !parts[snapshotIdx + 2]) {
    return null
  }

  return {
    tenantSlug,
    collectionSlug: parts[snapshotIdx + 1] as string,
    locale: parts[snapshotIdx + 2] as string,
  }
}

function stripVersionPrefix(key: string): string {
  if (key.match(/^v\d+:/)) {
    return key.replace(/^v\d+:/, '')
  }
  if (key.match(/^[^:]+:v\d+:/)) {
    return key.replace(/:v\d+:/, ':')
  }
  return key
}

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
 * Folded into `failedKeys` when the purge-index read stopped on its cap
 * (MAIN parity): consumers checking only `failedKeys.length` then still
 * refuse to certify a partial purge.
 */
export const PURGE_INDEX_TRUNCATED_MARKER = '__purge_index_truncated__'

export interface InvalidateByTagsResult {
  invalidatedKeys: string[]
  failedKeys: string[]
  /** True when the purge-index read was capped (known-partial fan-out). */
  truncated: boolean
}

export async function invalidateByTags(
  db: Database,
  kv: KVNamespace,
  tags: string[]
): Promise<InvalidateByTagsResult> {
  if (tags.length === 0) {
    return { invalidatedKeys: [], failedKeys: [], truncated: false }
  }

  // Ordered capability check (MAIN parity): partial test doubles that lack
  // the overflow-reporting getter yield `truncated: false` by construction.
  let affectedKeysList: string[]
  let truncated = false
  if (typeof snapshotService.getSnapshotKeysForPurge === 'function') {
    const purgeRead = await snapshotService.getSnapshotKeysForPurge(db, tags)
    affectedKeysList = purgeRead.keys
    truncated = purgeRead.truncated
  } else if (typeof snapshotService.getSnapshotKeysByTags === 'function') {
    affectedKeysList = await snapshotService.getSnapshotKeysByTags(db, tags)
  } else {
    affectedKeysList = (
      await Promise.all(tags.map((tag) => snapshotService.getSnapshotKeysByTag(db, tag)))
    ).flat()
  }
  const affectedKeys = new Set<string>(affectedKeysList)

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

  const invalidatedKeys: string[] = []
  const failedKeys: string[] = []
  // R32 P2 (KV-02): bounded concurrency 10 (MAIN parity).
  const tupleList = [...tuples]
  for (let tupleOffset = 0; tupleOffset < tupleList.length; tupleOffset += 10) {
    await Promise.all(
      tupleList
        .slice(tupleOffset, tupleOffset + 10)
        .map((tuple) =>
          incrementTupleVersion(kv, tuple, affectedKeys, parsedKeyCache, invalidatedKeys, failedKeys)
        )
    )
  }

  if (truncated) failedKeys.push(PURGE_INDEX_TRUNCATED_MARKER)
  return { invalidatedKeys, failedKeys, truncated }
}

async function incrementTupleVersion(
  kv: KVNamespace,
  tuple: string,
  affectedKeys: Set<string>,
  parsedKeyCache: Map<string, ReturnType<typeof parseSnapshotKey>>,
  invalidatedKeys: string[],
  failedKeys: string[]
): Promise<void> {
  const split = splitTuple(tuple)
  if (!split) return
  const { tenantSlug, collectionSlug, locale } = split

  try {
    await kvService.incrementVersion(kv, collectionSlug, locale, tenantSlug)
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
    // Ticket 9: keys under the failed tuple were NOT invalidated — surface
    // them so purge callers can withhold certification (MAIN parity).
    for (const key of affectedKeys) {
      const parsed = parsedKeyCache.get(key)
      if (
        parsed?.collectionSlug === collectionSlug &&
        parsed?.locale === locale &&
        parsed?.tenantSlug === tenantSlug
      ) {
        failedKeys.push(key)
      }
    }
  }
}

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

async function addCollectionTags(
  tags: Set<string>,
  db: Database,
  payload: Record<string, unknown>,
  resolvedTenantId: string | undefined
): Promise<void> {
  const col = await resolveCollectionInfo(db, payload, resolvedTenantId)
  if (!col) return
  if (col.id) {
    tags.add(`collection:${col.id}`)
  }
  // R14 P1-20: the unscoped slug tag is not emitted — `collection:<slug>`
  // is shared by every tenant with that slug, so one tenant's purge
  // evicted another's snapshots. The tenant-scoped slug tag below and
  // the id tag above carry invalidation instead.
  if (resolvedTenantId) {
    if (col.id) {
      tags.add(`t:${resolvedTenantId}:c:${col.id}`)
    }
    if (col.slug) {
      tags.add(`t:${resolvedTenantId}:c:${col.slug}`)
    }
  }
}

function addEntryTags(tags: Set<string>, resolvedTenantId: string | undefined, entryId: unknown) {
  if (entryId && typeof entryId === 'string') {
    tags.add(`entry:${entryId}`)
    if (resolvedTenantId) {
      tags.add(`t:${resolvedTenantId}:e:${entryId}`)
    }
  }
}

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
    return []
  }

  if (commandType === 'linkRelation' || commandType === 'unlinkRelation') {
    addEntryTags(tags, undefined, payload.sourceEntryId)
    addEntryTags(tags, undefined, payload.targetEntryId)
    return [...tags]
  }

  await addCollectionTags(tags, db, payload, resolvedTenantId)

  if (commandType === 'bulkUpdate') {
    if (Array.isArray(payload.entryIds)) {
      for (const entryId of payload.entryIds.slice(0, 100)) {
        addEntryTags(tags, undefined, entryId)
      }
    }
    return [...tags]
  }

  addEntryTags(tags, resolvedTenantId, payload.entryId)
  return [...tags]
}

export interface CollectionCacheDestroyResult {
  invalidatedKeys: string[]
  tagRowsRemoved: number
  cdnPurge: string
  reason?: string
  purgeIndexTruncated?: boolean
}

/**
 * R12 P1-9 (MAIN parity): tear down a deleted collection's public snapshots.
 * Bumps every version counter via invalidateByTags and purges both edge tag
 * forms. The fork purge index has no teardown helper, so cache_tags rows are
 * left for the periodic sweep; the version bumps already make the payloads
 * unreachable. Never throws into the mutation it follows.
 */
export async function destroyCollectionCache(params: {
  db: Database
  kv?: KVNamespace
  env?: Partial<Env>
  collectionId: string
  collectionSlug: string
  tenantScope?: string | null
}): Promise<CollectionCacheDestroyResult> {
  const { db, kv, env, collectionId, collectionSlug } = params
  const mirrorTags = [`collection:${collectionId}`]
  let invalidatedKeys: string[] = []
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
      const result = await invalidateByTags(db, kv, mirrorTags)
      invalidatedKeys = result.invalidatedKeys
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

  let cdnPurge = 'not_attempted'
  if (env) {
    try {
      // R14 P1-20: no unscoped slug edge tag (cross-tenant eviction);
      // the id mirrorTag is the purge unit.
      const result = await cdnPurgeService.purgeCloudflareCacheTags(env, [...mirrorTags])
      cdnPurge = result.success ? 'purged' : 'failed'
      if (!result.success) {
        logger.warn('cdn_purge_skipped', {
          path: 'collection_destroy',
          collectionSlug,
          error: result.error ?? 'purge_not_completed',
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

  if (invalidatedKeys.length > 0) {
    logger.info('collection_cache_destroyed', {
      collectionSlug,
      invalidatedKeys: invalidatedKeys.length,
      cdnPurge,
      purgeIndexTruncated,
    })
  }

  return {
    invalidatedKeys,
    tagRowsRemoved: 0,
    cdnPurge,
    ...(reason ? { reason } : {}),
    ...(purgeIndexTruncated ? { purgeIndexTruncated } : {}),
  }
}
