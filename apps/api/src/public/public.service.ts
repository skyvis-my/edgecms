import { hasSlice, readAsset } from './r2-range'
import { assetsService } from '@/assets/assets.service'
import { CacheMetadataTracker } from '@/cache/cache-metadata'
import { logger } from '@/observability/logger'
import { kvService } from '@/cache/kv.service'
import { snapshotService } from '@/cache/snapshot.service'
import { inArray, sql } from 'drizzle-orm'
import { entries } from '@/database/schema'
import { ftsService } from '@/search/fts.service'
import type { CollectionRow } from '@/collections/collections.repository'
import type { Database } from '@/database/db'
import { computeDynamicTTL } from '@/scheduling/ttl.service'
import type { ParsedFilter, ParsedSort } from '@/public/query-filter'

import { buildDrizzleConditions, buildSortClause, enforceSearchAllowlist, hashFilterParams } from '@/public/query-filter'
import { scheduleDeferredWork } from '@/commands/deferred-work'
import { publicRepository } from './public.repository'
import { isIfNoneMatch, serveByteRangeRequest, buildImmutableNotModifiedResponse } from './http-validators'

const DEFAULT_BROWSER_TTL = 60
const DEFAULT_CDN_TTL = 300

import { generateWeakETag } from './etag'

type EmbeddedSnapshotTtls = {
  dynamicTTL: number
  browserTTL: number
  cdnTTL: number
  etag?: string
}

function toHeaderTtls(dynamicTTL: number): { browserTTL: number; cdnTTL: number } {
  return {
    browserTTL: Math.min(dynamicTTL, DEFAULT_BROWSER_TTL),
    cdnTTL: Math.min(dynamicTTL, DEFAULT_CDN_TTL),
  }
}

function readEmbeddedHeaderTtls(stored: unknown): {
  browserTTL: number
  cdnTTL: number
  etag?: string
} {
  const cache =
    typeof stored === 'object' && stored !== null
      ? (stored as { cache?: unknown }).cache
      : undefined
  if (
    typeof cache === 'object' &&
    cache !== null &&
    typeof (cache as EmbeddedSnapshotTtls).browserTTL === 'number' &&
    typeof (cache as EmbeddedSnapshotTtls).cdnTTL === 'number'
  ) {
    return {
      browserTTL: (cache as EmbeddedSnapshotTtls).browserTTL,
      cdnTTL: (cache as EmbeddedSnapshotTtls).cdnTTL,
      etag: (cache as EmbeddedSnapshotTtls).etag,
    }
  }
  return { browserTTL: DEFAULT_BROWSER_TTL, cdnTTL: DEFAULT_CDN_TTL }
}

function withEmbeddedTtls<T extends object>(
  snapshot: T,
  ttls: EmbeddedSnapshotTtls
): T & { cache: EmbeddedSnapshotTtls } {
  return { ...snapshot, cache: ttls }
}

function stripEmbeddedTtls<T>(stored: T): T {
  if (typeof stored === 'object' && stored !== null && 'cache' in stored) {
    const copy = { ...(stored as Record<string, unknown>) }
    delete copy.cache
    return copy as T
  }
  return stored
}

type PublicCacheMeta = {
  cacheTag: string
  browserTTL: number
  cdnTTL: number
  debugHeaders: Record<string, string>
  etag?: string
  rawJson?: string
  // R43 PE-214: populated snapshots must never be edge-cacheable.
  noStore?: boolean
  // PE-247: populate budget truncated this generation (header surface).
  populateTruncated?: boolean
}
// PE-247: surface populate truncation (MAIN parity) — snapshot builders
// embed populateTruncated on the snapshot; the REST surface must not
// serve the degraded payload indistinguishable from a complete one.
function snapshotPopulateTruncated(snapshot: unknown): boolean {
  return (
    !!snapshot &&
    typeof snapshot === 'object' &&
    (snapshot as { populateTruncated?: unknown }).populateTruncated === true
  )
}


type PublicError = {
  status: number
  message: string
}

type PublicResult<T> = { success: true; data: T } | { success: false; error: PublicError }

type PublicSnapshotResult = PublicResult<{ payload: unknown; cache: PublicCacheMeta }>

// R37 P3 (BL): cap the singleflight map (MAIN parity) — past the cap new
// requests fail open to direct generation instead of growing unbounded.
const MAX_INFLIGHT_SNAPSHOT_REQUESTS = 100
const inflightSnapshotRequests = new Map<string, Promise<PublicSnapshotResult>>()

function dedupeSnapshotRequest(
  key: string,
  factory: () => Promise<PublicSnapshotResult>
): Promise<PublicSnapshotResult> {
  const existing = inflightSnapshotRequests.get(key)
  if (existing) return existing
  if (inflightSnapshotRequests.size >= MAX_INFLIGHT_SNAPSHOT_REQUESTS) {
    return factory()
  }
  const pending = factory().finally(() => {
    if (inflightSnapshotRequests.get(key) === pending) inflightSnapshotRequests.delete(key)
  })
  inflightSnapshotRequests.set(key, pending)
  return pending
}


export function buildPublicCacheTag(
  collection: { id?: string; slug: string },
  locale: string,
  tenantId?: string,
  idOrSlug?: string
): string {
  const tags: string[] = []
  if (tenantId) {
    if (collection.id) {
      tags.push(`t:${tenantId}:c:${collection.id}`)
    }
    tags.push(`t:${tenantId}:c:${collection.slug}`)
  }
  // R14 P1-20: edge tag is the tenant-unique collection id, not the
  // slug (slugs collide across tenants and purge cross-tenant). The
  // slug survives only as a global-mount fallback when neither an id
  // nor a tenant scope is available to tag with.
  if (collection.id) {
    tags.push(`collection:${collection.id}`)
  } else if (!tenantId) {
    tags.push(`collection:${collection.slug}`)
  }
  tags.push(`locale:${locale}`)
  if (idOrSlug) {
    tags.push(`entry:${idOrSlug}`)
  }
  return tags.join(',')
}

