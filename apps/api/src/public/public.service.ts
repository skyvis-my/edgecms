import { hasSlice, readAsset } from './r2-range'
import { assetsService } from '@/assets/assets.service'
import { CacheMetadataTracker } from '@/cache/cache-metadata'
import { kvService } from '@/cache/kv.service'
import { snapshotService, type EntrySnapshot, type ListSnapshot } from '@/cache/snapshot.service'
import type { CollectionRow } from '@/collections/collections.repository'
import type { Database } from '@/database/db'
import { incrementMetric } from '@/observability/metrics'
import { logger } from '@/observability/logger'
import { POPULATE_MAX_RELATION_STATEMENTS, runWithPopulateBudget } from '@/relations/relations.resolver'
import { computeDynamicTTL } from '@/scheduling/ttl.service'
import type { ParsedFilter, ParsedSort } from '@/public/query-filter'

import { buildDrizzleConditions, buildSortClause, enforceSearchAllowlist, hashFilterParams, MAX_VALUE_LEN } from '@/public/query-filter'
import { publicRepository } from './public.repository'
import { buildAssetCacheTags } from './asset-cache-tags'

const DEFAULT_BROWSER_TTL = 60
const DEFAULT_CDN_TTL = 300

/**
 * Explicit cache scope for requests without a tenant context (top-level
 * /api/public routes). Never write unscoped keys: an explicit 'global'
 * namespace keeps them distinct from every tenant-scoped key and matches
 * the repository-layer 'global' tenant fallback convention.
 */
const GLOBAL_CACHE_SCOPE = 'global'
// Older snapshot payloads can contain related entries without a visibility check.
const PUBLIC_SNAPSHOT_REVISION = 'delivery2'

type EmbeddedSnapshotTtls = {
  dynamicTTL: number
  browserTTL: number
  cdnTTL: number
  /** ID-based cache tags embedded at write time so KV hits can dual-tag without D1. */
  tags?: string[]
}

function toHeaderTtls(dynamicTTL: number): { browserTTL: number; cdnTTL: number } {
  return {
    browserTTL: Math.min(dynamicTTL, DEFAULT_BROWSER_TTL),
    cdnTTL: Math.min(dynamicTTL, DEFAULT_CDN_TTL),
  }
}

function readEmbeddedHeaderTtls(stored: unknown): { browserTTL: number; cdnTTL: number } {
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

function readEmbeddedCacheTags(stored: unknown): string[] {
  const cache =
    typeof stored === 'object' && stored !== null
      ? (stored as { cache?: unknown }).cache
      : undefined
  const tags =
    typeof cache === 'object' && cache !== null
      ? (cache as { tags?: unknown }).tags
      : undefined
  return Array.isArray(tags) ? tags.filter((tag): tag is string => typeof tag === 'string') : []
}

/**
 * Merge slug-based and ID-based Cache-Tag forms (deduplicated, order kept).
 * Publish purges ID-based tags (`collection:{id}`, `entry:{id}`) while older
 * consumers purge slug-based tags — responses must carry both.
 */
function mergeCacheTags(baseTag: string, extraTags: string[]): string {
  const seen = new Set<string>()
  const merged: string[] = []
  for (const tag of [baseTag, ...extraTags].join(',').split(',')) {
    const trimmed = tag.trim()
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed)
      merged.push(trimmed)
    }
  }
  return merged.join(',')
}

export type PublicCacheMeta = {
  cacheTag: string
  browserTTL: number
  cdnTTL: number
  debugHeaders: Record<string, string>
  noStore?: boolean
  /**
   * Set when the populate statement budget stopped a relation descent short
   * (relations.resolver `runWithPopulateBudget`). The controller turns it into BOTH the
   * `X-EdgeCMS-Populate-Truncated` response header and `populateTruncated: true` in the
   * response BODY, because a typed client (`treaty<App>`) destructures `data` and never
   * reads a custom header. Absent on KV hits and on any request that fit the budget —
   * never guess it from `noStore`, which is also set for merely relation-declaring
   * collections.
   */
  populateTruncated?: boolean
}

/**
 * Body of every public content GET (`/api/public/:collectionSlug`,
 * `/api/public/:collectionSlug/:entryIdOrSlug`, `/api/public/singleton/:collectionSlug`).
 *
 * The content fields are author-defined, so the shape stays open, but `populateTruncated`
 * is DECLARED: it is the only truncation channel an Eden treaty consumer can see. The
 * controller adds the key only on a degraded generation, so a complete payload keeps its
 * documented shape, and the key is never part of the bytes written to KV (it is composed
 * at the response seam, after any cache write).
 */
