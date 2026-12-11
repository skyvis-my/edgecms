import type { Database } from '@/database/db'
import { collectionsRepository } from '@/collections/collections.repository'
import { entriesRepository } from '@/entries/entries.repository'
import { logger } from '@/observability/logger'
import { kvService } from './kv.service'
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

export async function invalidateByTags(
  db: Database,
  kv: KVNamespace,
  tags: string[]
): Promise<{ invalidatedKeys: string[]; failedKeys: string[] }> {
  if (tags.length === 0) {
    return { invalidatedKeys: [], failedKeys: [] }
  }

  const affectedKeysList =
    typeof snapshotService.getSnapshotKeysByTags === 'function'
      ? await snapshotService.getSnapshotKeysByTags(db, tags)
      : (
          await Promise.all(tags.map((tag) => snapshotService.getSnapshotKeysByTag(db, tag)))
        ).flat()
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
  await Promise.all(
    [...tuples].map((tuple) =>
      incrementTupleVersion(kv, tuple, affectedKeys, parsedKeyCache, invalidatedKeys, failedKeys)
    )
  )

  return { invalidatedKeys, failedKeys }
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
