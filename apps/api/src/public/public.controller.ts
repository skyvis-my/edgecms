import { Elysia, t } from 'elysia'
import { assetsService } from '@/assets/assets.service'
import type { Env } from '@/env'
import { parsePublicFilters } from '@/public/query-filter'
import { withTenantBindings } from '@/tenants/with-tenant-bindings'
import { getRequestUrl } from '@/shared/utils/request-url'
import { publicService, type ImageTransformOptions } from './public.service'
import { isIfNoneMatch, serveByteRangeRequest, buildImmutableNotModifiedResponse } from './http-validators'
import { publicRepository } from './public.repository'
import type { CollectionRow } from '@/collections/collections.repository'
import { generatePreviewToken, verifyPreviewToken } from './preview-token'
import { handleX402Gate } from './x402.middleware'

type CacheHeaders = Record<string, string | number | string[] | undefined>
const PUBLIC_STALE_WHILE_REVALIDATE_SECONDS = 300
const PUBLIC_CDN_STALE_WHILE_REVALIDATE_SECONDS = 3600
const PUBLIC_STALE_IF_ERROR_SECONDS = 86400

const IMAGE_TRANSFORM_MAX_DIMENSION = 4096
const IMAGE_TRANSFORM_FITS = ['scale-down', 'contain', 'cover', 'crop', 'pad'] as const
const IMAGE_TRANSFORM_FORMATS = ['auto', 'webp', 'avif', 'jpeg', 'png', 'json'] as const

function parseBoundedDimension(value: string | undefined): number | undefined {
  if (!value) return undefined
  const parsed = Number.parseInt(value, 10)
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > IMAGE_TRANSFORM_MAX_DIMENSION) {
    return undefined
  }
  return parsed
}

function parseImageTransformQuery(query: Record<string, string | undefined>): ImageTransformOptions {
  const fit = query.fit as ImageTransformOptions['fit']
  const format = (query.format || query.f) as ImageTransformOptions['format']

  return {
    width: parseBoundedDimension(query.w || query.width),
    height: parseBoundedDimension(query.h || query.height),
    fit: fit && IMAGE_TRANSFORM_FITS.includes(fit) ? fit : undefined,
    format: format && IMAGE_TRANSFORM_FORMATS.includes(format) ? format : undefined,
  }
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback
  const parsed = Number.parseInt(value, 10)
  if (Number.isNaN(parsed) || parsed < 1) return fallback
  return parsed
}

/** Shared secret resolution for the x402 gate and preview-token handlers. */
function resolveX402Secret(workerEnv: Env | undefined): string {
  return workerEnv?.BETTER_AUTH_SECRET || workerEnv?.EDGECMS_API_KEY || 'edgecms_secret'
}

function resolvePreviewSecret(workerEnv: Env | undefined): string {
  return (
    workerEnv?.PREVIEW_SECRET ||
    workerEnv?.BETTER_AUTH_SECRET ||
    workerEnv?.EDGECMS_API_KEY ||
    'edgecms_preview_secret'
  )
}

function setPublicMissCache(headers: CacheHeaders) {
  headers['Cache-Control'] = 'no-store'
  headers['CDN-Cache-Control'] = 'no-store'
  headers['x-edgecms-cache'] = 'miss'
}

import { generateWeakETag } from './etag'

function respondWithSnapshot(
  set: { status?: number | string; headers: CacheHeaders },
  cache: {
    cacheTag: string
    browserTTL: number
    cdnTTL: number
    debugHeaders?: Record<string, string>
    etag?: string
    rawJson?: string
  },
  payload: unknown,
  ifNoneMatch: string | null
): Response | unknown {
  const cacheTag = cache.cacheTag
  const etag = cache.etag ?? generateWeakETag(cacheTag, payload)
  if (isIfNoneMatch(ifNoneMatch, etag)) {
    setPublicCacheHeaders(
      set.headers,
      cacheTag,
      cache.browserTTL,
      cache.cdnTTL,
      cache.debugHeaders,
      etag
    )
    const responseHeaders: Record<string, string> = {}
    for (const [k, v] of Object.entries(set.headers)) {
      if (v !== undefined) {
        responseHeaders[k] = String(v)
      }
    }
    return new Response(null, {
      status: 304,
      headers: responseHeaders,
    })
  }

  setPublicCacheHeaders(
    set.headers,
    cacheTag,
    cache.browserTTL,
    cache.cdnTTL,
    cache.debugHeaders,
    etag
  )

  if (cache.rawJson) {
    const responseHeaders: Record<string, string> = {
      'content-type': 'application/json; charset=utf-8',
    }
    for (const [k, v] of Object.entries(set.headers)) {
      if (v !== undefined) {
        responseHeaders[k] = String(v)
      }
    }
    return new Response(cache.rawJson, {
      status: 200,
      headers: responseHeaders,
    })
  }

  return payload
}

