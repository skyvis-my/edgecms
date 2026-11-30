import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { like, sql } from 'drizzle-orm'
import { Elysia } from 'elysia'
import { createMockKV, createMockR2 } from '../../../test-utils/mock-env'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { createDb, type Database } from '@/database/db'
import { cacheTags, collections, entries, tenants } from '@/database/schema'
import type { Env } from '@/env'
import { collectionsService } from '@/collections/collections.service'
import { kvService } from '@/cache/kv.service'
import { getMetric } from '@/observability/metrics'

const now = '2026-07-01T00:00:00.000Z'
let harness: RealD1Harness
let db: Database
let kv: KVNamespace
const r2 = createMockR2()
const workerEnv: Partial<Env> = {
  ENVIRONMENT: 'development',
  BETTER_AUTH_SECRET: crypto.randomUUID(),
  MEDIA: r2,
}

vi.mock('cloudflare:workers', () => ({ env: workerEnv }))
vi.mock('@/auth/auth.middleware', () => ({ betterAuthPlugin: new Elysia() }))

const { publicController } = await import('@/public/public.controller')
const { tenantMiddleware } = await import('@/tenants/tenant.middleware')
const { applyTenantPathAliases } = await import('@/tenants/tenant-path-normalizer')
const app = applyTenantPathAliases(
  new Elysia()
    .use(publicController)
    .group('/api/tenants/:tenantSlug', (group) => group.use(tenantMiddleware).use(publicController))
)

function read(path: string, tenant = 'acme') {
  return app.handle(new Request(`http://localhost/api/tenants/${tenant}/public/${path}`))
}

async function seedCollection(id: string, slug: string, tenantId: string, locales: string[]) {
  await db.insert(collections).values({
    id,
    tenantId,
    name: slug,
    slug,
    singleton: false,
    fields: [{ name: 'title', type: 'text', required: true, localizable: true }],
    defaultLocale: locales[0] ?? 'en',
    supportedLocales: locales,
    createdAt: now,
    updatedAt: now,
  })
}

async function seedEntry(id: string, collectionId: string, title: string) {
  await db.insert(entries).values({
    id,
    collectionId,
    slug: id,
    status: 'published',
    data: { title: { en: title, fr: `${title} (fr)` } },
    createdAt: now,
    updatedAt: now,
  })
}

/** cache_tags mirror rows for one tenant/collection slug pair. */
async function tagRows(tenantScope: string, collectionSlug: string) {
  return db
    .select()
    .from(cacheTags)
    .where(like(cacheTags.snapshotKey, `${tenantScope}:snapshot:${collectionSlug}:%`))
    .all()
}

async function readUntilCached(path: string, tenant = 'acme') {
  await read(path, tenant)
  const response = await read(path, tenant)
  expect(response.headers.get('x-edgecms-cache')).toBe('hit')
  return response
}

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  kv = createMockKV()
  workerEnv.DB = harness.db
  workerEnv.CACHE = kv
  kvService.__resetInMemorySnapshotCacheForTests()
  await db.insert(tenants).values(['acme', 'beta'].map((slug) => ({
    id: slug,
    slug,
    name: slug,
    localeCatalog: ['en', 'fr'],
    mediaAllowedMimeTypes: ['image/png'],
    createdAt: now,
    updatedAt: now,
  })))
})

afterEach(() => harness?.close())