export type PublicContentPayload = {
  /** Populate budget was exhausted: some relation fields are unresolved. */
  populateTruncated?: boolean
} & Record<string, unknown>

type PublicError = {
  status: number
  message: string
}

type PublicResult<T> = { success: true; data: T } | { success: false; error: PublicError }

type PublicSnapshotResult = PublicResult<{ payload: PublicContentPayload; cache: PublicCacheMeta }>

async function finalizeSnapshot(
  snapshot: EntrySnapshot | ListSnapshot,
  options: {
    db: Database
    kv: KVNamespace
    collection: CollectionRow
    locale: string
    entryId?: string
    versionedKey: string
    scopedBaseKey: string
    cacheTag: string
    tracker: CacheMetadataTracker
    resolvesRelations: boolean
    /** Populate budget was exhausted while generating this snapshot (R6-U). */
    populateTruncated?: boolean
  }
): Promise<PublicSnapshotResult> {
  const { db, kv, collection, locale, entryId, versionedKey, scopedBaseKey, cacheTag, tracker, resolvesRelations, populateTruncated } = options
  const { hasRelationTargets, ...payload } = snapshot
  // Widening to the declared body type: the content fields are author-defined, and the
  // truncation flag is composed by the controller (never persisted in the KV bytes).
  const body = payload as unknown as PublicContentPayload
  const localized =
    locale === (collection.defaultLocale ?? 'en') || collection.supportedLocales?.includes(locale)
  const hasRelationFields = resolvesRelations && collection.fields?.some(({ type }) => type === 'relation')
  // Related content can independently change publication state in a different
  // collection. Keep its visibility tied to a fresh read of the target rows.
  if (!localized || hasRelationTargets || hasRelationFields || populateTruncated) {
    // `populateTruncated` joins the list deliberately: a degraded snapshot must never be
    // persisted, because the KV-hit path reports no truncation at all (it cannot re-derive
    // one), so a cached shortfall would keep serving as if complete for the whole TTL.
    return {
      success: true,
      data: {
        payload: body,
        cache: {
          cacheTag,
          browserTTL: 0,
          cdnTTL: 0,
          debugHeaders: tracker.toHeaders(),
          noStore: true,
          ...(populateTruncated ? { populateTruncated: true } : {}),
        },
      },
    }
  }

  const tags = snapshotService.generateCacheTags(collection.id, entryId, locale)
  const dynamicTTL = await computeDynamicTTL(db, collection.id, 3600)
  const { browserTTL, cdnTTL } = toHeaderTtls(dynamicTTL)
  await Promise.all([
    // Best-effort by design: a KV rejection -- an over-long key, an outage, a write
    // rate limit -- costs the NEXT reader a cache miss. Letting it propagate made it
    // cost THIS reader a 500 for a snapshot that was already generated successfully.
    // The tag write below stays strict: a snapshot stored without its cache tags
    // would outlive an unpublish, which is a correctness bug rather than a latency one.
    Promise.resolve(
      kvService.putSnapshot(
        kv,
        versionedKey,
        withEmbeddedTtls(payload, { dynamicTTL, browserTTL, cdnTTL, tags }),
        dynamicTTL
      )
    ).catch((error: unknown) => {
        logger.error('public_snapshot_store_failed', {
          collectionSlug: collection.slug,
          locale,
          error: error instanceof Error ? error.message : String(error),
        })
      }),
    // The stable index key replaces existing rows regardless of snapshot version.
    snapshotService.storeCacheTags(db, scopedBaseKey, tags),
  ])

  return {
    success: true,
    data: {
      payload: body,
      cache: {
        cacheTag: mergeCacheTags(cacheTag, tags),
        browserTTL,
        cdnTTL,
        debugHeaders: tracker.toHeaders(),
      },
    },
  }
}

// Singleflight: concurrent requests for the same versioned snapshot share one
// generation pipeline instead of stampeding D1 + KV writes.
//
// Bounded (DEFECT 5): entries only live while a generation is in flight, but a
// scanner hitting distinct uncached param combinations can still create one
// pending entry per distinct key per isolate. The map is capped; past the cap
// new requests FAIL OPEN to a direct (undeduplicated) generation instead of
// growing memory or queueing unbounded D1 work. Singleflight semantics for the
// common case are unchanged.
const MAX_INFLIGHT_SNAPSHOT_REQUESTS = 100
const inflightSnapshotRequests = new Map<string, Promise<PublicSnapshotResult>>()

