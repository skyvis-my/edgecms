import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'
import { eq } from 'drizzle-orm'
import { createMockKV, createMockR2 } from '../../../test-utils/mock-env'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { createDb, type Database } from '@/database/db'
import { cacheTags, collections, entries, entryVersions, tenants } from '@/database/schema'
import type { Env } from '@/env'
import { kvService } from '@/cache/kv.service'
import { versioningService } from '@/versioning/versioning.service'
import { invalidateByTags } from '@/cache/invalidation.service'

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

async function readEntry() {
  return app.handle(
    new Request('http://localhost/api/tenants/acme/public/posts/hello?locale=en')
  )
}

async function cachedEntryBody() {
  await readEntry()
  const response = await readEntry()
  expect(response.headers.get('x-edgecms-cache')).toBe('hit')
  return (await response.json()) as { entry: { data: { title: string } } }
}

beforeEach(async () => {
  harness = await createRealD1()
  db = createDb(harness.db)
  kv = createMockKV()
  workerEnv.DB = harness.db
  workerEnv.CACHE = kv
  kvService.__resetInMemorySnapshotCacheForTests()
  await db.insert(tenants).values({
    id: 'acme',
    slug: 'acme',
    name: 'Acme',
    localeCatalog: ['en'],
    mediaAllowedMimeTypes: ['image/png'],
    createdAt: now,
    updatedAt: now,
  })
  await db.insert(collections).values({
    id: 'acme-posts',
    tenantId: 'acme',
    name: 'posts',
    slug: 'posts',
    singleton: false,
    fields: [{ name: 'title', type: 'text', required: true, localizable: true }],
    defaultLocale: 'en',
    supportedLocales: ['en'],
    createdAt: now,
    updatedAt: now,
  })
  // Current state is version 2 ("Newer"); version 1 ("Original") is the
  // rollback target.
  await db.insert(entries).values({
    id: 'hello',
    collectionId: 'acme-posts',
    tenantId: 'acme',
    slug: 'hello',
    status: 'published',
    data: { title: { en: 'Newer' } },
    version: 2,
    createdAt: now,
    updatedAt: now,
  })
  await db.insert(entryVersions).values([
    {
      id: 'ver-1',
      entryId: 'hello',
      tenantId: 'acme',
      version: 1,
      data: { title: { en: 'Original' } },
      createdBy: null,
      createdAt: now,
    },
    {
      id: 'ver-2',
      entryId: 'hello',
      tenantId: 'acme',
      version: 2,
      data: { title: { en: 'Newer' } },
      createdBy: null,
      createdAt: now,
    },
  ])
})

afterEach(() => harness?.close())

describe('version rollback invalidates the entry snapshot family', () => {
  it('stops serving the pre-rollback snapshot and delivers the rolled-back value', async () => {
    const cached = await cachedEntryBody()
    expect(cached.entry.data.title).toBe('Newer')

    const versionBefore = await kvService.getCurrentVersion(kv, 'posts', 'en', 'acme')
    const tagRowsBefore = await db
      .select()
      .from(cacheTags)
      .where(eq(cacheTags.tag, 'entry:hello'))
      .all()
    expect(tagRowsBefore.length).toBeGreaterThan(0)

    const result = await versioningService.rollback(
      db,
      'hello',
      'ver-1',
      'user-1',
      'acme',
      { kv, env: workerEnv }
    )
    expect(result.success).toBe(true)

    // The version counter the read path composes its key from must move,
    // exactly as publish/unpublish does.
    expect(await kvService.getCurrentVersion(kv, 'posts', 'en', 'acme')).toBe(versionBefore + 1)

    const fresh = await readEntry()
    expect(fresh.headers.get('x-edgecms-cache')).not.toBe('hit')
    const freshBody = (await fresh.json()) as { entry: { data: { title: string } } }
    expect(freshBody.entry.data.title).toBe('Original')
  })

  it('leaves the rollback intact when no cache context is supplied', async () => {
    await cachedEntryBody()
    const versionBefore = await kvService.getCurrentVersion(kv, 'posts', 'en', 'acme')

    const result = await versioningService.rollback(db, 'hello', 'ver-1', 'user-1', 'acme')
    expect(result.success).toBe(true)
    if (result.success) {
      expect((result.data.entry.data as { title: { en: string } }).title.en).toBe('Original')
    }
    expect(await kvService.getCurrentVersion(kv, 'posts', 'en', 'acme')).toBe(versionBefore)

    // Sanity: the documented invalidation surface still works for this family.
    await invalidateByTags(db, kv, ['collection:acme-posts', 'entry:hello'])
    const fresh = await readEntry()
    const freshBody = (await fresh.json()) as { entry: { data: { title: string } } }
    expect(freshBody.entry.data.title).toBe('Original')
  })
})
