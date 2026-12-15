import { Elysia, t } from 'elysia'
import { assetsService } from '@/assets/assets.service'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import {
  hasSuperAdminRole,
  isSuperAdminEmail,
  parseSuperAdminEmails,
  superAdminEmailSubject,
} from '@/auth/super-admin'
import { isLocaleCode } from '@/shared/schemas/locale'
import { parsePublicFilters } from '@/public/query-filter'
import { withTenantBindings } from '@/tenants/with-tenant-bindings'
import { resolveRequestMembershipRole } from '@/tenants/tenant-context'
import { getRequestUrl } from '@/shared/utils/request-url'
import { clampPage, clampPerPage, parsePositiveInt } from '@/shared/utils/pagination'
import {
  publicService,
  type ImageTransformOptions,
  type PublicCacheMeta,
  type PublicContentPayload,
} from './public.service'
import { buildAssetCacheTags } from './asset-cache-tags'
import { generatePreviewToken, toPreviewTokenClaims, verifyPreviewToken } from './preview-token'
import { handleX402Gate } from './x402.middleware'

type CacheHeaders = Record<string, string | number | string[] | undefined>
const PUBLIC_STALE_WHILE_REVALIDATE_SECONDS = 300
const PUBLIC_CDN_STALE_WHILE_REVALIDATE_SECONDS = 3600
const PUBLIC_STALE_IF_ERROR_SECONDS = 86400
const DEFAULT_PUBLIC_LOCALE = 'en'

/**
 * Length caps for attacker-controlled identifiers on the unauthenticated surface.
 * These values reach KV snapshot keys, `cache_tags` rows, D1 `WHERE` clauses and R2
 * object keys, so an unbounded one mints an unbounded key space per request.
 *
 * Each number is the ceiling of an existing writer-side constraint, not a new policy:
 * - ids: every primary key in this repo is `crypto.randomUUID()` (`entries.service.ts:859`,
 *   `collections.service.ts:338`, `assets.service.ts:400`) — 36 chars; 64 leaves room for
 *   the prefixed ids Better Auth mints.
 * - slugs: grammar is `shared/schemas/common.ts:34` (enforced at `tenants.service.ts:72-74`
 *   and `tenant-path.ts:17`), which is unbounded on length, so 255 is this repo's existing
 *   short-text cap (`auth/rbac.controller.ts:103`).
 * - variants: `assets/r2-keys.ts:8` allows `/^[a-z0-9][a-z0-9-]{0,63}$/` — 64 chars — for the
 *   same path segment.
 * - formats: longest member of `assets/r2-keys.ts:15` `ALLOWED_VARIANT_FORMATS` is 8.
 * - tokens/urls: `public/preview-token.ts` is base64url(JSON payload) + 43-char HMAC-SHA256,
 *   and `rag.service.ts:98` uses 2048 as this repo's untrusted-string ceiling.
 */
export const PUBLIC_ID_MAX_LENGTH = 64
export const PUBLIC_SLUG_MAX_LENGTH = 255
export const PUBLIC_VARIANT_MAX_LENGTH = 64
export const PUBLIC_FORMAT_MAX_LENGTH = 32
export const PUBLIC_TOKEN_MAX_LENGTH = 2048
export const PUBLIC_URL_MAX_LENGTH = 2048
/**
 * `sort` and `populate` are comma lists, not identifiers. Their semantic bounds
 * already live elsewhere — MAX_SORT_FIELDS / MAX_VALUE_LEN in `query-filter.ts`,
 * POPULATE_NAME_REGEX plus the collection's declared relations in
 * `public.service.ts` — and those are what actually cap the ORDER BY term count and
 * the snapshot-key cardinality. These two ceilings exist only to stop a caller
 * buying unbounded per-request work: both strings are split and tested term by term
 * before any cap downstream can see them.
 */
export const PUBLIC_SORT_MAX_LENGTH = 512
export const PUBLIC_POPULATE_MAX_LENGTH = 512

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

/** Canonical transform sizes. Snapping bounds unique CF edge transforms billed per asset. */
const CANONICAL_IMAGE_SIZES = [150, 320, 480, 768, 1024, 1536, 2048] as const

function snapDimension(value: number | undefined): number | undefined {
  if (!value || Number.isNaN(value) || value <= 0) return undefined
  return CANONICAL_IMAGE_SIZES.find((size) => size >= value) ?? CANONICAL_IMAGE_SIZES[CANONICAL_IMAGE_SIZES.length - 1]
}

