import { Elysia, t } from 'elysia'
import { assetsService } from '@/assets/assets.service'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import { hasSuperAdminRole, isSuperAdminEmail, parseSuperAdminEmails } from '@/auth/super-admin'
import { parsePublicFilters } from '@/public/query-filter'
import { withTenantBindings } from '@/tenants/with-tenant-bindings'
import { getRequestUrl } from '@/shared/utils/request-url'
import { publicService, type ImageTransformOptions } from './public.service'
import { generatePreviewToken, verifyPreviewToken } from './preview-token'
import { handleX402Gate } from './x402.middleware'

type CacheHeaders = Record<string, string | number | string[] | undefined>
const PUBLIC_STALE_WHILE_REVALIDATE_SECONDS = 300
const PUBLIC_CDN_STALE_WHILE_REVALIDATE_SECONDS = 3600
const PUBLIC_STALE_IF_ERROR_SECONDS = 86400

function parseImageTransformQuery(query: Record<string, string | undefined>): ImageTransformOptions {
  const w = query.w || query.width
  const h = query.h || query.height
  const fit = query.fit as ImageTransformOptions['fit']
  const format = (query.format || query.f) as ImageTransformOptions['format']

  const width = w ? Number.parseInt(w, 10) : undefined
  const height = h ? Number.parseInt(h, 10) : undefined

  return {
    width: width && !Number.isNaN(width) && width > 0 && width <= 4096 ? width : undefined,
    height: height && !Number.isNaN(height) && height > 0 && height <= 4096 ? height : undefined,
    fit: fit && ['scale-down', 'contain', 'cover', 'crop', 'pad'].includes(fit) ? fit : undefined,
    format:
      format && ['auto', 'webp', 'avif', 'jpeg', 'png', 'json'].includes(format) ? format : undefined,
  }
}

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
  .use(withTenantBindings)
  .use(betterAuthPlugin)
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
        tenantId: tenantCtx?.tenant.id ?? 'global',
        transform,
        requestUrl: request.url,
        rangeHeader: request.headers.get('range'),
      })
      if (!fallback.success) {
        set.status = fallback.error.status
        setPublicMissCache(set.headers)
        return { error: fallback.error.message }
      }

      return fallback.data
    }

    return new Response(result.object.body, {
      headers: {
        'Content-Type':
          result.object.httpMetadata?.contentType ?? `image/${params.format}`,
        'Cache-Control': 'public, max-age=31536000, immutable',
        'CDN-Cache-Control': 'public, max-age=31536000',
        Vary: 'Accept, x-edgecms-raw-image',
        'x-edgecms-cache': 'hit',
      },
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
      tenantId: tenantCtx?.tenant.id ?? 'global',
      transform,
      requestUrl: request.url,
      isRaw: request.headers.get('x-edgecms-raw-image') === '1',
      rangeHeader: request.headers.get('range'),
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
      tenantId: tenantCtx?.tenant.id ?? 'global',
      transform,
      requestUrl: request.url,
      isRaw: request.headers.get('x-edgecms-raw-image') === '1',
      rangeHeader: request.headers.get('range'),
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
    const perPage = Math.min(100, parsePositiveInt(query.perPage as string | undefined, 20))
    // Upper bound mirrors the entries listing cap: page * perPage <= 10000,
    // so deep-offset scans cannot be weaponized against D1.
    const maxPage = Math.max(1, Math.floor(10000 / perPage))
    const page = Math.min(parsePositiveInt(query.page as string | undefined, 1), maxPage)

    const x402Res = await handleX402Gate(ctx, {
      secret: workerEnv?.BETTER_AUTH_SECRET || workerEnv?.EDGECMS_API_KEY || '',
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

    // Collection resolution happens inside the service on the MISS path only:
    // L1/KV hits must not pay a D1 collection read. On a 404 the singleton
    // fallback re-resolves (rare path, correctness over one extra lookup).
    const result = await publicService.getCollectionList({
      db,
      kv,
      collectionSlug: params.collectionSlug,
      locale: (query.locale as string) || 'en',
      page,
      perPage,
      tenantId: tenantCtx?.tenant.id ?? 'global',
      filters,
      sort,
    })

    if (!result.success && result.error.status === 404) {
      const singletonFallback = await publicService.getSingletonEntry({
        db,
        kv,
        collectionSlug: params.collectionSlug,
        locale: (query.locale as string) || 'en',
        tenantId: tenantCtx?.tenant.id ?? 'global',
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
    const { params, query, set, db, kv, tenantCtx, workerEnv } = ctx
    const depthParam = Number.parseInt((query.depth as string) || '1', 10)
    const depth = Math.min(Math.max(depthParam, 1), 3)

    const x402Res = await handleX402Gate(ctx, {
      secret: workerEnv?.BETTER_AUTH_SECRET || workerEnv?.EDGECMS_API_KEY || '',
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
      tenantId: tenantCtx?.tenant.id ?? 'global',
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
  })
  .get('/singleton/:collectionSlug', {
    params: t.Object({
      collectionSlug: t.String({ minLength: 1 }),
    }),
    query: t.Object({
      locale: t.Optional(t.String()),
    }),
  }, async (ctx) => {
    const { params, query, set, db, kv, tenantCtx, workerEnv } = ctx

    const x402Res = await handleX402Gate(ctx, {
      secret: workerEnv?.BETTER_AUTH_SECRET || workerEnv?.EDGECMS_API_KEY || '',
      collectionSlug: params.collectionSlug,
      kv,
    })
    if (x402Res) return x402Res

    const result = await publicService.getSingletonEntry({
      db,
      kv,
      collectionSlug: params.collectionSlug,
      locale: (query.locale as string) || 'en',
      tenantId: tenantCtx?.tenant.id ?? 'global',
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
  })
  .post('/preview-token', {
    auth: true,
    body: t.Object({
      tenantSlug: t.Optional(t.String()),
      entrySlug: t.Optional(t.String()),
      entryId: t.Optional(t.String()),
      collectionSlug: t.Optional(t.String()),
      previewUrl: t.Optional(t.String()),
      ttlSeconds: t.Optional(t.Number()),
    }),
  }, async (ctx) => {
    const { body, params, set, tenantCtx, workerEnv, user, session } = ctx

    const userRole = (user as { role?: unknown } | undefined)?.role
    const sessionRole = (session as { role?: unknown } | undefined)?.role
    const userEmail = (user as { email?: unknown } | undefined)?.email
    const isSuperAdmin =
      hasSuperAdminRole(userRole) ||
      hasSuperAdminRole(sessionRole) ||
      isSuperAdminEmail(
        typeof userEmail === 'string' ? userEmail : undefined,
        parseSuperAdminEmails(workerEnv?.SUPER_ADMIN_EMAILS)
      )
    const isEditorOrAdmin =
      isSuperAdmin ||
      ['editor', 'admin', 'owner'].includes(typeof userRole === 'string' ? userRole : '') ||
      ['editor', 'admin', 'owner'].includes(typeof sessionRole === 'string' ? sessionRole : '')

    if (!isEditorOrAdmin) {
      set.status = 403
      return { error: 'Editor or admin role required to mint preview tokens' }
    }

    // Tenant comes from the authenticated context. A body tenantSlug is only
    // honored as an explicit cross-tenant super-admin override.
    const contextTenantSlug =
      tenantCtx?.tenant.slug ||
      (params as Record<string, string | undefined> | undefined)?.tenantSlug
    const requestedTenantSlug = body.tenantSlug?.trim() || undefined
    if (requestedTenantSlug && requestedTenantSlug !== contextTenantSlug && !isSuperAdmin) {
      set.status = 403
      return { error: 'Cross-tenant preview tokens require super admin' }
    }
    const tenantSlug =
      requestedTenantSlug && isSuperAdmin ? requestedTenantSlug : contextTenantSlug

    if (!tenantSlug) {
      set.status = 400
      return { error: 'Tenant context or tenantSlug is required' }
    }

    const secret =
      workerEnv?.PREVIEW_SECRET ||
      workerEnv?.BETTER_AUTH_SECRET ||
      workerEnv?.EDGECMS_API_KEY
    if (!secret) {
      set.status = 500
      return {
        error: 'Preview token secret is not configured. Set PREVIEW_SECRET or BETTER_AUTH_SECRET.',
      }
    }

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

    const secret =
      workerEnv?.PREVIEW_SECRET ||
      workerEnv?.BETTER_AUTH_SECRET ||
      workerEnv?.EDGECMS_API_KEY
    if (!secret) {
      set.status = 500
      return {
        valid: false,
        error: 'Preview token secret is not configured. Set PREVIEW_SECRET or BETTER_AUTH_SECRET.',
      }
    }

    const result = await verifyPreviewToken(body.token, secret, {
      expectedTenantSlug: expectedTenantSlug || undefined,
    })

    if (!result.valid) {
      set.status = 401
      return { valid: false, error: result.error }
    }

    return { valid: true, payload: result.payload }
  })