function buildCachedPublicResult(
  stored: unknown,
  cacheTag: string,
  tracker: CacheMetadataTracker
): PublicSnapshotResult {
  if (tracker.getStatus() === 'MISS') {
    tracker.recordHit('kv')
  }
  const embeddedTtls = readEmbeddedHeaderTtls(stored)
  const embeddedEtag = embeddedTtls.etag
  // R20 P2-20: subtract snapshot age so a late KV hit cannot re-grant a
  // full TTL past the transition cap (L1 memory already subtracts age).
  const generatedAtRaw =
    typeof stored === 'object' && stored !== null
      ? (stored as { generatedAt?: unknown }).generatedAt
      : undefined
  const generatedMs = typeof generatedAtRaw === 'string' ? Date.parse(generatedAtRaw) : NaN
  const ageSec = Number.isFinite(generatedMs)
    ? Math.max(0, (Date.now() - generatedMs) / 1000)
    : 0
  const remainingTtl = (ttl: number) => (ageSec > 0 ? Math.max(0, Math.floor(ttl - ageSec)) : ttl)
  const browserTTL = remainingTtl(embeddedTtls.browserTTL)
  const cdnTTL = remainingTtl(embeddedTtls.cdnTTL)
  const storedObj =
    typeof stored === 'object' && stored !== null ? (stored as Record<string, unknown>) : null
  const payload = stripEmbeddedTtls(stored)
  let rawJson = (storedObj?.__cleanRawJson as string) || undefined
  if (!rawJson) {
    try {
      rawJson = JSON.stringify(payload)
      if (storedObj) {
        Object.defineProperty(storedObj, '__cleanRawJson', {
          value: rawJson,
          writable: true,
          configurable: true,
          enumerable: false,
        })
      }
    } catch {
      rawJson = undefined
    }
  }
  const etag = embeddedEtag || (storedObj?.__etag as string) || undefined

  return {
    success: true,
    data: {
      payload,
      cache: {
        cacheTag,
        browserTTL,
        cdnTTL,
        etag: etag ?? generateWeakETag(cacheTag, payload),
        rawJson,
        populateTruncated: snapshotPopulateTruncated(payload) || undefined,
        debugHeaders: tracker.toHeaders(),
      },
    },
  }
}

function resolveVariantParam(variantParam: string): string {
  return variantParam.includes('.') ? (variantParam.split('.')[0] ?? variantParam) : variantParam
}

function hasImageTransform(transform: ImageTransformOptions | undefined): boolean {
  return Boolean(
    transform &&
      (transform.width || transform.height || transform.fit || transform.format)
  )
}

async function fetchVariantObject(params: {
  readRange?: string | null
  r2: R2Bucket
  resolved: { key: string; contentType: string; fallbackKey: string; fallbackContentType: string }
}) {
  const { r2, resolved } = params
  let object = await readAsset(r2, resolved.key, params.readRange)
  let contentType = resolved.contentType
  let objectKey = resolved.key
  if (!object && resolved.fallbackKey !== resolved.key) {
    object = await readAsset(r2, resolved.fallbackKey, params.readRange)
    contentType = resolved.fallbackContentType
    objectKey = resolved.fallbackKey
  }
  if (!object) {
    return null
  }
  // R38 P2 (MAIN parity): the bytes' own stored metadata is authoritative
  // for fallback bodies; never the requested transform format.
  const storedType = (object as unknown as { httpMetadata?: { contentType?: unknown } })
    .httpMetadata?.contentType
  return {
    object,
    contentType:
      typeof storedType === 'string' && storedType.length > 0 ? storedType : contentType,
    objectKey,
  }
}

function buildVariantHeaders(params: {
  transform?: ImageTransformOptions
  hasTransform: boolean
  // R40 PE-29: an attempted-but-failed edge transform must not serve raw
  // fallback bytes with immutable caching.
  transformFailed?: boolean
  contentType: string
  assetId: string
  tenantScope: string
}): Record<string, string> {
  const { transform, hasTransform, transformFailed, contentType, assetId, tenantScope } = params
  const headers: Record<string, string> = {
    'Cache-Control': transformFailed ? 'no-store' : 'public, max-age=31536000, immutable',
    'CDN-Cache-Control': transformFailed ? 'no-store' : 'public, max-age=31536000',
    'X-Content-Type-Options': 'nosniff',
    'Vary': 'Origin, Accept, x-edgecms-raw-image',
    'Content-Type': contentType,
    'x-edgecms-cache': 'hit',
    'x-image-transform': hasTransform ? 'fallback' : 'none',
    'Accept-Ranges': 'bytes',
    'Cache-Tag': `t:${tenantScope}:a:${assetId}`,
  }
  if (hasTransform) {
    headers['x-image-transform-params'] = JSON.stringify(transform)
  }
  return headers
}