function parseImageTransformQuery(query: Record<string, string | undefined>): ImageTransformOptions {
  const w = query.w || query.width
  const h = query.h || query.height
  const fit = query.fit as ImageTransformOptions['fit']
  const format = (query.format || query.f) as ImageTransformOptions['format']

  const width = w ? Number.parseInt(w, 10) : undefined
  const height = h ? Number.parseInt(h, 10) : undefined

  return {
    width: snapDimension(width),
    height: snapDimension(height),
    fit: fit && ['scale-down', 'contain', 'cover', 'crop', 'pad'].includes(fit) ? fit : undefined,
    // 'json' bills an edge transform for metadata already in the asset row.
    format: format && ['auto', 'webp', 'avif', 'jpeg', 'png'].includes(format) ? format : undefined,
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
  { cacheTag, browserTTL, cdnTTL, debugHeaders, noStore, populateTruncated }: PublicCacheMeta
) {
  // R6-U: the populate statement budget stopped a relation descent short on this
  // generation. Surface it (before any early return) so a client can tell a
  // truncated payload from a complete one; never derived from request input.
  // R7-A: the header is NOT the whole signal — a typed client reads the body. See
  // `withPopulateTruncation`.
  if (populateTruncated) {
    headers['X-EdgeCMS-Populate-Truncated'] = 'depth'
  }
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
  // Origin must stay in Vary: the global CORS hook already emitted it, and
  // overwriting it would let an edge cache serve one origin's ACAO response
  // to every other origin. X-402-Require likewise gates the 402 challenge.
  headers.Vary = 'Origin, Accept-Encoding, X-402-Require'
  headers['Cache-Tag'] = cacheTag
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

/** Cache breakdown for the Server-Timing header; the observability plugin appends `total;dur=`. */
function toServerTiming(debugHeaders: Record<string, string>): string | undefined {
  const source = debugHeaders['X-Cache-Source']
  const duration = Number.parseFloat(debugHeaders['X-Response-Time'] ?? '')
  if (!source || !Number.isFinite(duration)) return undefined
  return `cache;desc="${source.replace(/[^a-z]/gi, '')}";dur=${duration}`
}

/**
 * Compose the public content response body.
 *
 * The truncation flag MUST live in the body: an Eden `treaty<App>` consumer destructures
 * `{ data, error }` and never inspects a custom header on a 200, so a header-only signal
 * leaves a degraded payload indistinguishable from a complete one — which is precisely
 * what the populate budget exists to prevent. `PublicContentPayload` declares the key, so
 * it lands in the inferred response type for every public content GET.
 *
 * Composed here rather than in the service so the flag is never part of the bytes written
 * to KV (a cache hit cannot re-derive truncation), and added ONLY when true, so a complete
 * payload keeps its existing shape.
 */
function withPopulateTruncation(
  payload: PublicContentPayload,
  { populateTruncated }: PublicCacheMeta
): PublicContentPayload {
  return populateTruncated ? { ...payload, populateTruncated: true } : payload
}

export const publicController = new Elysia({ prefix: '/api/public', normalize: 'typebox' })
  .use(withTenantBindings)
  .use(betterAuthPlugin)
  .get('/assets/:assetId/:variant/:format', {
    params: t.Object({
      assetId: t.String({ minLength: 1, maxLength: PUBLIC_ID_MAX_LENGTH }),
      variant: t.String({ minLength: 1, maxLength: PUBLIC_VARIANT_MAX_LENGTH }),
      format: t.String({ minLength: 1, maxLength: PUBLIC_FORMAT_MAX_LENGTH }),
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
      assetId: t.String({ minLength: 1, maxLength: PUBLIC_ID_MAX_LENGTH }),
      variant: t.String({ minLength: 1, maxLength: PUBLIC_VARIANT_MAX_LENGTH }),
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
      assetId: t.String({ minLength: 1, maxLength: PUBLIC_ID_MAX_LENGTH }),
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
      collectionSlug: t.String({ minLength: 1, maxLength: PUBLIC_SLUG_MAX_LENGTH }),
    }),
    query: t.Object({
      locale: t.Optional(t.String()),
      page: t.Optional(t.String()),
      perPage: t.Optional(t.String()),
      sort: t.Optional(t.String({ maxLength: PUBLIC_SORT_MAX_LENGTH })),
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
        return withPopulateTruncation(singletonFallback.data.payload, singletonFallback.data.cache)
      }
    }

    if (!result.success) {
      set.status = result.error.status
      setPublicMissCache(set.headers)
      return { error: result.error.message }
    }

    setPublicCacheHeaders(set.headers, result.data.cache)

    return withPopulateTruncation(result.data.payload, result.data.cache)
  })
  .get('/:collectionSlug/:entryIdOrSlug', {
    params: t.Object({
      collectionSlug: t.String({ minLength: 1, maxLength: PUBLIC_SLUG_MAX_LENGTH }),
      entryIdOrSlug: t.String({ minLength: 1, maxLength: PUBLIC_SLUG_MAX_LENGTH }),
    }),
    query: t.Object({
      locale: t.Optional(t.String()),
      populate: t.Optional(t.String({ maxLength: PUBLIC_POPULATE_MAX_LENGTH })),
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

    return withPopulateTruncation(result.data.payload, result.data.cache)
  })
  .get('/singleton/:collectionSlug', {
    params: t.Object({
      collectionSlug: t.String({ minLength: 1, maxLength: PUBLIC_SLUG_MAX_LENGTH }),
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

    return withPopulateTruncation(result.data.payload, result.data.cache)
  })
  .post('/preview-token', {
    auth: true,
    body: t.Object({
      tenantSlug: t.Optional(t.String({ minLength: 1, maxLength: PUBLIC_SLUG_MAX_LENGTH })),
      entrySlug: t.Optional(t.String({ minLength: 1, maxLength: PUBLIC_SLUG_MAX_LENGTH })),
      entryId: t.Optional(t.String({ minLength: 1, maxLength: PUBLIC_ID_MAX_LENGTH })),
      collectionSlug: t.Optional(t.String({ minLength: 1, maxLength: PUBLIC_SLUG_MAX_LENGTH })),
      previewUrl: t.Optional(t.String({ minLength: 1, maxLength: PUBLIC_URL_MAX_LENGTH })),
      ttlSeconds: t.Optional(t.Number()),
    }, { additionalProperties: false } ),
  }, async (ctx) => {
    const { body, params, set, tenantCtx, workerEnv, user, session, db, request } = ctx

    const userRole = (user as { role?: unknown } | undefined)?.role
    const sessionRole = (session as { role?: unknown } | undefined)?.role
    const isSuperAdmin =
      hasSuperAdminRole(userRole) ||
      hasSuperAdminRole(sessionRole) ||
      isSuperAdminEmail(
        superAdminEmailSubject(user),
        parseSuperAdminEmails(workerEnv?.SUPER_ADMIN_EMAILS)
      )
    // Tenant-bound minting: on a tenant mount the caller's MEMBERSHIP role
    // in that tenant must be editor/admin/owner. The global role alone
    // minted draft previews for tenants where the caller is only a
    // viewer. On the global mount (no tenantCtx) the global role decides.
    const tenantRole = tenantCtx
      ? await resolveRequestMembershipRole(
          db,
          request,
          (user as { id?: string } | undefined)?.id,
          tenantCtx
        )
      : undefined
    const hasTenantEditorRole = ['editor', 'admin', 'owner'].includes(tenantRole ?? '')
    const hasGlobalEditorRole =
      ['editor', 'admin', 'owner'].includes(typeof userRole === 'string' ? userRole : '') ||
      ['editor', 'admin', 'owner'].includes(typeof sessionRole === 'string' ? sessionRole : '')
    const isEditorOrAdmin =
      isSuperAdmin || hasTenantEditorRole || (!tenantCtx && hasGlobalEditorRole)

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
      token: t.String({ minLength: 1, maxLength: PUBLIC_TOKEN_MAX_LENGTH }),
    }, { additionalProperties: false } ),
  }, async (ctx) => {
    const { body, params, set, tenantCtx, workerEnv } = ctx
    // Hardening, not a vulnerability fix: anonymous verification here is
    // deliberate (pinned by public.controller.security.test.ts and
    // public.controller.test.ts) and no production consumer reads the removed
    // fields. Two things change, both on the response/assertion side only:
    //  1. the tenant expectation comes ONLY from the server-side tenant mount
    //     (`tenantCtx` from the path, or the path `params.tenantSlug`). A
    //     caller-supplied `body.tenantSlug` used to be the fallback, which is
    //     self-fulfilling: whoever is trying to pass a tenant-binding check is
    //     the one supplying the expected tenant, and Elysia strips the unknown
    //     key from the body anyway.
    //  2. the echoed payload is projected to `PreviewTokenClaims`, so an
    //     anonymous verifier no longer sees `previewUrl` / `iat`.
    const expectedTenantSlug =
      tenantCtx?.tenant.slug || (params as Record<string, string | undefined> | undefined)?.tenantSlug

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

    return { valid: true, payload: toPreviewTokenClaims(result.payload) }
  })
