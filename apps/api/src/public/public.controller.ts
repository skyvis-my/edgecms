import { Elysia, t } from 'elysia'
import { assetsService } from '@/assets/assets.service'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import { hasSuperAdminRole, isSuperAdminEmail, parseSuperAdminEmails } from '@/auth/super-admin'
import { isLocaleCode } from '@/shared/schemas/locale'
import { parsePublicFilters } from '@/public/query-filter'
import { withTenantBindings } from '@/tenants/with-tenant-bindings'
import { getRequestUrl } from '@/shared/utils/request-url'
import { clampPage, clampPerPage, parsePositiveInt } from '@/shared/utils/pagination'
import { publicService, type ImageTransformOptions, type PublicCacheMeta } from './public.service'
import { buildAssetCacheTags } from './asset-cache-tags'
import { generatePreviewToken, verifyPreviewToken } from './preview-token'
import { handleX402Gate } from './x402.middleware'

type CacheHeaders = Record<string, string | number | string[] | undefined>
const PUBLIC_STALE_WHILE_REVALIDATE_SECONDS = 300
const PUBLIC_CDN_STALE_WHILE_REVALIDATE_SECONDS = 3600
const PUBLIC_STALE_IF_ERROR_SECONDS = 86400
const DEFAULT_PUBLIC_LOCALE = 'en'

/**
 * `locale` is interpolated into KV snapshot keys, version counters and the
 * `cache_tags` index, so an unvalidated query-parameter value lets any visitor
 * mint unbounded cache keys and tag rows (each of which a later publish has to
 * fan out KV writes for). Deny instead of coercing, so a bad value cannot
 * silently borrow another locale's cache entry. The shared predicate is also
 * what `tenants.service.ts` validates a `localeCatalog` against, so a tag that
 * reaches a collection is by construction readable here.
 */
function resolvePublicLocale(raw: unknown): { ok: true; locale: string } | { ok: false } {
  const value = typeof raw === 'string' ? raw.trim() : ''
  const candidate = value || DEFAULT_PUBLIC_LOCALE
  return isLocaleCode(candidate) ? { ok: true, locale: candidate } : { ok: false }
}

/** Only formats whose bytes this system actually stores may be declared. */
const KNOWN_FORMAT_CONTENT_TYPES: Record<string, string> = {
  avif: 'image/avif',
  webp: 'image/webp',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
}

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

function setPublicMissCache(headers: CacheHeaders) {
  headers['Cache-Control'] = 'no-store'
  headers['CDN-Cache-Control'] = 'no-store'
  headers['x-edgecms-cache'] = 'miss'
}

function rejectInvalidLocale(set: { status?: number | string; headers: CacheHeaders }) {
  set.status = 400
  setPublicMissCache(set.headers)
  return { error: 'Invalid locale parameter' }
}

function setPublicCacheHeaders(
  headers: CacheHeaders,
  { cacheTag, browserTTL, cdnTTL, debugHeaders, noStore }: PublicCacheMeta
) {
  if (noStore || headers['X-402-Settled'] === 'true') {
    setPublicMissCache(headers)
    return
  }

  headers['Cache-Control'] =
    `public, max-age=${browserTTL}, ` +
    `stale-while-revalidate=${PUBLIC_STALE_WHILE_REVALIDATE_SECONDS}, ` +
    `stale-if-error=${PUBLIC_STALE_IF_ERROR_SECONDS}`
  headers['CDN-Cache-Control'] =
    `public, max-age=${cdnTTL}, ` +
    `stale-while-revalidate=${PUBLIC_CDN_STALE_WHILE_REVALIDATE_SECONDS}, ` +
    `stale-if-error=${PUBLIC_STALE_IF_ERROR_SECONDS}`
  headers.Vary = 'Accept-Encoding, X-402-Require'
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

    const assetHeaders: Record<string, string> = {
      'Content-Type':
        result.object.httpMetadata?.contentType ??
        KNOWN_FORMAT_CONTENT_TYPES[params.format.toLowerCase()] ??
        'application/octet-stream',
      'Cache-Control': 'public, max-age=31536000, immutable',
      'CDN-Cache-Control': 'public, max-age=31536000',
      Vary: 'Accept, x-edgecms-raw-image',
      'x-edgecms-cache': 'hit',
    }
    const assetCacheTag = buildAssetCacheTags(params.assetId, params.variant)
    if (assetCacheTag) assetHeaders['Cache-Tag'] = assetCacheTag

    return new Response(result.object.body, { headers: assetHeaders })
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
    const localeResult = resolvePublicLocale(query.locale)
    if (!localeResult.ok) return rejectInvalidLocale(set)
    const perPage = clampPerPage(parsePositiveInt(query.perPage as string | undefined, 20))
    // Mirrors the entries listing cap: page * perPage <= MAX_PAGE_WINDOW, so a
    // deep-offset scan cannot be weaponized against D1 from a cached public route.
    const page = clampPage(parsePositiveInt(query.page as string | undefined, 1), perPage)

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
      locale: localeResult.locale,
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
        locale: localeResult.locale,
        tenantId: tenantCtx?.tenant.id ?? 'global',
      })

      if (singletonFallback.success) {
        setPublicCacheHeaders(set.headers, singletonFallback.data.cache)
        return singletonFallback.data.payload
      }
    }

    if (!result.success) {
      set.status = result.error.status
      setPublicMissCache(set.headers)
      return { error: result.error.message }
    }

    setPublicCacheHeaders(set.headers, result.data.cache)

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
    const entryLocale = resolvePublicLocale(query.locale)
    if (!entryLocale.ok) return rejectInvalidLocale(set)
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
      locale: entryLocale.locale,
      populateParam: (query.populate as string) || '',
      depth,
      tenantId: tenantCtx?.tenant.id ?? 'global',
    })

    if (!result.success) {
      set.status = result.error.status
      setPublicMissCache(set.headers)
      return { error: result.error.message }
    }

    setPublicCacheHeaders(set.headers, result.data.cache)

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
    const singletonLocale = resolvePublicLocale(query.locale)
    if (!singletonLocale.ok) return rejectInvalidLocale(set)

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
      locale: singletonLocale.locale,
      tenantId: tenantCtx?.tenant.id ?? 'global',
    })

    if (!result.success) {
      set.status = result.error.status
      setPublicMissCache(set.headers)
      return { error: result.error.message }
    }

    setPublicCacheHeaders(set.headers, result.data.cache)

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
