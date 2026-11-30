import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { eq } from 'drizzle-orm'
import { Elysia } from 'elysia'
import { createMockKV, createMockR2 } from '../../../test-utils/mock-env'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { invalidateByTags } from '@/cache/invalidation.service'
import { kvService } from '@/cache/kv.service'
import { createDb, type Database } from '@/database/db'
import { cacheTags, collections, entries, relations, tenants } from '@/database/schema'
import type { Env } from '@/env'
import { createSettlementToken } from '@/public/x402.middleware'
import { applyTenantPathAliases } from '@/tenants/tenant-path-normalizer'

const now = '2026-07-01T00:00:00.000Z'
const paymentTestSecret = crypto.randomUUID()
let harness: RealD1Harness
let db: Database
let kv: KVNamespace
const r2 = createMockR2()
const workerEnv: Partial<Env> = {
  ENVIRONMENT: 'development',
  BETTER_AUTH_SECRET: paymentTestSecret,
  MEDIA: r2,
}

vi.mock('cloudflare:workers', () => ({ env: workerEnv }))
vi.mock('@/auth/auth.middleware', () => ({ betterAuthPlugin: new Elysia() }))

const { publicController } = await import('@/public/public.controller')
const { tenantMiddleware } = await import('@/tenants/tenant.middleware')
const app = applyTenantPathAliases(new Elysia()
  .use(publicController)
  .group('/api/tenants/:tenantSlug', (group) => group.use(tenantMiddleware).use(publicController)))

function read(path: string, tenant = 'acme') {
  return app.handle(new Request(`http://localhost/api/tenants/${tenant}/public/${path}`))
}

async function readJson(path: string, tenant?: string) {
  const response = await read(path, tenant)
  expect(response.status).toBe(200)
  return response.json()
}

async function seedCollection(
  id: string,
  slug: string,
  tenantId = 'acme',
  extras?: { related?: boolean; singleton?: boolean }
) {
  await db.insert(collections).values({
    id,
    tenantId,
    name: slug,
    slug,
    singleton: extras?.singleton ?? false,
    fields: [
      { name: 'title', type: 'text', required: true, localizable: true },
      ...(extras?.related
        ? [{ name: 'related', type: 'relation', required: false, localizable: false }]
        : []),
    ],
    defaultLocale: 'en',
    supportedLocales: ['en', 'fr'],
    createdAt: now,
    updatedAt: now,
  })
}