describe('collection delete tears down its public snapshot family', () => {
  it('invalidates snapshots, drops cache_tags rows and stops serving the deleted collection', async () => {
    await seedCollection('acme-posts', 'posts', 'acme', ['en', 'fr'])
    await seedCollection('beta-posts', 'posts', 'beta', ['en', 'fr'])
    await seedEntry('hello', 'acme-posts', 'Acme')
    await seedEntry('hello-beta', 'beta-posts', 'Beta')

    await readUntilCached('posts?locale=en')
    await readUntilCached('posts?locale=fr')
    await readUntilCached('posts/hello?locale=en')
    await readUntilCached('posts?locale=en', 'beta')

    expect((await tagRows('acme', 'posts')).length).toBeGreaterThan(0)
    const betaKeys = (await tagRows('beta', 'posts')).map((row) => row.snapshotKey)
    expect(betaKeys.length).toBeGreaterThan(0)

    const versionEnBefore = await kvService.getCurrentVersion(kv, 'posts', 'en', 'acme')
    const versionFrBefore = await kvService.getCurrentVersion(kv, 'posts', 'fr', 'acme')

    const result = await collectionsService.deleteById(db, 'acme-posts', 'acme', {
      kv,
      env: workerEnv,
    })

    expect(result.success).toBe(true)

    // (b) the purge index for the deleted collection is gone.
    expect(await tagRows('acme', 'posts')).toEqual([])

    // (a) every snapshot key of the family is now unaddressable: the version
    // counter the read path composes its key from moved past the written one.
    expect(await kvService.getCurrentVersion(kv, 'posts', 'en', 'acme')).toBe(versionEnBefore + 1)
    expect(await kvService.getCurrentVersion(kv, 'posts', 'fr', 'acme')).toBe(versionFrBefore + 1)

    // (c) a second public read no longer returns the cached payload.
    const afterDelete = await read('posts?locale=en')
    expect(afterDelete.status).toBe(404)
    expect(afterDelete.headers.get('x-edgecms-cache')).not.toBe('hit')
    const afterDeleteEntry = await read('posts/hello?locale=en')
    expect(afterDeleteEntry.status).toBe(404)

    // Sibling tenant untouched: teardown was collection-scoped, not locale-wide.
    expect((await tagRows('beta', 'posts')).map((row) => row.snapshotKey)).toEqual(betaKeys)
    const betaAfter = await read('posts?locale=en', 'beta')
    expect(betaAfter.headers.get('x-edgecms-cache')).toBe('hit')
    expect(await betaAfter.json()).toMatchObject({ entries: [{ data: { title: 'Beta' } }] })
  })

  it('completes the delete and reports loudly when no KV binding is available', async () => {
    await seedCollection('acme-posts', 'posts', 'acme', ['en'])
    await seedEntry('hello', 'acme-posts', 'Acme')
    await readUntilCached('posts?locale=en')
    expect((await tagRows('acme', 'posts')).length).toBeGreaterThan(0)

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const rowsBefore = (await db
      .select({ n: sql<number>`count(*)` })
      .from(collections)
      .where(sql`${collections.id} = ${'acme-posts'}`)
      .all())[0]?.n ?? 0
    expect(rowsBefore).toBe(1)

    const result = await collectionsService.deleteById(db, 'acme-posts', 'acme', {
      env: workerEnv,
    })

    // Fail-open on the mutation, loud about the missed invalidation.
    expect(result.success).toBe(true)
    const logged = warnSpy.mock.calls
      .map((call) => {
        try {
          return JSON.parse(String(call[0])) as { message: string; reason?: string }
        } catch {
          return null
        }
      })
      .filter(Boolean)
      .find((entry) => entry?.message === 'collection_cache_destroy_skipped')
    expect(logged).toBeDefined()
    expect(logged?.reason).toBe('missing_kv_binding')
    expect(getMetric('collection_cache_destroy_skipped_total', { reason: 'missing_kv_binding' })).toBeGreaterThan(0)
    warnSpy.mockRestore()
  })

  it('purges the CDN tag forms the public response actually carried', async () => {
    await seedCollection('acme-posts', 'posts', 'acme', ['en'])
    await seedEntry('hello', 'acme-posts', 'Acme')
    await readUntilCached('posts?locale=en')
    await readUntilCached('posts/hello?locale=en')

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"success":true}'))
    workerEnv.CF_API_TOKEN = 'cf-token'
    workerEnv.CLOUDFLARE_ZONE_ID = 'zone123'

    const result = await collectionsService.deleteById(db, 'acme-posts', 'acme', {
      kv,
      env: workerEnv,
    })
    expect(result.success).toBe(true)

    const purgeCalls = fetchSpy.mock.calls.filter((call) =>
      String(call[0]).includes('/purge_cache')
    )
    expect(purgeCalls.length).toBe(1)
    const body = JSON.parse(String((purgeCalls[0]?.[1] as RequestInit).body)) as { tags: string[] }
    // Both forms are on the edge object: the mirror tag (collection id) and the
    // response-header tag (collection slug). `locale:*` is deliberately absent —
    // it is shared by every collection in the zone.
    expect(body.tags).toContain('collection:acme-posts')
    expect(body.tags).toContain('collection:posts')
    expect(body.tags.some((tag) => tag.startsWith('locale:'))).toBe(false)

    fetchSpy.mockRestore()
    delete workerEnv.CF_API_TOKEN
    delete workerEnv.CLOUDFLARE_ZONE_ID
  })
})