function setPublicCacheHeaders(
  headers: CacheHeaders,
  cacheTag: string,
  browserTTL: number,
  cdnTTL: number,
  debugHeaders?: Record<string, string>,
  etag?: string
) {
  headers['Cache-Control'] =
    `public, max-age=${browserTTL}, ` +
    `stale-while-revalidate=${PUBLIC_STALE_WHILE_REVALIDATE_SECONDS}, ` +
    `stale-if-error=${PUBLIC_STALE_IF_ERROR_SECONDS}`
  headers['CDN-Cache-Control'] =
    `public, max-age=${cdnTTL}, ` +
    `stale-while-revalidate=${PUBLIC_CDN_STALE_WHILE_REVALIDATE_SECONDS}, ` +
    `stale-if-error=${PUBLIC_STALE_IF_ERROR_SECONDS}`
  headers.Vary = 'Accept-Encoding'
  headers['Cache-Tag'] = cacheTag
  if (etag) {
    headers.ETag = etag
  }
  headers['x-edgecms-cache'] =
    debugHeaders?.['x-edgecms-cache'] ??
    (debugHeaders?.['X-Cache-Status'] ? debugHeaders['X-Cache-Status'].toLowerCase() : 'miss')
  if (debugHeaders) {
    for (const [key, value] of Object.entries(debugHeaders)) {
      headers[key] = value
    }
    const serverTiming = toServerTiming(debugHeaders)
    if (serverTiming) headers['Server-Timing'] = serverTiming
  }
}

/**
 * Standard `Server-Timing` view of the cache tracker headers, so clients and
 * benchmarks can separate in-Worker time from network time:
 * `cache;desc="memory";dur=1`.
 */
function toServerTiming(debugHeaders: Record<string, string>): string | undefined {
  const source = debugHeaders['X-Cache-Source']
  const duration = Number.parseFloat(debugHeaders['X-Response-Time'] ?? '')
  if (!source || !Number.isFinite(duration)) return undefined
  return `cache;desc="${source.replace(/[^a-z]/gi, '')}";dur=${duration}`
}

