import { env } from 'cloudflare:workers'
import { Elysia, t } from 'elysia'
import { assetsService } from '@/assets/assets.service'
import type { Env } from '@/env'
import { parsePublicFilters } from '@/public/query-filter'
import { hasTenantContext, resolveTenantBindings } from '@/tenants/tenant-context'
import { getRequestUrl } from '@/shared/utils/request-url'
import { publicService } from './public.service'

type CacheHeaders = Record<string, string | number>
const PUBLIC_STALE_WHILE_REVALIDATE_SECONDS = 300
const PUBLIC_CDN_STALE_WHILE_REVALIDATE_SECONDS = 3600
const PUBLIC_STALE_IF_ERROR_SECONDS = 86400

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback
  const parsed = Number.parseInt(value, 10)
  if (Number.isNaN(parsed) || parsed < 1) return fallback
  return parsed
}

function setPublicMissCache(headers: CacheHeaders) {
  headers['Cache-Control'] = 'no-store'
  headers['CDN-Cache-Control'] = 'no-store'
  headers['x-edgecms-cache'] = 'miss'
}

function setPublicCacheHeaders(
  headers: CacheHeaders,
  cacheTag: string,
  browserTTL: number,
  cdnTTL: number,
  debugHeaders?: Record<string, string>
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
  headers['x-edgecms-cache'] =
    debugHeaders?.['x-edgecms-cache'] ??
    (debugHeaders?.['X-Cache-Status'] ? debugHeaders['X-Cache-Status'].toLowerCase() : 'miss')
  if (debugHeaders) {
    for (const [key, value] of Object.entries(debugHeaders)) {
      headers[key] = value
    }
  }
}