/** Observability/test hook: pending singleflight generations in this isolate. */
export function getInflightSnapshotRequestCount(): number {
  return inflightSnapshotRequests.size
}

/** Observability/test hook: the hard cap applied to the singleflight map. */
export const INFLIGHT_SNAPSHOT_REQUEST_CAP = MAX_INFLIGHT_SNAPSHOT_REQUESTS

function dedupeSnapshotRequest(
  key: string,
  factory: () => Promise<PublicSnapshotResult>
): Promise<PublicSnapshotResult> {
  const existing = inflightSnapshotRequests.get(key)
  if (existing) return existing
  if (inflightSnapshotRequests.size >= MAX_INFLIGHT_SNAPSHOT_REQUESTS) {
    incrementMetric('public_inflight_dedupe_overflow_total', {})
    return factory()
  }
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
  const { browserTTL, cdnTTL } = readEmbeddedHeaderTtls(stored)
  return {
    success: true,
    data: {
      // A stored snapshot is always a COMPLETE generation: `finalizeSnapshot` refuses to
      // cache a truncated one, so the hit path never carries the flag.
      payload: stripEmbeddedTtls(stored) as unknown as PublicContentPayload,
      cache: {
        cacheTag: mergeCacheTags(cacheTag, readEmbeddedCacheTags(stored)),
        browserTTL,
        cdnTTL,
        debugHeaders: tracker.toHeaders(),
      },
    },
  }
}

function resolveVariantParam(variantParam: string): string {
  return variantParam.includes('.') ? (variantParam.split('.')[0] ?? variantParam) : variantParam
}

/**
 * A populate name is attacker text that lands verbatim in the snapshot key, so
 * it first has to look like a field name at all. The character class is the one
 * the filter surface already enforces for field paths (DATA_FIELD_REGEX in
 * query-filter.ts) and MAX_VALUE_LEN is its existing per-value cap; dots are
 * dropped because relations are matched on a whole `field_name`, never a path.
 * Together they stop a name from injecting `:` key segments or growing a key
 * without bound.
 */
const POPULATE_NAME_REGEX = new RegExp(`^[A-Za-z0-9_-]{1,${MAX_VALUE_LEN}}$`)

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
 * Bounds a populate list to names the collection actually declares.
 *
 * Unknown names resolve nothing (the relations lookup filters on field_name and
 * matches no row) yet used to mint their own snapshot key, so one IP could inflate
 * KV cardinality and its own write volume with `?populate=<random>`. Deriving the
 * token from the surviving names collapses every such spelling onto the key the
 * identical (relation-free) payload already uses.
 *
 * `fields` is NOT NULL in the collections schema, so a real row always declares
 * its fields; a row handed to us without metadata keeps the pre-validation token
 * instead of losing every name, because absent metadata cannot prove a name is
 * unknown. Legitimate names are untouched, so response shape does not change.
 */
