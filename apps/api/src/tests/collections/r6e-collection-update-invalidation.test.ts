import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { like } from 'drizzle-orm'
import { Elysia } from 'elysia'
import { createMockKV, createMockR2 } from '../../../test-utils/mock-env'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { createDb, type Database } from '@/database/db'
import { cacheTags, collections, entries, tenants } from '@/database/schema'
import type { Env } from '@/env'
import { collectionsService } from '@/collections/collections.service'
import { kvService } from '@/cache/kv.service'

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

async function tagRows(tenantScope: string, collectionSlug: string) {
  return db
    .select()
    .from(cacheTags)
    .where(like(cacheTags.snapshotKey, `${tenantScope}:snapshot:${collectionSlug}:%`))
    .all()
}

/** Every KV key written so far (the mock records each `put`). */
function writtenKeys(): string[] {
  const put = kv.put as unknown as { mock: { calls: unknown[][] } }
  return put.mock.calls.map((call) => String(call[0]))
}

function keysFor(tenantScope: string, collectionSlug: string, locale: string): string[] {
  return writtenKeys().filter(
    (key) =>
      key.startsWith(`${tenantScope}:v`) && key.includes(`:snapshot:${collectionSlug}:${locale}:`)
  )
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

describe('collection update invalidates the public snapshot family it just changed', () => {
  it('a rename moves the version counter so readers stop hitting the stored payload', async () => {
    await seedCollection('acme-posts', 'posts', 'acme', ['en', 'fr'])
    await seedCollection('beta-posts', 'posts', 'beta', ['en', 'fr'])
    await seedEntry('hello', 'acme-posts', 'Acme')
    await seedEntry('hello-beta', 'beta-posts', 'Beta')

    await readUntilCached('posts?locale=en')
    await readUntilCached('posts?locale=fr')
    await readUntilCached('posts/hello?locale=en')
    await readUntilCached('posts?locale=en', 'beta')

    const enKeysBefore = keysFor('acme', 'posts', 'en')
    expect(enKeysBefore.length).toBeGreaterThan(0)
    const versionEnBefore = await kvService.getCurrentVersion(kv, 'posts', 'en', 'acme')
    const versionFrBefore = await kvService.getCurrentVersion(kv, 'posts', 'fr', 'acme')

    // The stale payload really is in KV: the rename lives inside the stored
    // snapshot (`collection.name`), not only in a join.
    const stored = await kv.get(enKeysBefore[0] as string)
    expect(
      (JSON.parse(String(stored)) as { collection: { name: string } }).collection.name
    ).toBe('posts')

    const result = await collectionsService.update(
      db,
      'acme-posts',
      { name: 'Renamed' },
      'acme',
      { kv, env: workerEnv }
    )
    expect(result.success).toBe(true)

    // (a) the counter the read path composes its key from moved for every locale.
    expect(await kvService.getCurrentVersion(kv, 'posts', 'en', 'acme')).toBe(versionEnBefore + 1)
    expect(await kvService.getCurrentVersion(kv, 'posts', 'fr', 'acme')).toBe(versionFrBefore + 1)

    // (b) the next public read misses and returns the new name.
    const after = await read('posts?locale=en')
    expect(after.headers.get('x-edgecms-cache')).not.toBe('hit')
    expect(((await after.json()) as { collection: { name: string } }).collection.name).toBe(
      'Renamed'
    )

    // (c) the old payload is still physically present (KV ages it out on TTL), but
    // it is no longer the key a reader composes: the regenerated snapshot landed
    // under a different versioned key.
    expect(await kv.get(enKeysBefore[0] as string)).not.toBeNull()
    const enKeysAfter = keysFor('acme', 'posts', 'en')
    expect(enKeysAfter).not.toEqual(enKeysBefore)
    expect(enKeysAfter.some((key) => !enKeysBefore.includes(key))).toBe(true)

    // (d) cache_tags rows SURVIVE a churn update (unlike destroy): they are the
    // index every future entry publish needs to find this snapshot family.
    expect((await tagRows('acme', 'posts')).length).toBeGreaterThan(0)

    // (e) the sibling tenant that happens to share the slug is untouched.
    const betaAfter = await read('posts?locale=en', 'beta')
    expect(betaAfter.headers.get('x-edgecms-cache')).toBe('hit')
    expect(((await betaAfter.json()) as { entries: Array<{ data: { title: string } }> }).entries[0])
      .toMatchObject({ data: { title: 'Beta' } })
  })

  it('a field-shape change regenerates the payload, not just its label', async () => {
    await seedCollection('acme-posts', 'posts', 'acme', ['en'])
    await seedEntry('hello', 'acme-posts', 'Acme')
    const cached = await readUntilCached('posts?locale=en')
    // `title` is declared localizable, so the stored payload carries it flattened
    // to the request locale.
    const titleBefore = (
      (await cached.json()) as { entries: Array<{ data: { title: unknown } }> }
    ).entries[0]?.data.title
    expect(titleBefore).toBe('Acme')

    const keysBefore = keysFor('acme', 'posts', 'en')
    const versionBefore = await kvService.getCurrentVersion(kv, 'posts', 'en', 'acme')

    const result = await collectionsService.update(
      db,
      'acme-posts',
      {
        fields: [
          { name: 'title', type: 'text', required: true, localizable: false },
          { name: 'summary', type: 'text', required: false, localizable: true },
        ],
      },
      'acme',
      { kv, env: workerEnv }
    )

    expect(result.success).toBe(true)
    expect(await kvService.getCurrentVersion(kv, 'posts', 'en', 'acme')).toBe(versionBefore + 1)

    // The old payload is structurally stale: it still holds the flattened string.
    const stale = JSON.parse(
      String(await kv.get(keysBefore[0] as string))
    ) as { entries: Array<{ data: { title: unknown } }> }
    expect(stale.entries[0]?.data.title).toBe('Acme')

    const after = await read('posts?locale=en')
    expect(after.headers.get('x-edgecms-cache')).not.toBe('hit')
    // `title` lost `localizable`, so flattenLocaleFields now passes the raw locale
    // map through — a shape change the stored snapshot could never have shown.
    expect((await after.json()) as unknown).toMatchObject({
      entries: [{ data: { title: { en: 'Acme', fr: 'Acme (fr)' } } }],
    })
  })

  it('purges both Cache-Tag forms the public response carried, and no locale tag', async () => {
    await seedCollection('acme-posts', 'posts', 'acme', ['en'])
    await seedEntry('hello', 'acme-posts', 'Acme')
    await readUntilCached('posts?locale=en')
    await readUntilCached('posts/hello?locale=en')

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"success":true}'))
    workerEnv.CF_API_TOKEN = 'cf-token'
    workerEnv.CLOUDFLARE_ZONE_ID = 'zone123'

    const result = await collectionsService.update(
      db,
      'acme-posts',
      { name: 'Renamed' },
      'acme',
      { kv, env: workerEnv }
    )
    expect(result.success).toBe(true)

    const purgeCalls = fetchSpy.mock.calls.filter((call) => String(call[0]).includes('/purge_cache'))
    expect(purgeCalls.length).toBe(1)
    const body = JSON.parse(String((purgeCalls[0]?.[1] as RequestInit).body)) as { tags: string[] }
    expect(body.tags).toContain('collection:acme-posts')
    expect(body.tags).toContain('collection:posts')
    expect(body.tags.some((tag) => tag.startsWith('locale:'))).toBe(false)

    fetchSpy.mockRestore()
    delete workerEnv.CF_API_TOKEN
    delete workerEnv.CLOUDFLARE_ZONE_ID
  })

  it('still commits the update and stays loud when there is no KV binding', async () => {
    await seedCollection('acme-posts', 'posts', 'acme', ['en'])
    await seedEntry('hello', 'acme-posts', 'Acme')
    await readUntilCached('posts?locale=en')

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const result = await collectionsService.update(db, 'acme-posts', { name: 'Renamed' }, 'acme')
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
      .find((entry) => entry?.message === 'collection_cache_invalidate_skipped')
    expect(logged).toBeDefined()
    expect(logged?.reason).toBe('missing_kv_binding')

    warnSpy.mockRestore()
  })
})