export const publicController = new Elysia({ prefix: '/api/public', normalize: 'typebox' })
  .get('/assets/:assetId/:variant/:format', async (ctx) => {
    const workerEnv = env as unknown as Env
    const tenantCtx = hasTenantContext(ctx) ? ctx.tenant : undefined
    const { db, r2 } = resolveTenantBindings(tenantCtx, workerEnv)

    const result = await assetsService.getPublicVariant(
      db,
      r2,
      ctx.params.assetId,
      ctx.params.variant,
      ctx.params.format,
      tenantCtx?.tenant.id
    )

    if (!result) {
      const fallback = await publicService.getAssetVariant({
        db,
        r2,
        assetId: ctx.params.assetId,
        variantParam: ctx.params.variant,
        accept: ctx.request.headers.get('accept'),
        tenantId: tenantCtx?.tenant.id,
      })
      if (!fallback.success) {
        ctx.set.status = fallback.error.status
        setPublicMissCache(ctx.set.headers)
        return { error: fallback.error.message }
      }

      return fallback.data
    }

    return new Response(result.object.body, {
      headers: {
        'Content-Type':
          result.object.httpMetadata?.contentType ?? `image/${ctx.params.format}`,
        'Cache-Control': 'public, max-age=31536000, immutable',
        'CDN-Cache-Control': 'public, max-age=31536000',
        'x-edgecms-cache': 'hit',
      },
    })
  })
  .get('/assets/:assetId/:variant', async (ctx) => {
    const workerEnv = env as unknown as Env
    const tenantCtx = hasTenantContext(ctx) ? ctx.tenant : undefined
    const { db, r2 } = resolveTenantBindings(tenantCtx, workerEnv)

    const result = await publicService.getAssetVariant({
      db,
      r2,
      assetId: ctx.params.assetId,
      variantParam: ctx.params.variant,
      accept: ctx.request.headers.get('accept'),
      tenantId: tenantCtx?.tenant.id,
    })

    if (!result.success) {
      ctx.set.status = result.error.status
      setPublicMissCache(ctx.set.headers)
      return { error: result.error.message }
    }

    return result.data
  })
  .get(
    '/:collectionSlug',
    async (ctx) => {
      const { params, query, set } = ctx
      const page = parsePositiveInt(query.page as string | undefined, 1)
      const perPage = Math.min(100, parsePositiveInt(query.perPage as string | undefined, 20))

      const workerEnv = env as unknown as Env
      const tenantCtx = hasTenantContext(ctx) ? ctx.tenant : undefined
      const { db, kv } = resolveTenantBindings(tenantCtx, workerEnv)

      const rawQuery = Object.fromEntries(getRequestUrl(ctx.request).searchParams.entries()) as Record<
        string,
        string | undefined
      >
      const { filters, sort, errors } = parsePublicFilters(rawQuery)
      if (errors.length > 0) {
        set.status = 400
        setPublicMissCache(set.headers)
        return { error: 'Invalid filter parameters', details: errors }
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
      })

      if (!result.success && result.error.status === 404) {
        const singletonFallback = await publicService.getSingletonEntry({
          db,
          kv,
          collectionSlug: params.collectionSlug,
          locale: (query.locale as string) || 'en',
          tenantId: tenantCtx?.tenant.id,
        })

        if (singletonFallback.success) {
          setPublicCacheHeaders(
            set.headers,
            singletonFallback.data.cache.cacheTag,
            singletonFallback.data.cache.browserTTL,
            singletonFallback.data.cache.cdnTTL,
            singletonFallback.data.cache.debugHeaders
          )
          return singletonFallback.data.payload
        }
      }

      if (!result.success) {
        set.status = result.error.status
        setPublicMissCache(set.headers)
        return { error: result.error.message }
      }

      setPublicCacheHeaders(
        set.headers,
        result.data.cache.cacheTag,
        result.data.cache.browserTTL,
        result.data.cache.cdnTTL,
        result.data.cache.debugHeaders
      )

      return result.data.payload
    },
    {
      query: t.Object({
        locale: t.Optional(t.String()),
        page: t.Optional(t.String()),
        perPage: t.Optional(t.String()),
        sort: t.Optional(t.String()),
      }),
    }
  )
  .get(
    '/:collectionSlug/:entryIdOrSlug',
    async (ctx) => {
      const { params, query, set } = ctx
      const depthParam = Number.parseInt((query.depth as string) || '1', 10)
      const depth = Math.min(Math.max(depthParam, 1), 3)

      const workerEnv = env as unknown as Env
      const tenantCtx = hasTenantContext(ctx) ? ctx.tenant : undefined
      const { db, kv } = resolveTenantBindings(tenantCtx, workerEnv)

      const result = await publicService.getCollectionEntry({
        db,
        kv,
        collectionSlug: params.collectionSlug,
        idOrSlug: params.entryIdOrSlug,
        locale: (query.locale as string) || 'en',
        populateParam: (query.populate as string) || '',
        depth,
        tenantId: tenantCtx?.tenant.id,
      })

      if (!result.success) {
        set.status = result.error.status
        setPublicMissCache(set.headers)
        return { error: result.error.message }
      }

      setPublicCacheHeaders(
        set.headers,
        result.data.cache.cacheTag,
        result.data.cache.browserTTL,
        result.data.cache.cdnTTL,
        result.data.cache.debugHeaders
      )

      return result.data.payload
    },
    {
      query: t.Object({
        locale: t.Optional(t.String()),
        populate: t.Optional(t.String()),
        depth: t.Optional(t.String()),
      }),
    }
  )
  .get(
    '/singleton/:collectionSlug',
    async (ctx) => {
      const { params, query, set } = ctx

      const workerEnv = env as unknown as Env
      const tenantCtx = hasTenantContext(ctx) ? ctx.tenant : undefined
      const { db, kv } = resolveTenantBindings(tenantCtx, workerEnv)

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

      setPublicCacheHeaders(
        set.headers,
        result.data.cache.cacheTag,
        result.data.cache.browserTTL,
        result.data.cache.cdnTTL,
        result.data.cache.debugHeaders
      )

      return result.data.payload
    },
    {
      query: t.Object({
        locale: t.Optional(t.String()),
      }),
    }
  )