function bindPopulateToCollection(
  requested: { cacheToken: string; fieldNames: string[] },
  collection: Pick<CollectionRow, 'fields'> | null | undefined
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

function parseRangeHeader(
  rangeHeader: string,
  total: number
): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim())
  if (!match) return null
  const [, startStr, endStr] = match
  if (!startStr && !endStr) return null
  if (!startStr) {
    const suffix = Number.parseInt(endStr as string, 10)
    if (!Number.isFinite(suffix) || suffix <= 0) return null
    if (suffix >= total) return { start: 0, end: total - 1 }
    return { start: total - suffix, end: total - 1 }
  }
  const start = Number.parseInt(startStr as string, 10)
  if (!Number.isFinite(start) || start < 0 || start >= total) return null
  if (!endStr) return { start, end: total - 1 }
  const end = Number.parseInt(endStr as string, 10)
  if (!Number.isFinite(end) || end < start) return null
  return { start, end: Math.min(end, total - 1) }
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
  }): Promise<PublicResult<Response>> {
    const { db, r2, assetId, variantParam, accept, tenantId, transform, requestUrl, isRaw, rangeHeader } = params
    const variant = resolveVariantParam(variantParam)

    const hasTransform = Boolean(
      transform &&
        (transform.width || transform.height || transform.fit || transform.format)
    )

    // When deployed on Cloudflare Workers, route through Cloudflare edge image transforms.
    // Use isRaw guard and strip transform search params to avoid infinite subrequest recursion.
    if (hasTransform && requestUrl && !isRaw) {
      try {
        const rawUrl = new URL(requestUrl)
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
              width: transform?.width,
              height: transform?.height,
              fit: transform?.fit,
              format: transform?.format || 'auto',
            },
          } as unknown as RequestInitCfProperties,
        })
        if (edgeRes.ok) {
          const edgeHeaders = new Headers(edgeRes.headers)
          edgeHeaders.set('x-edgecms-cache', 'hit')
          edgeHeaders.set('x-image-transform', 'cf-edge')
          // Body depends on client Accept and the raw-image bypass header.
          edgeHeaders.set('Vary', 'Accept, x-edgecms-raw-image')
          const edgeAssetCacheTag = buildAssetCacheTags(assetId, variant)
          if (edgeAssetCacheTag) edgeHeaders.set('Cache-Tag', edgeAssetCacheTag)
          return {
            success: true,
            data: new Response(edgeRes.body, {
              status: edgeRes.status,
              headers: edgeHeaders,
            }),
          }
        }
      } catch {
        // Fall back to raw R2 object bytes in local miniflare or test environments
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

    const readRange = hasTransform ? null : rangeHeader
    let object = await readAsset(r2, resolved.data.key, readRange)
    let contentType = resolved.data.contentType
    let objectKey = resolved.data.key
    if (!object && resolved.data.fallbackKey !== resolved.data.key) {
      // Single-DB-call fallback: reuse originalKey from the first resolve (no second query).
      object = await readAsset(r2, resolved.data.fallbackKey, readRange)
      contentType = resolved.data.fallbackContentType
      objectKey = resolved.data.fallbackKey
    }
    if (!object) {
      return { success: false, error: { status: 404, message: 'Asset variant not found' } }
    }

    // The bytes below are the R2 object as stored: the edge transform never ran
    // (it was bypassed with x-edgecms-raw-image, unavailable in this runtime, or
    // failed). Declaring the *requested* format here would label a PNG as
    // image/webp — or image/json — on a response cached immutably for a year, so
    // every consumer trusting the declared type would parse the wrong thing.
    // Authoritative order for the declared type: the bytes' own stored metadata,
    // then the DB-derived variant type. Never the requested transform format.
    const storedType = (object as unknown as { httpMetadata?: { contentType?: unknown } })
      .httpMetadata?.contentType
    const servedContentType =
      typeof storedType === 'string' && storedType.length > 0 ? storedType : contentType

    if (hasTransform && transform?.format && transform.format !== 'auto') {
      logger.warn('asset_transform_fallback_type_mismatch', {
        assetId,
        variant,
        requestedFormat: transform.format,
        servedContentType,
      })
      incrementMetric('asset_transform_fallback_total', { requested_format: transform.format })
    }

    const assetCacheTag = buildAssetCacheTags(assetId, variant)
    const headers: Record<string, string> = {
      'Cache-Control': 'public, max-age=31536000, immutable',
      'CDN-Cache-Control': 'public, max-age=31536000',
      // Variant selection depends on client Accept (format negotiation) and
      // the client-settable x-edgecms-raw-image bypass header — caches must
      // not serve one variant for another.
      Vary: 'Accept, x-edgecms-raw-image',
      'Content-Type': servedContentType,
      'x-edgecms-cache': 'hit',
      'x-image-transform': hasTransform ? 'fallback' : 'none',
      'Accept-Ranges': 'bytes',
    }
    if (assetCacheTag) {
      // Pairs with cdnPurgeService.purgeCloudflareCacheTags: without a tag there
      // is no way to evict a year-immutable asset when it is deleted or re-rendered.
      headers['Cache-Tag'] = assetCacheTag
    }
    if (hasTransform) {
      headers['x-image-transform-params'] = JSON.stringify(transform)
    }

    // R2 Range requests: serve partial content with 206 when the client
    // sends `Range: bytes=start-end` and the object size is known.
    // Range + transform is not combined — transforms return full bodies above.
    if (rangeHeader && !hasTransform) {
      const total = (object as unknown as { size?: unknown }).size
      if (typeof total === 'number' && Number.isFinite(total) && total > 0) {
        const range = parseRangeHeader(rangeHeader, total)
        if (range) {
          const length = range.end - range.start + 1
          const ranged = hasSlice(object, range.start, length)
            ? object
            : await r2.get(objectKey, { range: { offset: range.start, length } })
          const body = (ranged as unknown as { body?: unknown } | null)?.body
          if (ranged && body !== undefined) {
            return {
              success: true,
              data: new Response(ranged.body as unknown as typeof object.body, {
                status: 206,
                headers: {
                  ...headers,
                  'Content-Range': `bytes ${range.start}-${range.end}/${total}`,
                  'Content-Length': String(range.end - range.start + 1),
                },
              }),
            }
          }
        }
      }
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
    } = params
    const filterHash = await hashFilterParams(filters, sort ?? [])
    const tracker = new CacheMetadataTracker()
    const tenantScope = tenantId ?? GLOBAL_CACHE_SCOPE
    const baseKey = `snapshot:${collectionSlug}:${locale}:list:${page}:${perPage}:${filterHash}`
    const version = await kvService.getCurrentVersion(kv, collectionSlug, locale, tenantScope)
    const versionedKey = kvService.getVersionedKey(`${baseKey}:${PUBLIC_SNAPSHOT_REVISION}`, version, tenantScope)

    const snapshot = await kvService.getSnapshot(kv, versionedKey, tracker)
    const cacheTag = `collection:${collectionSlug},locale:${locale}`
    if (snapshot) {
      return buildCachedPublicResult(snapshot, cacheTag, tracker)
    }

    const collection =
      preloadedCollection === undefined
        ? await publicRepository.findCollectionBySlug(db, collectionSlug, tenantId)
        : preloadedCollection
    if (!collection) {
      return { success: false, error: { status: 404, message: 'Collection not found' } }
    }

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

      // R7-A: the list route used to generate OUTSIDE any budget, so `consumeStatements`
      // saw no ancestor and returned true unconditionally — a 100-entry page over a dense
      // graph issues ~200 statements (measured) with nothing to stop it growing and no way
      // to report a shortfall. Same bound as the entry route.
      const { entries: generatedSnapshot, truncated } = await runWithPopulateBudget(
        POPULATE_MAX_RELATION_STATEMENTS,
        () =>
          snapshotService.generateListSnapshot(
            db,
            collectionSlug,
            locale,
            tenantId,
            { page, perPage },
            { extraConditions, orderByClause },
            collection
          ),
        { collectionSlug, locale }
      )

      if (!generatedSnapshot) {
        return { success: false, error: { status: 404, message: 'Collection not found' } }
      }

      return finalizeSnapshot(generatedSnapshot, {
        db,
        kv,
        collection,
        locale,
        versionedKey,
        scopedBaseKey: `${tenantScope}:${baseKey}`,
        cacheTag,
        tracker,
        resolvesRelations: true,
        populateTruncated: truncated,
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
    } = params
    const tracker = new CacheMetadataTracker()
    const requestedPopulate = normalizePopulateQuery(populateParam)
    const needsDeclaredFields =
      requestedPopulate.fieldNames.length > 0 && requestedPopulate.fieldNames[0] !== '*'
    // A populate-bearing request can only mint its key against the collection's
    // declared fields, so it pays the (indexed, single-row) collection read up
    // front. Every other request — and the whole list/singleton path — keeps the
    // zero-D1 KV-hit contract.
    const populateCollection =
      needsDeclaredFields && preloadedCollection === undefined
        ? await publicRepository.findCollectionBySlug(db, collectionSlug, tenantId)
        : preloadedCollection
    const { cacheToken, fieldNames } = bindPopulateToCollection(requestedPopulate, populateCollection)
    const normalizedDepth = Math.min(Math.max(depth, 1), 3)
    const tenantScope = tenantId ?? GLOBAL_CACHE_SCOPE
    const baseKey = `snapshot:${collectionSlug}:${locale}:entry:${idOrSlug}:${cacheToken}:${normalizedDepth}`
    const version = await kvService.getCurrentVersion(kv, collectionSlug, locale, tenantScope)
    const versionedKey = kvService.getVersionedKey(`${baseKey}:${PUBLIC_SNAPSHOT_REVISION}`, version, tenantScope)

    const snapshot = await kvService.getSnapshot(kv, versionedKey, tracker)
    const cacheTag = `collection:${collectionSlug},locale:${locale},entry:${idOrSlug}`
    if (snapshot) {
      return buildCachedPublicResult(snapshot, cacheTag, tracker)
    }

    const collection =
      populateCollection === undefined
        ? await publicRepository.findCollectionBySlug(db, collectionSlug, tenantId)
        : populateCollection
    if (!collection) {
      return { success: false, error: { status: 404, message: 'Collection not found' } }
    }

    return dedupeSnapshotRequest(versionedKey, async () => {
      // R6-U: this path is no-store by construction (see finalizeSnapshot), so every
      // anonymous hit pays the relation cost. Bound the D1 statements per request and
      // degrade (shallower payload + `populateTruncated`) instead of failing. The
      // budget lives on the async frame, so it covers both snapshotService's internal
      // populateMany call and any deeper recursion without a global flag.
      const { entries: generatedSnapshot, truncated } = await runWithPopulateBudget(
        POPULATE_MAX_RELATION_STATEMENTS,
        () =>
          snapshotService.generateEntrySnapshot(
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
          ),
        { collectionSlug, locale }
      )

      if (!generatedSnapshot) {
        return {
          success: false,
          error: { status: 404, message: 'Entry not found or not published' },
        }
      }

      return finalizeSnapshot(generatedSnapshot, {
        db,
        kv,
        collection,
        locale,
        entryId: generatedSnapshot.entry.id,
        versionedKey,
        scopedBaseKey: `${tenantScope}:${baseKey}`,
        cacheTag,
        tracker,
        // Deliberately the RAW request rather than the surviving names: this feeds
        // finalizeSnapshot's no-store branch for collections with relation fields.
        // Keying it on validation would move those responses from no-store to
        // cacheable, which is a caching-contract change this lane must not make.
        resolvesRelations: requestedPopulate.fieldNames.length > 0,
        populateTruncated: truncated,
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
  }): Promise<PublicSnapshotResult> {
    const { db, kv, collectionSlug, locale, tenantId, preloadedCollection } = params
    const tracker = new CacheMetadataTracker()
    const tenantScope = tenantId ?? GLOBAL_CACHE_SCOPE
    const baseKey = `snapshot:${collectionSlug}:${locale}:singleton`
    const version = await kvService.getCurrentVersion(kv, collectionSlug, locale, tenantScope)
    const versionedKey = kvService.getVersionedKey(`${baseKey}:${PUBLIC_SNAPSHOT_REVISION}`, version, tenantScope)

    const snapshot = await kvService.getSnapshot(kv, versionedKey, tracker)
    const cacheTag = `collection:${collectionSlug},locale:${locale}`
    if (snapshot) {
      return buildCachedPublicResult(snapshot, cacheTag, tracker)
    }

    const collection =
      preloadedCollection === undefined
        ? await publicRepository.findCollectionBySlug(db, collectionSlug, tenantId)
        : preloadedCollection
    if (!collection) {
      return { success: false, error: { status: 404, message: 'Collection not found' } }
    }

    if (!collection.singleton) {
      return { success: false, error: { status: 400, message: 'Collection is not a singleton' } }
    }

    return dedupeSnapshotRequest(versionedKey, async () => {
      const entry = await publicRepository.findFirstVisibleEntryForCollection(db, collection.id)
      if (!entry) {
        return {
          success: false,
          error: { status: 404, message: 'No published entry found for singleton collection' },
        }
      }

      // R7-A: no `queryPattern` means the historical depth-2 wildcard populate, i.e. the
      // densest shape on this surface (measured ~202 statements / ~20,200 rows over a
      // 1 -> 100 -> 10,000 graph). It used to run with no budget ancestor at all, so it
      // could neither stop nor report.
      const { entries: generatedSnapshot, truncated } = await runWithPopulateBudget(
        POPULATE_MAX_RELATION_STATEMENTS,
        () =>
          snapshotService.generateEntrySnapshot(
            db,
            collectionSlug,
            entry.id,
            locale,
            tenantId,
            undefined,
            collection
          ),
        { collectionSlug, locale }
      )
      if (!generatedSnapshot) {
        return { success: false, error: { status: 404, message: 'Failed to generate snapshot' } }
      }

      return finalizeSnapshot(generatedSnapshot, {
        db,
        kv,
        collection,
        locale,
        entryId: entry.id,
        versionedKey,
        scopedBaseKey: `${tenantScope}:${baseKey}`,
        cacheTag,
        tracker,
        resolvesRelations: true,
        populateTruncated: truncated,
      })
    })
  },
}