export const publicController = new Elysia({ prefix: '/api/public', normalize: 'typebox' })
  .use(withTenantBindings)
  .get('/assets/:assetId/:variant/:format', {
    params: t.Object({
      assetId: t.String({ minLength: 1 }),
      variant: t.String({ minLength: 1 }),
      format: t.String({ minLength: 1 }),
    }),
  }, async (ctx) => {
    const { params, query, set, request, db, r2, tenantCtx } = ctx
    const result = await assetsService.getPublicVariant(
      db,
      r2,
      params.assetId,
      params.variant,
      params.format,
      tenantCtx?.tenant.id
    )

    if (!result) {
      const transform = parseImageTransformQuery(query as Record<string, string | undefined>)
      const fallback = await publicService.getAssetVariant({
        db,
        r2,
        assetId: params.assetId,
        variantParam: params.variant,
        accept: request.headers.get('accept'),
        tenantId: tenantCtx?.tenant.id,
        transform,
        requestUrl: request.url,
        rangeHeader: request.headers.get('range'),
        ifNoneMatch: request.headers.get('if-none-match'),
      })
      if (!fallback.success) {
        set.status = fallback.error.status
        setPublicMissCache(set.headers)
        return { error: fallback.error.message }
      }

      return fallback.data
    }

    const tenantScope = tenantCtx?.tenant.id || 'global'
    const etag = (result.object as unknown as { httpEtag?: string; etag?: string }).httpEtag ||
      (result.object as unknown as { httpEtag?: string; etag?: string }).etag
    const ifNoneMatch = request.headers.get('if-none-match')
    const rangeHeader = request.headers.get('range')

    const assetHeaders: Record<string, string> = {
      'Content-Type':
        result.object.httpMetadata?.contentType ?? `image/${params.format}`,
      'Cache-Control': 'public, max-age=31536000, immutable',
      'CDN-Cache-Control': 'public, max-age=31536000',
      'Vary': 'Accept',
      'x-edgecms-cache': 'hit',
      'Accept-Ranges': 'bytes',
      'Cache-Tag': `t:${tenantScope}:a:${params.assetId}`,
    }
    if (etag) {
      assetHeaders.ETag = etag
    }

    if (etag && isIfNoneMatch(ifNoneMatch, etag)) {
      return buildImmutableNotModifiedResponse(`t:${tenantScope}:a:${params.assetId}`, etag)
    }

    if (rangeHeader) {
      const rangeResponse = await serveByteRangeRequest({
        rangeHeader,
        ifRange: request.headers.get('if-range'),
        etag,
        total: (result.object as unknown as { size?: unknown }).size,
        cacheTag: `t:${tenantScope}:a:${params.assetId}`,
        baseHeaders: assetHeaders,
        getSlice: (offset, length) =>
          r2.get(result.variant.objectKey, { range: { offset, length } }),
      })
      if (rangeResponse) return rangeResponse
    }

    return new Response(result.object.body, {
      headers: assetHeaders,
    })
  })
  .get('/assets/:assetId/:variant', {
    params: t.Object({
      assetId: t.String({ minLength: 1 }),
      variant: t.String({ minLength: 1 }),
    }),
  }, async (ctx) => {
    const { params, query, set, request, db, r2, tenantCtx } = ctx
    const transform = parseImageTransformQuery(query as Record<string, string | undefined>)

    const result = await publicService.getAssetVariant({
      db,
      r2,
      assetId: params.assetId,
      variantParam: params.variant,
      accept: request.headers.get('accept'),
      tenantId: tenantCtx?.tenant.id,
      transform,
      requestUrl: request.url,
      isRaw: request.headers.get('x-edgecms-raw-image') === '1',
      rangeHeader: request.headers.get('range'),
      ifNoneMatch: request.headers.get('if-none-match'),
    })

    if (!result.success) {
      set.status = result.error.status
      setPublicMissCache(set.headers)
      return { error: result.error.message }
    }

    return result.data
  })
  .get('/assets/:assetId', {
    params: t.Object({
      assetId: t.String({ minLength: 1 }),
    }),
  }, async (ctx) => {
    const { params, query, set, request, db, r2, tenantCtx } = ctx
    const transform = parseImageTransformQuery(query as Record<string, string | undefined>)

    const result = await publicService.getAssetVariant({
      db,
      r2,
      assetId: params.assetId,
      variantParam: 'original',
      accept: request.headers.get('accept'),
      tenantId: tenantCtx?.tenant.id,
      transform,
      requestUrl: request.url,
      isRaw: request.headers.get('x-edgecms-raw-image') === '1',
      rangeHeader: request.headers.get('range'),
      ifNoneMatch: request.headers.get('if-none-match'),
    })

    if (!result.success) {
      set.status = result.error.status
      setPublicMissCache(set.headers)
      return { error: result.error.message }
    }

    return result.data
  })
  .get('/:collectionSlug', {
    params: t.Object({
      collectionSlug: t.String({ minLength: 1 }),
    }),
    query: t.Object({
      locale: t.Optional(t.String()),
      page: t.Optional(t.String()),
      perPage: t.Optional(t.String()),
      sort: t.Optional(t.String()),
    }),
  }, async (ctx) => {
    const { params, query, set, request, db, kv, tenantCtx, workerEnv } = ctx
    const page = parsePositiveInt(query.page as string | undefined, 1)
    const perPage = Math.min(100, parsePositiveInt(query.perPage as string | undefined, 20))

    const x402Res = await handleX402Gate(ctx, {
      secret: resolveX402Secret(workerEnv),
      collectionSlug: params.collectionSlug,
      kv,
    })
    if (x402Res) return x402Res

    const rawQuery = Object.fromEntries(getRequestUrl(request).searchParams.entries()) as Record<
      string,
      string | undefined
    >
    const { filters, sort, errors } = parsePublicFilters(rawQuery)
    if (errors.length > 0) {
      set.status = 400
      setPublicMissCache(set.headers)
      return { error: 'Invalid filter parameters', details: errors }
    }

    // Resolve the collection lazily and at most once: KV/memory hits never
    // touch D1, and the singleton-alias fallback below reuses the lookup the
    // list miss already made instead of running a second query. A failed
    // lookup reads as "not found" (404, no-store), as before, never a 500.
    let collectionLookup: Promise<CollectionRow | null> | undefined
    const resolveCollection = () => {
      collectionLookup ??= publicRepository
        .findCollectionBySlug(db, params.collectionSlug, tenantCtx?.tenant.id)
        .then((row) => row ?? null)
        .catch(() => null)
      return collectionLookup
    }

    const result = await publicService.getCollectionList({
      db,
      kv,
      collectionSlug: params.collectionSlug,
      locale: (query.locale as string) || 'en',
      page,
      perPage,
      tenantId: tenantCtx?.tenant.id,
      filters,
      sort,
      resolveCollection,
      waitUntil: ctx,
    })

    if (!result.success && result.error.status === 404) {
      const singletonFallback = await publicService.getSingletonEntry({
        db,
        kv,
        collectionSlug: params.collectionSlug,
        locale: (query.locale as string) || 'en',
        tenantId: tenantCtx?.tenant.id,
        resolveCollection,
        waitUntil: ctx,
      })

      if (singletonFallback.success) {
        return respondWithSnapshot(
          set,
          singletonFallback.data.cache,
          singletonFallback.data.payload,
          request.headers.get('if-none-match')
        )
      }
    }

    if (!result.success) {
      set.status = result.error.status
      setPublicMissCache(set.headers)
      return { error: result.error.message }
    }

    return respondWithSnapshot(
      set,
      result.data.cache,
      result.data.payload,
      request.headers.get('if-none-match')
    )
  })
  .get('/:collectionSlug/:entryIdOrSlug', {
    params: t.Object({
      collectionSlug: t.String({ minLength: 1 }),
      entryIdOrSlug: t.String({ minLength: 1 }),
    }),
    query: t.Object({
      locale: t.Optional(t.String()),
      populate: t.Optional(t.String()),
      depth: t.Optional(t.String()),
    }),
  }, async (ctx) => {
    const { params, query, set, db, kv, tenantCtx, workerEnv, request } = ctx
    const depthParam = Number.parseInt((query.depth as string) || '1', 10)
    const depth = Math.min(Math.max(depthParam, 1), 3)

    const x402Res = await handleX402Gate(ctx, {
      secret: resolveX402Secret(workerEnv),
      collectionSlug: params.collectionSlug,
      kv,
    })
    if (x402Res) return x402Res

    const result = await publicService.getCollectionEntry({
      db,
      kv,
      collectionSlug: params.collectionSlug,
      idOrSlug: params.entryIdOrSlug,
      locale: (query.locale as string) || 'en',
      populateParam: (query.populate as string) || '',
      depth,
      tenantId: tenantCtx?.tenant.id,
      waitUntil: ctx,
    })

    if (!result.success) {
      set.status = result.error.status
      setPublicMissCache(set.headers)
      return { error: result.error.message }
    }

    return respondWithSnapshot(
      set,
      result.data.cache,
      result.data.payload,
      request.headers.get('if-none-match')
    )
  })
  .get('/singleton/:collectionSlug', {
    params: t.Object({
      collectionSlug: t.String({ minLength: 1 }),
    }),
    query: t.Object({
      locale: t.Optional(t.String()),
    }),
  }, async (ctx) => {
    const { params, query, set, db, kv, tenantCtx, workerEnv, request } = ctx

    const x402Res = await handleX402Gate(ctx, {
      secret: resolveX402Secret(workerEnv),
      collectionSlug: params.collectionSlug,
      kv,
    })
    if (x402Res) return x402Res

    const result = await publicService.getSingletonEntry({
      db,
      kv,
      collectionSlug: params.collectionSlug,
      locale: (query.locale as string) || 'en',
      tenantId: tenantCtx?.tenant.id,
    })

    if (!result.success) {
      set.status = result.error.status
      setPublicMissCache(set.headers)
      return { error: result.error.message }
    }

    return respondWithSnapshot(
      set,
      result.data.cache,
      result.data.payload,
      request.headers.get('if-none-match')
    )
  })
  .post('/preview-token', {
    body: t.Object({
      tenantSlug: t.Optional(t.String()),
      entrySlug: t.Optional(t.String()),
      entryId: t.Optional(t.String()),
      collectionSlug: t.Optional(t.String()),
      previewUrl: t.Optional(t.String()),
      ttlSeconds: t.Optional(t.Number()),
    }),
  }, async (ctx) => {
    const { body, params, set, tenantCtx, workerEnv } = ctx
    const tenantSlug =
      tenantCtx?.tenant.slug ||
      (params as Record<string, string | undefined> | undefined)?.tenantSlug ||
      body?.tenantSlug

    if (!tenantSlug) {
      set.status = 400
      return { error: 'Tenant context or tenantSlug is required' }
    }

    const secret = resolvePreviewSecret(workerEnv)

    const result = await generatePreviewToken({
      tenantSlug,
      entrySlug: body.entrySlug,
      entryId: body.entryId,
      collectionSlug: body.collectionSlug,
      previewUrl: body.previewUrl,
      ttlSeconds: body.ttlSeconds,
      secret,
    })

    return result
  })
  .post('/preview-token/verify', {
    body: t.Object({
      token: t.String(),
      tenantSlug: t.Optional(t.String()),
    }),
  }, async (ctx) => {
    const { body, params, set, tenantCtx, workerEnv } = ctx
    const expectedTenantSlug =
      tenantCtx?.tenant.slug ||
      (params as Record<string, string | undefined> | undefined)?.tenantSlug ||
      body?.tenantSlug

    const secret = resolvePreviewSecret(workerEnv)

    const result = await verifyPreviewToken(body.token, secret, {
      expectedTenantSlug: expectedTenantSlug || undefined,
    })

    if (!result.valid) {
      set.status = 401
      return { valid: false, error: result.error }
    }

    return { valid: true, payload: result.payload }
  })