async function respondToVariantConditionalRequests(params: {
  object: unknown
  headers: Record<string, string>
  cacheTag: string
  ifNoneMatch?: string | null
  rangeHeader?: string | null
  hasTransform: boolean
  request?: Request
  getSlice: (offset: number, length: number) => Promise<unknown>
}): Promise<Response | null> {
  const { object, headers, cacheTag, ifNoneMatch, rangeHeader, hasTransform, request, getSlice } = params

  const objectWithEtag = object as unknown as { httpEtag?: string; etag?: string }
  const etag = objectWithEtag.httpEtag || objectWithEtag.etag
  if (etag) {
    headers.ETag = etag
  }

  const effectiveIfNoneMatch = ifNoneMatch ?? request?.headers.get('if-none-match')
  // R40 PE-29: no-store fallbacks must never answer 304-immutable.
  if (etag && isIfNoneMatch(effectiveIfNoneMatch, etag) && !headers['Cache-Control']?.includes('no-store')) {
    return buildImmutableNotModifiedResponse(cacheTag, etag)
  }

  const effectiveRangeHeader = rangeHeader ?? request?.headers.get('range')
  if (effectiveRangeHeader && !hasTransform) {
    return await serveByteRangeRequest({
      rangeHeader: effectiveRangeHeader,
      ifRange: request?.headers.get('if-range'),
      etag,
      total: (object as unknown as { size?: unknown }).size,
      cacheTag,
      baseHeaders: headers,
      getSlice,
    })
  }
  return null
}

// R33 P2 (#21): MAIN parity populate-name syntax gate (100 = fork
// MAX_VALUE_LEN in query-filter.ts) + codepoint sort + declared binding.
const POPULATE_NAME_REGEX = /^[A-Za-z0-9_-]{1,100}$/

function isPopulateNameSyntax(name: string): boolean {
  return POPULATE_NAME_REGEX.test(name)
}

/** Codepoint compare: locale-aware sorting is not stable across runtimes. */
function compareCodepoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function normalizePopulateQuery(populateParam: string): { cacheToken: string; fieldNames: string[] } {
  const trimmed = populateParam.trim()
  if (!trimmed) {
    return { cacheToken: 'none', fieldNames: [] }
  }

  if (trimmed === '*') {
    return { cacheToken: '*', fieldNames: ['*'] }
  }

  const fieldNames = Array.from(
    new Set(
      trimmed
        .split(',')
        .map((field) => field.trim())
        .filter(isPopulateNameSyntax)
    )
  ).sort(compareCodepoints)

  if (fieldNames.length === 0) {
    return { cacheToken: 'none', fieldNames: [] }
  }

  return { cacheToken: fieldNames.join(','), fieldNames }
}

/**
 * Bounds a populate list to names the collection actually declares (MAIN
 * parity): unknown names resolve nothing yet used to mint their own
 * snapshot key, letting one IP inflate KV cardinality and write volume.
 */
function bindPopulateToCollection(
  requested: { cacheToken: string; fieldNames: string[] },
  collection: { fields?: unknown } | null | undefined
): { cacheToken: string; fieldNames: string[] } {
  if (requested.fieldNames.length === 0 || requested.fieldNames[0] === '*') {
    return requested
  }
  const declared = collection?.fields
  if (!Array.isArray(declared)) return requested

  const declaredNames = new Set(
    declared
      .map((definition) => (definition as { name?: unknown })?.name)
      .filter((name): name is string => typeof name === 'string')
  )
  const kept = requested.fieldNames.filter((name) => declaredNames.has(name))
  if (kept.length === 0) {
    return { cacheToken: 'none', fieldNames: [] }
  }
  return { cacheToken: kept.join(','), fieldNames: kept }
}

export type ImageTransformOptions = {
  width?: number
  height?: number
  fit?: 'scale-down' | 'contain' | 'cover' | 'crop' | 'pad'
  format?: 'auto' | 'webp' | 'avif' | 'jpeg' | 'png' | 'json'
}

type CollectionResolver = () => Promise<CollectionRow | null | undefined>

type SnapshotCacheProbe =
  | { hit: true; result: PublicSnapshotResult }
  | { hit: false; versionedKey: string }

async function probeSnapshotCache(params: {
  kv: KVNamespace
  tracker: CacheMetadataTracker
  baseKey: string
  collectionSlug: string
  locale: string
  tenantId?: string
  idOrSlug?: string
}): Promise<SnapshotCacheProbe> {
  const { kv, tracker, baseKey, collectionSlug, locale, tenantId, idOrSlug } = params
  const version = await kvService.getCurrentVersion(kv, collectionSlug, locale, tenantId)
  const versionedKey = kvService.getVersionedKey(baseKey, version, tenantId)

  const snapshot = await kvService.getSnapshot(kv, versionedKey, tracker)
  const effectiveTenantId = tenantId ?? (snapshot as { tenantId?: string } | null)?.tenantId
  const snapshotCol = (snapshot as { collection?: { id?: string; slug: string } } | null)?.collection
  const hitCacheTag = buildPublicCacheTag(
    snapshotCol ?? { slug: collectionSlug },
    locale,
    effectiveTenantId,
    idOrSlug
  )
  if (snapshot) {
    return { hit: true, result: buildCachedPublicResult(snapshot, hitCacheTag, tracker) }
  }
  return { hit: false, versionedKey }
}

