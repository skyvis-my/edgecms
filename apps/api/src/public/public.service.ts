import { assetsService } from '@/assets/assets.service'
import { CacheMetadataTracker } from '@/cache/cache-metadata'
import { kvService } from '@/cache/kv.service'
import { snapshotService } from '@/cache/snapshot.service'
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
}

type PublicError = {
  status: number
  message: string
}

type PublicResult<T> = { success: true; data: T } | { success: false; error: PublicError }

type PublicSnapshotResult = PublicResult<{ payload: unknown; cache: PublicCacheMeta }>

// Singleflight: concurrent requests for the same versioned snapshot share one
// generation pipeline instead of stampeding D1 + KV writes.
const inflightSnapshotRequests = new Map<string, Promise<PublicSnapshotResult>>()

function dedupeSnapshotRequest(
  key: string,
  factory: () => Promise<PublicSnapshotResult>
): Promise<PublicSnapshotResult> {
  const existing = inflightSnapshotRequests.get(key)
  if (existing) return existing
  const pending = factory().finally(() => {
    if (inflightSnapshotRequests.get(key) === pending) inflightSnapshotRequests.delete(key)
  })
  inflightSnapshotRequests.set(key, pending)
  return pending
}

// TODO(perf): no persistent negative cache for 404s. Miss results depend on D1
// state (collection/entry visibility, tenant scope) keyed by tenant + version,
// so caching them risks stale 404s; singleflight above already dedupes
// concurrent misses. Revisit with a short (≤10s) TTL negative cache if 404
// volume becomes a problem.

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
  tags.push(`collection:${collection.slug}`)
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
  // Reuse the TTLs embedded at write time so hit/miss Cache-Control headers
  // agree — no D1 recompute on the hot path.
  const { browserTTL, cdnTTL, etag: embeddedEtag } = readEmbeddedHeaderTtls(stored)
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

/**
 * Read the resolved variant object from R2, falling back to the original key
 * when the variant blob is missing. Returns null when neither object exists.
 * `resolved` is the success branch data of `assetsService.resolvePublicVariant`.
 */
async function fetchVariantObject(params: {
  r2: R2Bucket
  resolved: { key: string; contentType: string; fallbackKey: string; fallbackContentType: string }
}) {
  const { r2, resolved } = params
  let object = await r2.get(resolved.key)
  let contentType = resolved.contentType
  let objectKey = resolved.key
  if (!object && resolved.fallbackKey !== resolved.key) {
    // Single-DB-call fallback: reuse originalKey from the first resolve (no second query).
    object = await r2.get(resolved.fallbackKey)
    contentType = resolved.fallbackContentType
    objectKey = resolved.fallbackKey
  }
  if (!object) {
    return null
  }
  return { object, contentType, objectKey }
}

/**
 * Immutable-asset response headers for a direct R2 variant serve. Pure builder
 * so the conditional/range logic in the caller stays flat.
 */
function buildVariantHeaders(params: {
  transform?: ImageTransformOptions
  hasTransform: boolean
  contentType: string
  assetId: string
  tenantScope: string
}): Record<string, string> {
  const { transform, hasTransform, contentType, assetId, tenantScope } = params
  const headers: Record<string, string> = {
    'Cache-Control': 'public, max-age=31536000, immutable',
    'CDN-Cache-Control': 'public, max-age=31536000',
    'Vary': 'Accept',
    'Content-Type':
      transform?.format && transform.format !== 'auto'
        ? `image/${transform.format}`
        : contentType,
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

/**
 * Conditional handling for a direct R2 variant serve: ETag stamping, 304
 * Not-Modified, and 206/416 byte-range responses. Mutates `headers` (stamps
 * the ETag onto the same header object the full-body response uses) and
 * returns null when the caller should serve the full object.
 */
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
  if (etag && isIfNoneMatch(effectiveIfNoneMatch, etag)) {
    return buildImmutableNotModifiedResponse(cacheTag, etag)
  }

  // R2 Range requests: serve partial content with 206 when the client
  // sends `Range: bytes=start-end` and the object size is known.
  // Range + transform is not combined — transforms return full bodies above.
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
        .filter((field) => field.length > 0)
    )
  ).sort((a, b) => a.localeCompare(b))

  if (fieldNames.length === 0) {
    return { cacheToken: 'none', fieldNames: [] }
  }

  return { cacheToken: fieldNames.join(','), fieldNames }
}