async function seedEntry(id: string, collectionId: string, title: string, status = 'published') {
  await db.insert(entries).values({
    id,
    collectionId,
    slug: id,
    status,
    data: { title: { en: title, fr: `${title} (fr)` } },
    createdAt: now,
    updatedAt: now,
  })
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

describe('anonymous delivery backed by persisted collections and entries', () => {
  it('separates tenant and locale snapshots through content edits and unpublish', async () => {
    await seedCollection('acme-posts', 'posts')
    await seedCollection('beta-posts', 'posts', 'beta')
    await seedEntry('hello', 'acme-posts', 'Acme')
    await seedEntry('hello-beta', 'beta-posts', 'Beta')

    expect(await readJson('posts?locale=en')).toMatchObject({ entries: [{ data: { title: 'Acme' } }] })
    expect(await readJson('posts?locale=fr')).toMatchObject({ entries: [{ data: { title: 'Acme (fr)' } }] })
    expect(await readJson('posts?locale=fr', 'beta')).toMatchObject({ entries: [{ data: { title: 'Beta (fr)' } }] })
    const unknownTenant = await read('posts', 'absent-tenant')
    expect(unknownTenant.status).toBe(404)
    expect(await unknownTenant.json()).toMatchObject({ error: { message: 'Tenant not found' } })
    expect((await read('posts/hello?locale=fr')).status).toBe(200)
    expect((await read('posts/hello?locale=fr')).headers.get('x-edgecms-cache')).toBe('hit')

    await db.update(entries).set({ data: { title: { en: 'Edited', fr: 'Modifié' } } }).where(eq(entries.id, 'hello'))
    await invalidateByTags(db, kv, ['collection:acme-posts', 'entry:hello'])
    expect(await readJson('posts?locale=en')).toMatchObject({ entries: [{ data: { title: 'Edited' } }] })
    expect(await readJson('posts/hello?locale=fr')).toMatchObject({ entry: { data: { title: 'Modifié' } } })

    await db.update(entries).set({ status: 'draft' }).where(eq(entries.id, 'hello'))
    await invalidateByTags(db, kv, ['collection:acme-posts', 'entry:hello'])
    expect(await readJson('posts?locale=fr')).toMatchObject({ entries: [] })
    expect((await read('posts/hello?locale=fr')).status).toBe(404)
    const beta = await read('posts?locale=fr', 'beta')
    expect(beta.headers.get('x-edgecms-cache')).toBe('hit')
    expect(await beta.json()).toMatchObject({ entries: [{ data: { title: 'Beta (fr)' } }] })
  })

  it('returns the collection fallback for unconfigured locales without indexing them', async () => {
    await seedCollection('acme-posts', 'posts')
    await seedEntry('hello', 'acme-posts', 'Acme')

    const unconfigured = await read('posts?locale=de')
    expect(unconfigured.status).toBe(200)
    expect(await unconfigured.json()).toMatchObject({
      locale: 'de',
      entries: [{ data: { title: 'Acme' } }],
    })
    expect(unconfigured.headers.get('cache-control')).toBe('no-store')
    expect(await db.select().from(cacheTags).where(eq(cacheTags.tag, 'locale:de'))).toEqual([])
    expect((await read('posts?locale=fr')).status).toBe(200)
    expect((await read('posts?locale=fr')).headers.get('x-edgecms-cache')).toBe('hit')
  })

  it('resolves only currently public related entries on list, details and singleton routes', async () => {
    await seedCollection('acme-posts', 'posts', 'acme', { related: true, singleton: true })
    await seedCollection('acme-targets', 'targets')
    await seedEntry('hello', 'acme-posts', 'Acme')
    await seedEntry('target', 'acme-targets', 'Related')
    await db.insert(relations).values({
      id: 'relation',
      sourceEntryId: 'hello',
      sourceCollectionId: 'acme-posts',
      targetEntryId: 'target',
      targetCollectionId: 'acme-targets',
      relationType: 'one-to-one',
      fieldName: 'related',
      tenantId: 'acme',
      createdAt: now,
      updatedAt: now,
    })
    await kv.put('acme:v1:snapshot:posts:en:entry:hello:related:1', JSON.stringify({
      entry: { data: { related: null } },
    }))
    const paths = ['posts', 'posts/hello?populate=related', 'singleton/posts']
    for (const path of paths) {
      const response = await read(path)
      expect(response.status).toBe(200)
      const item = { data: { related: { id: 'target' } } }
      expect(await response.json()).toMatchObject(path === 'posts' ? { entries: [item] } : { entry: item })
    }

    await db.update(entries).set({ status: 'draft' }).where(eq(entries.id, 'target'))
    await invalidateByTags(db, kv, ['collection:acme-targets', 'entry:target'])

    for (const path of paths) {
      const response = await read(path)
      expect(response.status).toBe(200)
      const item = { data: { related: null } }
      expect(await response.json()).toMatchObject(path === 'posts' ? { entries: [item] } : { entry: item })
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(response.headers.get('cdn-cache-control')).toBe('no-store')
    }
  })

  it('keeps a settled premium response and receipt out of shared caches', async () => {
    await seedCollection('paid-posts', 'premium-posts')
    await seedEntry('hello', 'paid-posts', 'Premium article')
    const url = 'http://localhost/api/tenants/acme/api/public/premium-posts/hello'
    const preview = await app.handle(new Request(url))
    expect(preview.status).toBe(402)
    const challenge = preview.headers.get('x-402-challenge')!
    const token = await createSettlementToken(paymentTestSecret, challenge, new URL(url).pathname)

    const settled = await app.handle(new Request(url, { headers: { 'X-402-Token': token } }))

    expect(settled.status).toBe(200)
    expect(settled.headers.get('x-402-receipt')).toBe(challenge)
    expect(settled.headers.get('cache-control')).toBe('no-store')
    expect(settled.headers.get('cdn-cache-control')).toBe('no-store')
  })
})