async function fetchEdgeTransformedVariant(params: {
  requestUrl: string
  transform: ImageTransformOptions
  tenantId?: string
  assetId: string
  ifNoneMatch?: string | null
  request?: Request
}): Promise<Response | null> {
  try {
    const rawUrl = new URL(params.requestUrl)
    rawUrl.searchParams.delete('w')
    rawUrl.searchParams.delete('width')
    rawUrl.searchParams.delete('h')
    rawUrl.searchParams.delete('height')
    rawUrl.searchParams.delete('fit')
    rawUrl.searchParams.delete('format')
    rawUrl.searchParams.delete('f')

    const edgeRes = await fetch(rawUrl.toString(), {
      headers: {
        'x-edgecms-raw-image': '1',
      },
      cf: {
        image: {
          width: params.transform.width,
          height: params.transform.height,
          fit: params.transform.fit,
          format: params.transform.format || 'auto',
        },
      } as unknown as RequestInitCfProperties,
    })
    if (!edgeRes.ok) return null

    const edgeHeaders = new Headers(edgeRes.headers)
    edgeHeaders.set('x-edgecms-cache', 'hit')
    edgeHeaders.set('x-image-transform', 'cf-edge')
    edgeHeaders.set('X-Content-Type-Options', 'nosniff')
    edgeHeaders.set('Vary', 'Origin, Accept, x-edgecms-raw-image')
    const tenantScope = params.tenantId || 'global'
    edgeHeaders.set('Cache-Tag', `t:${tenantScope}:a:${params.assetId}`)

    const edgeEtag = edgeHeaders.get('etag')
    const effectiveIfNoneMatch = params.ifNoneMatch ?? params.request?.headers.get('if-none-match')
    if (edgeEtag && isIfNoneMatch(effectiveIfNoneMatch, edgeEtag)) {
      const revalidationHeaders = new Headers()
      revalidationHeaders.set(
        'Cache-Control',
        edgeHeaders.get('cache-control') || 'public, max-age=31536000, immutable'
      )
      const cdnCacheControl = edgeHeaders.get('cdn-cache-control')
      if (cdnCacheControl) revalidationHeaders.set('CDN-Cache-Control', cdnCacheControl)
      revalidationHeaders.set('X-Content-Type-Options', 'nosniff')
      revalidationHeaders.set('Vary', 'Origin, Accept')
      revalidationHeaders.set('Accept-Ranges', 'bytes')
      revalidationHeaders.set('Cache-Tag', `t:${tenantScope}:a:${params.assetId}`)
      revalidationHeaders.set('ETag', edgeEtag)
      return new Response(null, {
        status: 304,
        headers: revalidationHeaders,
      })
    }

    return new Response(edgeRes.body, {
      status: edgeRes.status,
      headers: edgeHeaders,
    })
  } catch {
    return null
  }
}

async function loadCollectionForMiss(
  db: Database,
  collectionSlug: string,
  tenantId: string | undefined,
  preloadedCollection: CollectionRow | null | undefined,
  resolveCollection: CollectionResolver | undefined
): Promise<CollectionRow | null | undefined> {
  if (preloadedCollection !== undefined) return preloadedCollection
  if (resolveCollection) return resolveCollection()
  return publicRepository.findCollectionBySlug(db, collectionSlug, tenantId)
}

async function finalizeSnapshotMiss<T extends object>(params: {
  db: Database
  kv: KVNamespace
  versionedKey: string
  baseKey: string
  tracker: CacheMetadataTracker
  cacheTag: string
  snapshot: T
  locale: string
  tenantId?: string
  collectionId: string
  collectionSlug: string
  entryId?: string
  waitUntil: unknown
}): Promise<PublicSnapshotResult> {
  const {
    db,
    kv,
    versionedKey,
    baseKey,
    tracker,
    cacheTag,
    snapshot,
    locale,
    tenantId,
    collectionId,
    collectionSlug,
    entryId,
    waitUntil,
  } = params
  // R5 P1 #8 (MAIN parity): the marker is consumed here, never served or
  // persisted. A snapshot embedding relation targets must not enter KV:
  // target visibility can change independently of the root entry, and a
  // cached populated snapshot would keep serving expired targets.
  const { hasRelationTargets, ...cleanSnapshot } = snapshot as typeof snapshot & {
    hasRelationTargets?: boolean
  }
  if (hasRelationTargets) {
    return {
      success: true,
      data: {
        payload: cleanSnapshot,
        cache: {
          cacheTag,
          browserTTL: 0,
          cdnTTL: 0,
          // R43 PE-214: populated snapshots are never edge-cacheable
          // (MAIN parity) — TTL 0 + public/SWR headers still let shared
          // caches serve stale targets inside the SWR window.
          noStore: true,
          populateTruncated: snapshotPopulateTruncated(cleanSnapshot) || undefined,
          etag: generateWeakETag(cacheTag, cleanSnapshot),
          rawJson: JSON.stringify(cleanSnapshot),
          debugHeaders: tracker.toHeaders(),
        },
      },
    }
  }
  const dynamicTTL = await computeDynamicTTL(db, collectionId, 3600)
  const { browserTTL, cdnTTL } = toHeaderTtls(dynamicTTL)
  const etag = generateWeakETag(cacheTag, snapshot)
  const rawJson = JSON.stringify(snapshot)
  const tags = tenantId
    ? snapshotService.generateCacheTags(collectionId, entryId, locale, {
        tenantId,
        collectionSlug,
      })
    : snapshotService.generateCacheTags(collectionId, entryId, locale)
  const embedded = withEmbeddedTtls(snapshot, { dynamicTTL, browserTTL, cdnTTL, etag })
  try {
    Object.defineProperties(embedded, {
      __cleanRawJson: { value: rawJson, writable: true, configurable: true, enumerable: false },
      __rawJson: { value: rawJson, writable: true, configurable: true, enumerable: false },
      __etag: { value: etag, writable: true, configurable: true, enumerable: false },
    })
  } catch {
  }
  // R32 P2 (KV-01): tags strict + awaited with the snapshot (MAIN parity) —
  // the deferred tag write left live snapshots untagged when it failed,
  // and unpublish then never bumped them. On tag failure delete the orphan.
  // R33 P2 (#15): hoisted so the tag-failure path awaits put settle before
  // deleting — deleting mid-put let the untagged orphan resurrect.
  const putPromise = Promise.resolve(
    kvService.putSnapshot(kv, versionedKey, embedded, dynamicTTL)
  ).catch((error: unknown) => {
    logger.error('public_snapshot_store_failed', {
      collectionSlug,
      locale,
      error: error instanceof Error ? error.message : String(error),
    })
  })
  try {
    await Promise.all([
      putPromise,
      snapshotService.storeCacheTags(db, tenantId ? `${tenantId}:${baseKey}` : baseKey, tags),
    ])
  } catch (err) {
    await putPromise
    await kvService.deleteSnapshot(kv, versionedKey).catch((deleteError: unknown) => {
      logger.error('public_snapshot_delete_failed', {
        collectionSlug,
        locale,
        error: deleteError instanceof Error ? deleteError.message : String(deleteError),
      })
    })
    throw err
  }

  return {
    success: true,
    data: {
      payload: snapshot,
      cache: {
        cacheTag,
        browserTTL,
        cdnTTL,
        etag,
        rawJson,
        populateTruncated: snapshotPopulateTruncated(snapshot) || undefined,
        debugHeaders: tracker.toHeaders(),
      },
    },
  }
}

