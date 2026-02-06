import { env } from 'cloudflare:workers'
import { Elysia, t } from 'elysia'
import { kvService } from '@/cache/kv.service'
import { snapshotService } from '@/cache/snapshot.service'
import { collectionsRepository } from '@/collections/collections.repository'
import { createDb } from '@/database/db'
import { entriesRepository } from '@/entries/entries.repository'
import type { Env } from '@/main'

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
    async ({ params, query, set }) => {
      const { collection: collectionSlug } = params
      const locale = (query.locale as string) || 'en'
      const page = Number.parseInt((query.page as string) || '1', 10)
      const perPage = Number.parseInt((query.perPage as string) || '20', 10)

      const db = createDb((env as unknown as Env).DB)
      const kv = (env as unknown as Env).CACHE

      // Build snapshot key
      const baseKey = `snapshot:${collectionSlug}:${locale}:list:${page}:${perPage}`

      // Get current version for this collection + locale
      const version = await kvService.getCurrentVersion(kv, collectionSlug, locale)
      const versionedKey = kvService.getVersionedKey(baseKey, version)

      // Try KV cache first
      let snapshot = await kvService.getSnapshot(kv, versionedKey)

      if (!snapshot) {
        // KV miss — generate fresh snapshot
        const generatedSnapshot = await snapshotService.generateListSnapshot(
          db,
          collectionSlug,
          locale
        )

        if (!generatedSnapshot) {
          set.status = 404
          set.headers['Cache-Control'] = 'public, max-age=10'
          return { error: 'Collection not found' }
        }

        // Store in KV with 1 hour TTL
        await kvService.putSnapshot(kv, versionedKey, generatedSnapshot, 3600)

        // Store cache tags for invalidation
        const collection = await collectionsRepository.findBySlug(db, collectionSlug)
        if (collection) {
          const tags = snapshotService.generateCacheTags(collection.id, undefined, locale)
          await snapshotService.storeCacheTags(db, versionedKey, tags)
        }

        snapshot = generatedSnapshot
      }

      // Set CDN cache headers
      set.headers['Cache-Control'] = 'public, max-age=60, stale-while-revalidate=300'
      set.headers['CDN-Cache-Control'] = 'public, max-age=300'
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
    async ({ params, query, set }) => {
      const { collection: collectionSlug, idOrSlug } = params
      const locale = (query.locale as string) || 'en'
      const populateParam = (query.populate as string) || ''
      const depthParam = Number.parseInt((query.depth as string) || '1', 10)
      const depth = Math.min(Math.max(depthParam, 1), 3) // Clamp between 1-3

      const db = createDb((env as unknown as Env).DB)
      const kv = (env as unknown as Env).CACHE

      // Build snapshot key
      const baseKey = `snapshot:${collectionSlug}:${locale}:entry:${idOrSlug}:${populateParam}:${depth}`

      // Get current version for this collection + locale
      const version = await kvService.getCurrentVersion(kv, collectionSlug, locale)
      const versionedKey = kvService.getVersionedKey(baseKey, version)

      // Try KV cache first
      let snapshot = await kvService.getSnapshot(kv, versionedKey)

      if (!snapshot) {
        // KV miss — generate fresh snapshot
        const generatedSnapshot = await snapshotService.generateEntrySnapshot(
          db,
          collectionSlug,
          idOrSlug,
          locale
        )

        if (!generatedSnapshot) {
          set.status = 404
          set.headers['Cache-Control'] = 'public, max-age=10'
          return { error: 'Entry not found or not published' }
        }

        // Store in KV with 1 hour TTL
        await kvService.putSnapshot(kv, versionedKey, generatedSnapshot, 3600)

        // Store cache tags for invalidation
        const collection = await collectionsRepository.findBySlug(db, collectionSlug)
        if (collection) {
          const tags = snapshotService.generateCacheTags(
            collection.id,
            generatedSnapshot.entry.id,
            locale
          )
          await snapshotService.storeCacheTags(db, versionedKey, tags)
        }

        snapshot = generatedSnapshot
      }

      // Set CDN cache headers
      set.headers['Cache-Control'] = 'public, max-age=60, stale-while-revalidate=300'
      set.headers['CDN-Cache-Control'] = 'public, max-age=300'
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
    async ({ params, query, set }) => {
      const { collection: collectionSlug } = params
      const locale = (query.locale as string) || 'en'

      const db = createDb((env as unknown as Env).DB)
      const kv = (env as unknown as Env).CACHE

      // Build snapshot key
      const baseKey = `snapshot:${collectionSlug}:${locale}:singleton`

      // Get current version for this collection + locale
      const version = await kvService.getCurrentVersion(kv, collectionSlug, locale)
      const versionedKey = kvService.getVersionedKey(baseKey, version)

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

        // Fetch the first published entry for this collection
        const { rows: publishedEntries } = await entriesRepository.findAll(db, {
          collectionId: collection.id,
          status: 'published',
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
          locale
        )

        if (!generatedSnapshot) {
          set.status = 404
          set.headers['Cache-Control'] = 'public, max-age=10'
          return { error: 'Failed to generate snapshot' }
        }

        // Store in KV with 1 hour TTL
        await kvService.putSnapshot(kv, versionedKey, generatedSnapshot, 3600)

        // Store cache tags for invalidation
        const tags = snapshotService.generateCacheTags(collection.id, entry.id, locale)
        await snapshotService.storeCacheTags(db, versionedKey, tags)

        snapshot = generatedSnapshot
      }

      // Set CDN cache headers
      set.headers['Cache-Control'] = 'public, max-age=60, stale-while-revalidate=300'
      set.headers['CDN-Cache-Control'] = 'public, max-age=300'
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