export type ImageTransformOptions = {
  width?: number
  height?: number
  fit?: 'scale-down' | 'contain' | 'cover' | 'crop' | 'pad'
  format?: 'auto' | 'webp' | 'avif' | 'jpeg' | 'png' | 'json'
}

type CollectionResolver = () => Promise<CollectionRow | null | undefined>

/**
 * Shared KV read preamble for the three snapshot readers: versioned key
 * resolution, snapshot fetch, and hit-tag construction. On a hit the cached
 * result is returned directly; on a miss the versioned key flows into the
 * generate-and-store path.
 */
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

/**
 * Cloudflare edge image-transform subrequest for getAssetVariant: fetch the
 * same URL with `cf.image` + the raw-image guard header and build the
 * response (headers, Cache-Tag, conditional 304). Returns null — meaning
 * "fall through to the R2 bytes path" — on a non-OK edge response or any
 * throw (local miniflare / test environments cannot do cf transforms).
 */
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
    edgeHeaders.set('Vary', 'Accept')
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
      revalidationHeaders.set('Vary', 'Accept')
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
    // Fall back to raw R2 object bytes in local miniflare or test environments
    return null
  }
}

/**
 * Collection lookup for the snapshot miss path. Order: an explicitly
 * preloaded row (null = known missing), then a caller-supplied memoized
 * resolver, then a direct repository query.
 */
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

/**
 * Shared miss-path completion for the three snapshot readers: compute the
 * dynamic TTL, embed cache metadata so KV hits reuse it (no D1 recompute),
 * store the snapshot, defer the cache-tag write, and build the result.
 * The readers differ only in the entry id used for cache tags.
 */
async function finalizeSnapshotMiss<T extends object>(params: {
  db: Database
  kv: KVNamespace
  versionedKey: string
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
    // ignore
  }
  await kvService.putSnapshot(
    kv,
    versionedKey,
    embedded,
    dynamicTTL
  )
  scheduleDeferredWork(
    waitUntil,
    Promise.resolve(snapshotService.storeCacheTags(db, versionedKey, tags)),
    'public_store_cache_tags'
  )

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

    const hasTransform = hasImageTransform(transform)

    // When deployed on Cloudflare Workers, route through Cloudflare edge image transforms.
    // Use isRaw guard and strip transform search params to avoid infinite subrequest recursion.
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

    const fetched = await fetchVariantObject({ r2, resolved: resolved.data })
    if (!fetched) {
      return { success: false, error: { status: 404, message: 'Asset variant not found' } }
    }
    const { object, contentType, objectKey } = fetched

    const tenantScope = tenantId || 'global'
    const headers = buildVariantHeaders({
      transform,
      hasTransform,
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
      getSlice: (offset, length) => r2.get(objectKey, { range: { offset, length } }),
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
    preloadedCollection?: CollectionRow | null
    /** Memoized lookup used only on a snapshot miss (no D1 on cache hits). */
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
      preloadedCollection,
      resolveCollection,
      waitUntil,
    } = params
    const filterHash = hashFilterParams(filters, sort ?? [])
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
      // Enforce the collection's searchFields allowlist on expensive shapes
      // (contains LIKE scans, JSON sorts). Runs on the miss path only, after
      // the collection load — KV hits stay at zero D1.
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
    const { cacheToken, fieldNames } = normalizePopulateQuery(populateParam)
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

    const collection = await loadCollectionForMiss(
      db,
      collectionSlug,
      tenantId,
      preloadedCollection,
      undefined
    )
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
    /** Memoized lookup used only on a snapshot miss (no D1 on cache hits). */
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
