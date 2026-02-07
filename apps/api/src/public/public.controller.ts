import { env } from 'cloudflare:workers'
import { Elysia, t } from 'elysia'
import { assetsService } from '@/assets/assets.service'
import { kvService } from '@/cache/kv.service'
import { snapshotService } from '@/cache/snapshot.service'
import { collectionsRepository } from '@/collections/collections.repository'
import { entriesRepository } from '@/entries/entries.repository'
import type { Env } from '@/main'
import { computeDynamicTTL } from '@/scheduling/ttl.service'
import { hasTenantContext, resolveTenantBindings } from '@/tenants/tenant-context'

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback
  const parsed = Number.parseInt(value, 10)
  if (Number.isNaN(parsed) || parsed < 1) return fallback
  return parsed
}

/**
 * Public read-only API controller serving cached snapshots with CDN cache headers.
 *
 * This controller provides a public-facing API for accessing published content,
 * with multi-tier caching (KV + CDN) and no authentication required.
 *
 * Routes:
 * - GET /api/public/:collection — List published entries for a collection
 * - GET /api/public/:collection/:idOrSlug — Get a single published entry
 * - GET /api/public/singleton/:collection — Get singleton entry for a collection
 *
 * All routes are registered under `/api/public` prefix.
 */
export const publicController = new Elysia({ prefix: '/api/public' })
  .get('/assets/:id/:variant.:format', async (ctx) => {
    const workerEnv = env as unknown as Env
    const tenantCtx = hasTenantContext(ctx) ? ctx.tenant : undefined
    const { db, r2 } = resolveTenantBindings(tenantCtx, workerEnv)
    const accept = ctx.request.headers.get('accept')
    const tenantSlug = tenantCtx?.tenant.slug

    const variantParam = ctx.params['variant.:format']
    const variant = variantParam.includes('.')
      ? (variantParam.split('.')[0] ?? variantParam)
      : variantParam

    const resolved = await assetsService.resolvePublicVariant(
      db,
      ctx.params.id,
      variant,
      accept,
      tenantSlug
    )

    if (!resolved.success) {
      ctx.set.status = 404
      return { error: resolved.error.message }
    }

    const object = await r2.get(resolved.data.key)
    if (!object) {
      ctx.set.status = 404
      return { error: 'Asset variant not found' }
    }

    ctx.set.headers['Cache-Control'] = 'public, max-age=31536000, immutable'
    ctx.set.headers['Content-Type'] = resolved.data.contentType
    return new Response(object.body, { headers: ctx.set.headers as HeadersInit })
  })

  /**
   * GET /:collection — List published entries for a collection.
   *
   * Query params:
   * - locale (optional): Locale code for localized content
   * - page (optional, default 1): Page number for pagination
   * - perPage (optional, default 20): Items per page
   *
   * Caching strategy:
   * 1. Try KV cache first (versioned key)
   * 2. On miss: Generate snapshot, store in KV, return
   * 3. Set CDN cache headers for Cloudflare edge caching
   */
  .get(
    '/:collection',
    async (ctx) => {
      const { params, query, set } = ctx
      const { collection: collectionSlug } = params
      const locale = (query.locale as string) || 'en'
      const page = parsePositiveInt(query.page as string | undefined, 1)
      const perPage = Math.min(100, parsePositiveInt(query.perPage as string | undefined, 20))

      const workerEnv = env as unknown as Env
      const tenantCtx = hasTenantContext(ctx) ? ctx.tenant : undefined
      const { db, kv } = resolveTenantBindings(tenantCtx, workerEnv)
      const tenantSlug = tenantCtx?.tenant.slug

      // Build snapshot key
      const baseKey = `snapshot:${collectionSlug}:${locale}:list:${page}:${perPage}`

      // Get current version for this collection + locale
      const version = await kvService.getCurrentVersion(kv, collectionSlug, locale, tenantSlug)
      const versionedKey = kvService.getVersionedKey(baseKey, version, tenantSlug)

      // Try KV cache first
      let snapshot = await kvService.getSnapshot(kv, versionedKey)
      let collection = await collectionsRepository.findBySlug(db, collectionSlug)

      if (!snapshot) {
        // KV miss — generate fresh snapshot
        const generatedSnapshot = await snapshotService.generateListSnapshot(
          db,
          collectionSlug,
          locale,
          tenantSlug,
          { page, perPage }
        )

        if (!generatedSnapshot) {
          set.status = 404
          set.headers['Cache-Control'] = 'public, max-age=10'
          return { error: 'Collection not found' }
        }

        // Get collection to compute dynamic TTL
        if (!collection) {
          set.status = 404
          set.headers['Cache-Control'] = 'public, max-age=10'
          return { error: 'Collection not found' }
        }

        // Compute dynamic TTL based on pending transitions
        const dynamicTTL = await computeDynamicTTL(db, collection.id, 3600)

        // Store in KV with dynamic TTL
        await kvService.putSnapshot(kv, versionedKey, generatedSnapshot, dynamicTTL)

        // Store cache tags for invalidation
        const tags = snapshotService.generateCacheTags(collection.id, undefined, locale)
        await snapshotService.storeCacheTags(db, versionedKey, tags)

        snapshot = generatedSnapshot
      }

      // Compute dynamic cache header TTL
      if (!collection) {
        collection = await collectionsRepository.findBySlug(db, collectionSlug)
      }
      const [browserTTL, cdnTTL] = collection
        ? await Promise.all([
            computeDynamicTTL(db, collection.id, 60).then((ttl) => Math.min(ttl, 60)),
            computeDynamicTTL(db, collection.id, 300).then((ttl) => Math.min(ttl, 300)),
          ])
        : [60, 300]

      // Set CDN cache headers with dynamic TTL
      set.headers['Cache-Control'] = `public, max-age=${browserTTL}, stale-while-revalidate=300`
      set.headers['CDN-Cache-Control'] = `public, max-age=${cdnTTL}`
      set.headers.Vary = 'Accept-Encoding'
      set.headers['Cache-Tag'] = `collection:${collectionSlug},locale:${locale}`

      return snapshot
    },
    {
      query: t.Object({
        locale: t.Optional(t.String()),
        page: t.Optional(t.String()),
        perPage: t.Optional(t.String()),
      }),
    }
  )

  /**
   * GET /:collection/:idOrSlug — Get a single published entry.
   *
   * Query params:
   * - locale (optional): Locale code for localized content
   * - populate (optional): Comma-separated field names to populate
   * - depth (optional, default 1, max 3): Recursion depth for relation population
   *
   * Caching strategy:
   * 1. Try KV cache first (versioned key)
   * 2. On miss: Generate snapshot, store in KV, return
   * 3. Set CDN cache headers for Cloudflare edge caching
   */
  .get(
    '/:collection/:idOrSlug',
    async (ctx) => {
      const { params, query, set } = ctx
      const { collection: collectionSlug, idOrSlug } = params
      const locale = (query.locale as string) || 'en'
      const populateParam = (query.populate as string) || ''
      const depthParam = Number.parseInt((query.depth as string) || '1', 10)
      const depth = Math.min(Math.max(depthParam, 1), 3) // Clamp between 1-3

      const workerEnv = env as unknown as Env
      const tenantCtx = hasTenantContext(ctx) ? ctx.tenant : undefined
      const { db, kv } = resolveTenantBindings(tenantCtx, workerEnv)
      const tenantSlug = tenantCtx?.tenant.slug

      // Build snapshot key
      const baseKey = `snapshot:${collectionSlug}:${locale}:entry:${idOrSlug}:${populateParam}:${depth}`

      // Get current version for this collection + locale
      const version = await kvService.getCurrentVersion(kv, collectionSlug, locale, tenantSlug)
      const versionedKey = kvService.getVersionedKey(baseKey, version, tenantSlug)

      // Try KV cache first
      let snapshot = await kvService.getSnapshot(kv, versionedKey)

      if (!snapshot) {
        // KV miss — generate fresh snapshot
        const generatedSnapshot = await snapshotService.generateEntrySnapshot(
          db,
          collectionSlug,
          idOrSlug,
          locale,
          tenantSlug
        )

        if (!generatedSnapshot) {
          set.status = 404
          set.headers['Cache-Control'] = 'public, max-age=10'
          return { error: 'Entry not found or not published' }
        }

        // Get collection to compute dynamic TTL
        const collection = await collectionsRepository.findBySlug(db, collectionSlug)
        if (!collection) {
          set.status = 404
          set.headers['Cache-Control'] = 'public, max-age=10'
          return { error: 'Collection not found' }
        }

        // Compute dynamic TTL based on pending transitions
        const dynamicTTL = await computeDynamicTTL(db, collection.id, 3600)

        // Store in KV with dynamic TTL
        await kvService.putSnapshot(kv, versionedKey, generatedSnapshot, dynamicTTL)

        // Store cache tags for invalidation
        const tags = snapshotService.generateCacheTags(
          collection.id,
          generatedSnapshot.entry.id,
          locale
        )
        await snapshotService.storeCacheTags(db, versionedKey, tags)

        snapshot = generatedSnapshot
      }

      // Compute dynamic cache header TTL
      const collection = await collectionsRepository.findBySlug(db, collectionSlug)
      const browserTTL = collection
        ? Math.min(await computeDynamicTTL(db, collection.id, 60), 60)
        : 60
      const cdnTTL = collection
        ? Math.min(await computeDynamicTTL(db, collection.id, 300), 300)
        : 300

      // Set CDN cache headers with dynamic TTL
      set.headers['Cache-Control'] = `public, max-age=${browserTTL}, stale-while-revalidate=300`
      set.headers['CDN-Cache-Control'] = `public, max-age=${cdnTTL}`
      set.headers.Vary = 'Accept-Encoding'
      set.headers['Cache-Tag'] = `collection:${collectionSlug},locale:${locale},entry:${idOrSlug}`

      return snapshot
    },
    {
      query: t.Object({
        locale: t.Optional(t.String()),
        populate: t.Optional(t.String()),
        depth: t.Optional(t.String()),
      }),
    }
  )

  /**
   * GET /singleton/:collection — Get singleton entry for a collection.
   *
   * Query params:
   * - locale (optional): Locale code for localized content
   *
   * This endpoint fetches the first (and only) entry for a singleton collection.
   * If the collection is not marked as a singleton, returns a 400 error.
   *
   * Caching strategy:
   * 1. Try KV cache first (versioned key)
   * 2. On miss: Fetch collection, validate singleton, fetch entry, store in KV, return
   * 3. Set CDN cache headers for Cloudflare edge caching
   */
  .get(
    '/singleton/:collection',
    async (ctx) => {
      const { params, query, set } = ctx
      const { collection: collectionSlug } = params
      const locale = (query.locale as string) || 'en'

      const workerEnv = env as unknown as Env
      const tenantCtx = hasTenantContext(ctx) ? ctx.tenant : undefined
      const { db, kv } = resolveTenantBindings(tenantCtx, workerEnv)
      const tenantSlug = tenantCtx?.tenant.slug

      // Build snapshot key
      const baseKey = `snapshot:${collectionSlug}:${locale}:singleton`

      // Get current version for this collection + locale
      const version = await kvService.getCurrentVersion(kv, collectionSlug, locale, tenantSlug)
      const versionedKey = kvService.getVersionedKey(baseKey, version, tenantSlug)

      // Try KV cache first
      let snapshot = await kvService.getSnapshot(kv, versionedKey)

      if (!snapshot) {
        // KV miss — fetch collection and validate singleton
        const collection = await collectionsRepository.findBySlug(db, collectionSlug)

        if (!collection) {
          set.status = 404
          set.headers['Cache-Control'] = 'public, max-age=10'
          return { error: 'Collection not found' }
        }

        if (!collection.singleton) {
          set.status = 400
          set.headers['Cache-Control'] = 'public, max-age=10'
          return { error: 'Collection is not a singleton' }
        }

        // Fetch the first request-time visible entry for this singleton collection
        const { rows: publishedEntries } = await entriesRepository.findVisibleByCollection(db, {
          collectionId: collection.id,
          page: 1,
          perPage: 1,
        })

        const entry = publishedEntries[0]

        if (!entry) {
          set.status = 404
          set.headers['Cache-Control'] = 'public, max-age=10'
          return { error: 'No published entry found for singleton collection' }
        }

        // Generate snapshot using entry snapshot service
        const generatedSnapshot = await snapshotService.generateEntrySnapshot(
          db,
          collectionSlug,
          entry.id,
          locale,
          tenantSlug
        )

        if (!generatedSnapshot) {
          set.status = 404
          set.headers['Cache-Control'] = 'public, max-age=10'
          return { error: 'Failed to generate snapshot' }
        }

        // Compute dynamic TTL based on pending transitions
        const dynamicTTL = await computeDynamicTTL(db, collection.id, 3600)

        // Store in KV with dynamic TTL
        await kvService.putSnapshot(kv, versionedKey, generatedSnapshot, dynamicTTL)

        // Store cache tags for invalidation
        const tags = snapshotService.generateCacheTags(collection.id, entry.id, locale)
        await snapshotService.storeCacheTags(db, versionedKey, tags)

        snapshot = generatedSnapshot
      }

      // Compute dynamic cache header TTL
      const collection = await collectionsRepository.findBySlug(db, collectionSlug)
      const browserTTL = collection
        ? Math.min(await computeDynamicTTL(db, collection.id, 60), 60)
        : 60
      const cdnTTL = collection
        ? Math.min(await computeDynamicTTL(db, collection.id, 300), 300)
        : 300

      // Set CDN cache headers with dynamic TTL
      set.headers['Cache-Control'] = `public, max-age=${browserTTL}, stale-while-revalidate=300`
      set.headers['CDN-Cache-Control'] = `public, max-age=${cdnTTL}`
      set.headers.Vary = 'Accept-Encoding'
      set.headers['Cache-Tag'] = `collection:${collectionSlug},locale:${locale}`

      return snapshot
    },
    {
      query: t.Object({
        locale: t.Optional(t.String()),
      }),
    }
  )