export const publicService = {
  async getAssetVariant(params: {
    db: Database
    r2: R2Bucket
    assetId: string
    variantParam: string
    accept: string | null
    tenantId?: string
    transform?: ImageTransformOptions
    requestUrl?: string
    isRaw?: boolean
    rangeHeader?: string | null
    ifNoneMatch?: string | null
    request?: Request
  }): Promise<PublicResult<Response>> {
    const {
      db,
      r2,
      assetId,
      variantParam,
      accept,
      tenantId,
      transform,
      requestUrl,
      isRaw,
      rangeHeader,
      ifNoneMatch,
      request,
    } = params
    const variant = resolveVariantParam(variantParam)

    // R40 PE-29: crop/cover without BOTH dimensions cannot produce the
    // requested shape — reject instead of serving raw bytes immutably.
    if (
      transform &&
      (transform.fit === 'crop' || transform.fit === 'cover') &&
      !(transform.width && transform.height)
    ) {
      return {
        success: false,
        error: {
          status: 400,
          message: `fit=${transform.fit} requires both width and height`,
        },
      }
    }

    const hasTransform = hasImageTransform(transform)
    let edgeTransformFailed = false

    if (hasTransform && requestUrl && !isRaw) {
      const edgeResponse = await fetchEdgeTransformedVariant({
        requestUrl,
        transform: transform!,
        tenantId,
        assetId,
        ifNoneMatch,
        request,
      })
      if (edgeResponse) {
        return { success: true, data: edgeResponse }
      }
      // R40 PE-29: attempted transform failed — raw fallback is no-store.
      edgeTransformFailed = true
    }

    const resolved = await assetsService.resolvePublicVariant(
      db,
      assetId,
      variant,
      accept,
      tenantId
    )
    if (!resolved.success) {
      return { success: false, error: { status: 404, message: resolved.error.message } }
    }

    const readRange = hasTransform || request?.headers.has('if-range')
      ? null
      : rangeHeader ?? request?.headers.get('range')
    const fetched = await fetchVariantObject({ r2, resolved: resolved.data, readRange })
    if (!fetched) {
      return { success: false, error: { status: 404, message: 'Asset variant not found' } }
    }
    const { object, contentType, objectKey } = fetched

    const tenantScope = tenantId || 'global'
    const headers = buildVariantHeaders({
      transform,
      hasTransform,
      transformFailed: edgeTransformFailed,
      contentType,
      assetId,
      tenantScope,
    })

    const conditionalResponse = await respondToVariantConditionalRequests({
      object,
      headers,
      cacheTag: `t:${tenantScope}:a:${assetId}`,
      ifNoneMatch,
      rangeHeader,
      hasTransform,
      request,
      getSlice: async (offset, length) => hasSlice(object, offset, length)
        ? object
        : r2.get(objectKey, { range: { offset, length } }),
    })
    if (conditionalResponse) {
      return { success: true, data: conditionalResponse }
    }

    const response = new Response(object.body, { headers })

    return { success: true, data: response }
  },

  async getCollectionList(params: {
    db: Database
    kv: KVNamespace
    collectionSlug: string
    locale: string
    page: number
    perPage: number
    tenantId?: string
    filters?: ParsedFilter[]
    sort?: ParsedSort[]
    searchQuery?: string
    preloadedCollection?: CollectionRow | null
    resolveCollection?: CollectionResolver
    waitUntil?: unknown
  }): Promise<PublicSnapshotResult> {
    const {
      db,
      kv,
      collectionSlug,
      locale,
      page,
      perPage,
      tenantId,
      filters = [],
      sort,
      searchQuery,
      preloadedCollection,
      resolveCollection,
      waitUntil,
    } = params
    // R5 P2 #48 (MAIN parity): lexical `q` search bypasses snapshot cache
    // read/write (query-specific results, TTL 0); filters/sort still apply
    // on top of the FTS id set.
    const q = searchQuery?.trim()
    if (q) {
      const tracker = new CacheMetadataTracker()
      const collection = await loadCollectionForMiss(
        db,
        collectionSlug,
        tenantId,
        preloadedCollection,
        resolveCollection
      )
      if (!collection) {
        return { success: false, error: { status: 404, message: 'Collection not found' } }
      }
      const gated = enforceSearchAllowlist(filters, sort ?? [], collection.searchFields ?? null)
      if (gated.errors.length > 0) {
        return {
          success: false,
          error: { status: 400, message: `Invalid filter parameters: ${gated.errors.join('; ')}` },
        }
      }
      // R28 P2 (A19/A20): collection-scoped FTS hits, evaluated in <=90-id
      // IN chunks. R29 P1 (A1): 99 was still 105 binds (99 ids + collection
      // + status IN(2) + visibility now x2) — 90 leaves headroom for caller
      // filter binds under the 100-bind ceiling.
      // merged with the visible total, and re-ordered to BM25 rank when the
      // caller did not sort.
      // R30 P2 (A8): the 1000-hit cap silently dropped deeper matches —
      // page through FTS with OFFSET until a short batch ends the scan.
      // R33 P2 (#20): unfiltered/unsorted search pages FTS directly with a
      // bounded overfetch + ONE snapshot generation, instead of scanning up
      // to 10k hits and generating a snapshot per id-chunk for page 1.
      // Exact total via COUNT over the same MATCH+EXISTS predicate.
      if (gated.filters.length === 0 && gated.sort.length === 0) {
        const pageOffset = (page - 1) * perPage
        const windowLimit = Math.min(1000, Math.max(perPage * 4, perPage))
        // R35 P2-24: grow the raw window until the deduped ids fill the
        // page (duplicate FTS rows previously starved/underfilled pages
        // while COUNT(*) inflated the total).
        const seenWindowIds = new Set<string>()
        const windowIds: string[] = []
        let fetchedRaw = 0
        let windowHits = await ftsService.search(
          db,
          q,
          tenantId,
          windowLimit,
          collection.id,
          pageOffset,
          // R41 PE-8: locale-filtered FTS (per-locale rows).
          locale
        )
        for (;;) {
          fetchedRaw += windowHits.length
          for (const hit of windowHits) {
            if (seenWindowIds.has(hit.entryId)) continue
            seenWindowIds.add(hit.entryId)
            windowIds.push(hit.entryId)
          }
          if (windowIds.length >= pageOffset + perPage || windowHits.length < windowLimit) break
          windowHits = await ftsService.search(
            db,
            q,
            tenantId,
            windowLimit,
            collection.id,
            pageOffset + fetchedRaw,
            locale
          )
          if (windowHits.length === 0) break
        }
        const countedTotal = await ftsService.countSearch(db, q, tenantId, collection.id, locale)
        // R34 P1-1/P2-10: chunk id lists at 90 (one inArray over up to 400
        // ids blew the 100-bind D1 ceiling -> 500 for perPage>=25), merge,
        // then re-sort by BM25 hit order (snapshot default is createdAt).
        const rankByWindowId = new Map(windowIds.map((id, i) => [id, i]))
        const mergedWindowEntries: Array<Record<string, unknown>> = []
        let windowCleanHead: Record<string, unknown> | null = null
        for (let start = 0; start < windowIds.length; start += 90) {
          const chunkIds = windowIds.slice(start, start + 90)
          const generatedChunk = await snapshotService.generateListSnapshot(
            db,
            collectionSlug,
            locale,
            tenantId,
            { page: 1, perPage: 100 },
            {
              extraConditions: [inArray(entries.id, chunkIds)],
              orderByClause: buildSortClause(gated.sort),
            },
            collection
          )
          if (!generatedChunk) {
            return { success: false, error: { status: 404, message: 'Collection not found' } }
          }
          const { hasRelationTargets: _drop, ...cleanChunk } = generatedChunk as typeof generatedChunk & {
            hasRelationTargets?: boolean
          }
          windowCleanHead ??= cleanChunk as Record<string, unknown>
          mergedWindowEntries.push(
            ...(cleanChunk.entries as Array<Record<string, unknown>>)
          )
        }
        mergedWindowEntries.sort(
          (a, b) =>
            (rankByWindowId.get(String(a.id)) ?? Number.MAX_SAFE_INTEGER) -
            (rankByWindowId.get(String(b.id)) ?? Number.MAX_SAFE_INTEGER)
        )
        const windowEntries = mergedWindowEntries.slice(0, perPage)
        return {
          success: true,
          data: {
            payload: {
              ...(windowCleanHead as object),
              entries: windowEntries,
              total: countedTotal ?? pageOffset + windowIds.length,
              searchQuery: q,
            },
            cache: {
              cacheTag: buildPublicCacheTag(collection, locale, tenantId),
              browserTTL: 0,
              cdnTTL: 0,
              populateTruncated: snapshotPopulateTruncated(windowCleanHead) || undefined,
              debugHeaders: tracker.toHeaders(),
            },
          },
        }
      }

      const hits: Awaited<ReturnType<typeof ftsService.search>> = []
      {
        const seenHitIds = new Set<string>()
        for (let hitOffset = 0; ; hitOffset += 1000) {
          const batch = await ftsService.search(db, q, tenantId, 1000, collection.id, hitOffset, locale)
          for (const hit of batch) {
            if (seenHitIds.has(hit.entryId)) continue
            seenHitIds.add(hit.entryId)
            hits.push(hit)
          }
          if (batch.length < 1000 || hits.length >= 10000) break
        }
      }
      const ids = hits.map((hit) => hit.entryId)
      const rankById = new Map(ids.map((id, index) => [id, index]))
      const filterConditions = buildDrizzleConditions(gated.filters)
      const idChunks: string[][] = []
      if (ids.length === 0) {
        idChunks.push([])
      } else {
        // R30 P2 (A4): 90 ids left only 3 binds of headroom — caller filter
        // binds (bounded to 60 at parse) shrink the chunk dynamically.
        // R31 P2 (Pub-F1): true bind accounting — scalar ops bind value +
        // json path (2), contains binds pattern + ESCAPE + path (3), in/not_in
        // bind n values + path. The round-30 estimate undercounted contains.
        const filterBinds = gated.filters.reduce(
          (n, f) =>
            n +
            (f.operator === 'in' || f.operator === 'not_in'
              ? (Array.isArray(f.value) ? f.value.length : 0) + 1
              : f.operator === 'contains'
                ? 3
                : 2),
          0
        )
        // R32 P2 (PUBD-F1): sort terms bind too (data.* json paths) — the
        // round-31 estimator omitted them (8 base + 90 + 3 sorts = 101 binds).
        const sortBinds = gated.sort.filter((s) => s.field.startsWith('data.')).length
        const chunkSize = Math.max(1, 90 - filterBinds - sortBinds)
        for (let i = 0; i < ids.length; i += chunkSize) idChunks.push(ids.slice(i, i + chunkSize))
      }
      let firstClean: Record<string, unknown> | null = null
      const mergedEntries: Array<Record<string, unknown>> = []
      let mergedTotal = 0
      let anyRelationTargets = false
      for (const chunk of idChunks) {
        const extraConditions = [
          ...filterConditions,
          chunk.length > 0 ? inArray(entries.id, chunk) : sql`0 = 1`,
        ]
        const generated = await snapshotService.generateListSnapshot(
          db,
          collectionSlug,
          locale,
          tenantId,
          { page: 1, perPage: 100 },
          { extraConditions, orderByClause: buildSortClause(gated.sort) },
          collection
        )
        if (!generated) {
          return { success: false, error: { status: 404, message: 'Collection not found' } }
        }
        const { hasRelationTargets, ...clean } = generated as typeof generated & {
          hasRelationTargets?: boolean
        }
        if (hasRelationTargets) anyRelationTargets = true
        firstClean ??= clean as unknown as Record<string, unknown>
        mergedEntries.push(...(clean.entries as Array<Record<string, unknown>>))
        mergedTotal += clean.total
      }
      if (!gated.sort || gated.sort.length === 0) {
        mergedEntries.sort(
          (a, b) =>
            (rankById.get(String(a.id)) ?? Number.MAX_SAFE_INTEGER) -
            (rankById.get(String(b.id)) ?? Number.MAX_SAFE_INTEGER)
        )
      } else {
        // R29 P2 (A2): caller sort spans chunks — chunk-concatenated order
        // sliced as a page was wrong beyond one chunk. Global in-memory
        // sort by the same keys (top-level cols or data.* paths).
        const sortValue = (entry: Record<string, unknown>, field: string): unknown => {
          if (field.startsWith('data.')) {
            // R30 P2 (A7): traverse the full dotted path — data.a.b used to
            // read data['a.b'] and sort every row as undefined.
            let current: unknown = entry.data
            for (const part of field.slice(5).split('.')) {
              if (current === null || typeof current !== 'object' || Array.isArray(current)) {
                return undefined
              }
              current = (current as Record<string, unknown>)[part]
            }
            return current
          }
          return entry[field]
        }
        mergedEntries.sort((a, b) => {
          for (const key of gated.sort) {
            const av = sortValue(a, key.field)
            const bv = sortValue(b, key.field)
            const an = typeof av === 'number' ? av : Number(av)
            const bn = typeof bv === 'number' ? bv : Number(bv)
            let cmp: number
            if (Number.isFinite(an) && Number.isFinite(bn) && av !== '' && bv !== '') {
              cmp = (an as number) - (bn as number)
            } else {
              cmp = String(av ?? '').localeCompare(String(bv ?? ''))
            }
            if (cmp !== 0) return key.order === 'desc' ? -cmp : cmp
          }
          return (
            (rankById.get(String(a.id)) ?? Number.MAX_SAFE_INTEGER) -
            (rankById.get(String(b.id)) ?? Number.MAX_SAFE_INTEGER)
          )
        })
      }
      const pageEntries = mergedEntries.slice((page - 1) * perPage, page * perPage)
      return {
        success: true,
        data: {
          payload: {
            ...(firstClean as object),
            entries: pageEntries,
            total: mergedTotal,
            searchQuery: q,
            // R29 P3 (A40): hasRelationTargets is an internal no-store
            // marker (finalizeSnapshotMiss owns stripping) — never leak it
            // into the public payload. Search responses use TTL 0 already.
          },
          cache: {
            cacheTag: buildPublicCacheTag(collection, locale, tenantId),
            browserTTL: 0,
            cdnTTL: 0,
            populateTruncated: snapshotPopulateTruncated(firstClean) || undefined,
            debugHeaders: tracker.toHeaders(),
          },
        },
      }
    }
    const filterHash = await hashFilterParams(filters, sort ?? [])
    const tracker = new CacheMetadataTracker()
    const baseKey = `snapshot:${collectionSlug}:${locale}:list:${page}:${perPage}:${filterHash}`
    const probe = await probeSnapshotCache({ kv, tracker, baseKey, collectionSlug, locale, tenantId })
    if (probe.hit) return probe.result
    const versionedKey = probe.versionedKey

    const collection = await loadCollectionForMiss(
      db,
      collectionSlug,
      tenantId,
      preloadedCollection,
      resolveCollection
    )
    if (!collection) {
      return { success: false, error: { status: 404, message: 'Collection not found' } }
    }

    const cacheTag = buildPublicCacheTag(collection, locale, tenantId)

    return dedupeSnapshotRequest(versionedKey, async () => {
      const gated = enforceSearchAllowlist(filters, sort ?? [], collection.searchFields ?? null)
      if (gated.errors.length > 0) {
        return {
          success: false,
          error: { status: 400, message: `Invalid filter parameters: ${gated.errors.join('; ')}` },
        }
      }
      const extraConditions = buildDrizzleConditions(gated.filters)
      const orderByClause = buildSortClause(gated.sort)

      const generatedSnapshot = await snapshotService.generateListSnapshot(
        db,
        collectionSlug,
        locale,
        tenantId,
        { page, perPage },
        { extraConditions, orderByClause },
        collection
      )

      if (!generatedSnapshot) {
        return { success: false, error: { status: 404, message: 'Collection not found' } }
      }

      return finalizeSnapshotMiss({
        db,
        kv,
        versionedKey,
        baseKey,
        tracker,
        cacheTag,
        snapshot: generatedSnapshot,
        locale,
        tenantId,
        collectionId: collection.id,
        collectionSlug: collection.slug,
        waitUntil,
      })
    })
  },

  async getCollectionEntry(params: {
    db: Database
    kv: KVNamespace
    collectionSlug: string
    idOrSlug: string
    locale: string
    populateParam: string
    depth: number
    tenantId?: string
    preloadedCollection?: CollectionRow | null
    waitUntil?: unknown
  }): Promise<PublicSnapshotResult> {
    const {
      db,
      kv,
      collectionSlug,
      idOrSlug,
      locale,
      populateParam,
      depth,
      tenantId,
      preloadedCollection,
      waitUntil,
    } = params
    const tracker = new CacheMetadataTracker()
    const requestedPopulate = normalizePopulateQuery(populateParam)
    const needsDeclaredFields =
      requestedPopulate.fieldNames.length > 0 && requestedPopulate.fieldNames[0] !== '*'
    const populateCollection =
      needsDeclaredFields && preloadedCollection === undefined
        ? await loadCollectionForMiss(db, collectionSlug, tenantId, undefined, undefined)
        : preloadedCollection
    const { cacheToken, fieldNames } = bindPopulateToCollection(requestedPopulate, populateCollection)
    const normalizedDepth = Math.min(Math.max(depth, 1), 3)
    const baseKey = `snapshot:${collectionSlug}:${locale}:entry:${idOrSlug}:${cacheToken}:${normalizedDepth}`
    const probe = await probeSnapshotCache({
      kv,
      tracker,
      baseKey,
      collectionSlug,
      locale,
      tenantId,
      idOrSlug,
    })
    if (probe.hit) return probe.result
    const versionedKey = probe.versionedKey

    const collection =
      populateCollection === undefined
        ? await loadCollectionForMiss(db, collectionSlug, tenantId, preloadedCollection, undefined)
        : populateCollection
    if (!collection) {
      return { success: false, error: { status: 404, message: 'Collection not found' } }
    }

    const cacheTag = buildPublicCacheTag(collection, locale, tenantId, idOrSlug)

    return dedupeSnapshotRequest(versionedKey, async () => {
      const generatedSnapshot = await snapshotService.generateEntrySnapshot(
        db,
        collectionSlug,
        idOrSlug,
        locale,
        tenantId,
        {
          populate: fieldNames,
          depth: normalizedDepth,
        },
        collection
      )

      if (!generatedSnapshot) {
        return {
          success: false,
          error: { status: 404, message: 'Entry not found or not published' },
        }
      }

      return finalizeSnapshotMiss({
        db,
        kv,
        versionedKey,
        baseKey,
        tracker,
        cacheTag,
        snapshot: generatedSnapshot,
        locale,
        tenantId,
        collectionId: collection.id,
        collectionSlug: collection.slug,
        entryId: generatedSnapshot.entry.id,
        waitUntil,
      })
    })
  },

  async getSingletonEntry(params: {
    db: Database
    kv: KVNamespace
    collectionSlug: string
    locale: string
    tenantId?: string
    preloadedCollection?: CollectionRow | null
    resolveCollection?: CollectionResolver
    waitUntil?: unknown
  }): Promise<PublicSnapshotResult> {
    const {
      db,
      kv,
      collectionSlug,
      locale,
      tenantId,
      preloadedCollection,
      resolveCollection,
      waitUntil,
    } = params
    const tracker = new CacheMetadataTracker()
    const baseKey = `snapshot:${collectionSlug}:${locale}:singleton`
    const probe = await probeSnapshotCache({ kv, tracker, baseKey, collectionSlug, locale, tenantId })
    if (probe.hit) return probe.result
    const versionedKey = probe.versionedKey

    const collection = await loadCollectionForMiss(
      db,
      collectionSlug,
      tenantId,
      preloadedCollection,
      resolveCollection
    )
    if (!collection) {
      return { success: false, error: { status: 404, message: 'Collection not found' } }
    }

    if (!collection.singleton) {
      return { success: false, error: { status: 400, message: 'Collection is not a singleton' } }
    }

    const cacheTag = buildPublicCacheTag(collection, locale, tenantId)

    return dedupeSnapshotRequest(versionedKey, async () => {
      const entry = await publicRepository.findFirstVisibleEntryForCollection(db, collection.id)
      if (!entry) {
        return {
          success: false,
          error: { status: 404, message: 'No published entry found for singleton collection' },
        }
      }

      const generatedSnapshot = await snapshotService.generateEntrySnapshot(
        db,
        collectionSlug,
        entry.id,
        locale,
        tenantId,
        undefined,
        collection
      )
      if (!generatedSnapshot) {
        return { success: false, error: { status: 404, message: 'Failed to generate snapshot' } }
      }

      return finalizeSnapshotMiss({
        db,
        kv,
        versionedKey,
        baseKey,
        tracker,
        cacheTag,
        snapshot: generatedSnapshot,
        locale,
        tenantId,
        collectionId: collection.id,
        collectionSlug: collection.slug,
        entryId: entry.id,
        waitUntil,
      })
    })
  },
}
