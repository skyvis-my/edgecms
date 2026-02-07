import { env } from 'cloudflare:workers'
import { Elysia, t } from 'elysia'
import type { Env } from '@/main'
import { hasTenantContext, resolveTenantBindings } from '@/tenants/tenant-context'
import { publicService } from './public.service'

type CacheHeaders = Record<string, string | number>

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback
  const parsed = Number.parseInt(value, 10)
  if (Number.isNaN(parsed) || parsed < 1) return fallback
  return parsed
}

function setPublicMissCache(headers: CacheHeaders) {
  headers['Cache-Control'] = 'public, max-age=10'
}

function setPublicCacheHeaders(
  headers: CacheHeaders,
  cacheTag: string,
  browserTTL: number,
  cdnTTL: number
) {
  headers['Cache-Control'] = `public, max-age=${browserTTL}, stale-while-revalidate=300`
  headers['CDN-Cache-Control'] = `public, max-age=${cdnTTL}`
  headers.Vary = 'Accept-Encoding'
  headers['Cache-Tag'] = cacheTag
}

export const publicController = new Elysia({ prefix: '/api/public' })
  .get('/assets/:id/:variant.:format', async (ctx) => {
    const workerEnv = env as unknown as Env
    const tenantCtx = hasTenantContext(ctx) ? ctx.tenant : undefined
    const { db, r2 } = resolveTenantBindings(tenantCtx, workerEnv)

    const result = await publicService.getAssetVariant({
      db,
      r2,
      assetId: ctx.params.id,
      variantParam: ctx.params['variant.:format'],
      accept: ctx.request.headers.get('accept'),
      tenantId: tenantCtx?.tenant.id,
    })

    if (!result.success) {
      ctx.set.status = result.error.status
      return { error: result.error.message }
    }

    return result.data
  })
  .get(
    '/:collection',
    async (ctx) => {
      const { params, query, set } = ctx
      const page = parsePositiveInt(query.page as string | undefined, 1)
      const perPage = Math.min(100, parsePositiveInt(query.perPage as string | undefined, 20))

      const workerEnv = env as unknown as Env
      const tenantCtx = hasTenantContext(ctx) ? ctx.tenant : undefined
      const { db, kv } = resolveTenantBindings(tenantCtx, workerEnv)

      const result = await publicService.getCollectionList({
        db,
        kv,
        collectionSlug: params.collection,
        locale: (query.locale as string) || 'en',
        page,
        perPage,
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
        result.data.cache.cdnTTL
      )

      return result.data.payload
    },
    {
      query: t.Object({
        locale: t.Optional(t.String()),
        page: t.Optional(t.String()),
        perPage: t.Optional(t.String()),
      }),
    }
  )
  .get(
    '/:collection/:idOrSlug',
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
        collectionSlug: params.collection,
        idOrSlug: params.idOrSlug,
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
        result.data.cache.cdnTTL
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
    '/singleton/:collection',
    async (ctx) => {
      const { params, query, set } = ctx

      const workerEnv = env as unknown as Env
      const tenantCtx = hasTenantContext(ctx) ? ctx.tenant : undefined
      const { db, kv } = resolveTenantBindings(tenantCtx, workerEnv)

      const result = await publicService.getSingletonEntry({
        db,
        kv,
        collectionSlug: params.collection,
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
        result.data.cache.cdnTTL
      )

      return result.data.payload
    },
    {
      query: t.Object({
        locale: t.Optional(t.String()),
      }),
    }
  )
