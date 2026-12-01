/**
 * Regression tests: GET /api/admin/system/stats tenant isolation.
 *
 * The defect: the route carried neither `auth: true` nor a tenant requirement,
 * while its siblings `/dashboard` and `/sweep-schedules` in the same file do.
 * `systemService.getStats(db, tenantId)` applies the tenant predicate only
 * `if (tenantId)`, so an anonymous request arrived with `tenantCtx === undefined`,
 * passed `undefined`, and received the GLOBAL cross-tenant aggregate.
 *
 * What is real here: the SQL. These tests run the untouched `systemService`
 * against `createRealD1()` (real SQLite, real Drizzle migrations, three tenants
 * seeded with deliberately different counts), so a dropped `WHERE tenant_id = ?`
 * changes the returned numbers instead of silently passing.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia, status } from 'elysia'
import { createDb, type Database } from '@/database/db'
import { createRealD1, type RealD1Harness } from '../../test-utils/real-d1'
import { collectionsRepository } from '@/collections/collections.repository'
import { entriesRepository } from '@/entries/entries.repository'

type MockUser = { id: string; role?: string; email?: string; emailVerified?: boolean }

let mockAuthUser: MockUser | undefined
let mockTenantContext: { tenant: { id: string } } | undefined
const mockWorkerEnv: Record<string, unknown> = { SUPER_ADMIN_EMAILS: 'boss@example.com' }
const dbHolder: { db?: Database } = {}

vi.mock('cloudflare:workers', () => ({
  env: mockWorkerEnv,
}))

// Mirrors the real macro: no session -> 401 before the handler runs. The repo's
// own throw-status idiom (src/tenants/tenant.middleware.ts) keeps the derive
// signature assignable to Elysia's macro type.
vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia({ name: 'better-auth' }).macro({
    auth: {
      derive() {
        if (!mockAuthUser) {
          throw status(401, {
            success: false,
            error: { code: 'UNAUTHORIZED', message: 'Authentication required' },
          })
        }
        return { user: mockAuthUser }
      },
    },
  }),
}))

vi.mock('@/tenants/with-tenant-bindings', () => ({
  withTenantBindings: new Elysia({ name: 'with-tenant-bindings' }).derive('plugin', () => ({
    workerEnv: mockWorkerEnv,
    tenantCtx: mockTenantContext,
    db: dbHolder.db as Database,
    kv: {},
    r2: {},
  })),
}))

// `systemService` is deliberately NOT mocked: the tenant predicate is the thing
// under test. It is imported through the SAME specifier the controller uses
// (no `?bypass=`), otherwise the spy below would wrap a second module instance
// and `toHaveBeenCalledWith` could never fire.
const { systemController } = await import(`./system.controller?bypass=${Date.now()}`)
const { systemService } = await import('./system.service')

const NOW = '2026-01-01T00:00:00.000Z'

// tenant-acme: 2 collections / 3 entries / 2 published
// tenant-globex: 1 collection / 4 entries / 1 published
// global: 1 collection / 1 entry / 1 published
// => cross-tenant totals 4 / 8 / 4, which is what the leak returned.
const ACME = { collections: 2, entries: 3, publishedEntries: 2 }
const GLOBEX = { collections: 1, entries: 4, publishedEntries: 1 }
const GLOBAL_PARTITION = { collections: 1, entries: 1, publishedEntries: 1 }
const CROSS_TENANT_TOTALS = { collections: 4, entries: 8, publishedEntries: 4 }

function db(): Database {
  if (!dbHolder.db) throw new Error('test harness not initialised')
  return dbHolder.db
}

async function seedCollection(id: string, tenantId: string) {
  await collectionsRepository.create(db(), {
    id,
    tenantId,
    name: id,
    slug: id,
    fields: [],
    supportedLocales: ['en'],
    createdAt: NOW,
    updatedAt: NOW,
  })
}

async function seedEntry(id: string, collectionId: string, status: 'draft' | 'published') {
  await entriesRepository.create(db(), {
    id,
    collectionId,
    slug: id,
    status,
    data: {},
    version: 1,
    createdAt: NOW,
    updatedAt: NOW,
  })
}

async function seed() {
  await seedCollection('col-acme-1', 'tenant-acme')
  await seedCollection('col-acme-2', 'tenant-acme')
  await seedCollection('col-globex-1', 'tenant-globex')
  await seedCollection('col-global-1', 'global')

  await seedEntry('e-acme-1', 'col-acme-1', 'published')
  await seedEntry('e-acme-2', 'col-acme-1', 'published')
  await seedEntry('e-acme-3', 'col-acme-2', 'draft')
  await seedEntry('e-globex-1', 'col-globex-1', 'published')
  for (const id of ['e-globex-2', 'e-globex-3', 'e-globex-4']) {
    await seedEntry(id, 'col-globex-1', 'draft')
  }
  await seedEntry('e-global-1', 'col-global-1', 'published')
}

let harness: RealD1Harness

beforeAll(async () => {
  harness = await createRealD1()
  dbHolder.db = createDb(harness.db)
  await seed()
})

afterAll(() => {
  harness?.close()
})

describe('systemController GET /stats authentication', () => {
  const app = new Elysia().use(systemController)

  beforeEach(() => {
    mockAuthUser = { id: 'u1', role: 'admin', email: 'admin@acme.test', emailVerified: true }
    mockTenantContext = { tenant: { id: 'tenant-acme' } }
  })

  function statsRequest() {
    return app.handle(new Request('http://localhost/api/admin/system/stats'))
  }

  // The leak itself, pinned at the service boundary: with no tenant id the
  // service returns the SUM OVER ALL TENANTS. This is exactly the body the
  // anonymous caller used to receive, so the 401 asserted below is not
  // defending a hypothetical.
  it('documents that an unscoped getStats call returns cross-tenant totals', async () => {
    const unscoped = await systemService.getStats(db(), undefined)
    expect(unscoped).toEqual(CROSS_TENANT_TOTALS)
  })

  it('rejects an anonymous request and never returns any counts', async () => {
    mockAuthUser = undefined
    const spy = vi.spyOn(systemService, 'getStats')

    const response = await statsRequest()
    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null

    expect(response.status).toBe(401)
    expect(spy).not.toHaveBeenCalled()
    expect(body).not.toEqual(CROSS_TENANT_TOTALS)
    expect(body ?? {}).not.toHaveProperty('collections')
    expect(body ?? {}).not.toHaveProperty('publishedEntries')
    spy.mockRestore()
  })

  it('returns only the caller tenant numbers for a scoped caller', async () => {
    const spy = vi.spyOn(systemService, 'getStats')

    const response = await statsRequest()
    const body = (await response.json()) as typeof ACME

    expect(response.status).toBe(200)
    expect(spy).toHaveBeenCalledWith(expect.anything(), 'tenant-acme')
    expect(body).toEqual(ACME)
    expect(body).not.toEqual(CROSS_TENANT_TOTALS)
    spy.mockRestore()
  })

  it('hides a second tenant with different counts from the scoped caller', async () => {
    const response = await statsRequest()
    const body = (await response.json()) as typeof ACME

    expect(response.status).toBe(200)
    // Globex owns 4 entries and 1 published; acme owns 3 and 2. Any of these
    // three numbers matching Globex, or exceeding acme, is a leak.
    expect(body.entries).toBe(3)
    expect(body.publishedEntries).toBe(2)
    expect(body.entries).toBeLessThan(GLOBEX.entries + ACME.entries)
    expect(body).not.toEqual(GLOBEX)
  })

  it('shows a different tenant only when that tenant is the caller scope', async () => {
    mockTenantContext = { tenant: { id: 'tenant-globex' } }

    const response = await statsRequest()
    const body = (await response.json()) as typeof GLOBEX

    expect(response.status).toBe(200)
    expect(body).toEqual(GLOBEX)
    expect(body).not.toEqual(CROSS_TENANT_TOTALS)
    expect(body).not.toEqual(ACME)
  })

  // An authenticated caller that resolved no tenant must not fall through to the
  // cross-tenant aggregate either: only a super-admin may read globally.
  it('confines an authenticated caller without tenant context to a single partition', async () => {
    mockAuthUser = { id: 'u2', role: 'viewer', email: 'viewer@nowhere.test' }
    mockTenantContext = undefined

    const response = await statsRequest()
    const body = (await response.json()) as typeof GLOBAL_PARTITION

    expect(response.status).toBe(200)
    expect(body).not.toEqual(CROSS_TENANT_TOTALS)
    expect(body.entries).toBeLessThan(CROSS_TENANT_TOTALS.entries)
  })

  it('still lets an unscoped super-admin read the global aggregate', async () => {
    mockAuthUser = { id: 'u3', role: 'superadmin', email: 'root@nowhere.test' }
    mockTenantContext = undefined

    const response = await statsRequest()
    const body = (await response.json()) as typeof CROSS_TENANT_TOTALS

    expect(response.status).toBe(200)
    expect(body).toEqual(CROSS_TENANT_TOTALS)
  })
})

/**
 * GET /api/admin/system/dashboard — the sibling route `/stats` was just closed on,
 * still open here at the time of writing.
 *
 * Why this is a separate defect and not a restatement of the one above:
 * `/dashboard` resolves its scope as `tenantCtx?.tenant.id`, which is `undefined`
 * whenever a session exists but no tenant resolved. That value is then passed to
 * THREE summarizers with two different conventions:
 *  - `systemService.getStats(db, undefined)` -> no WHERE -> cross-tenant SUM
 *    (system.service.ts:16 `if (tenantId)`).
 *  - `webhooksRepository.summarizeByTenant(db, undefined)` -> no WHERE ->
 *    cross-tenant webhook totals (webhooks.repository.ts:196 `if (tenantId && ...)`).
 *  - `assetsRepository.summarizeUsage(db, undefined)` -> `resolveTenantScope`
 *    maps undefined to 'global', so this one was ALREADY fail-closed.
 * So one route returned a body mixing two scoped sections with two unscoped ones,
 * and the unscoped ones are exactly the cross-tenant aggregates. Tenancy comes from
 * the URL path only: `edenGet('/admin/system/dashboard')` (dashboard-page.tsx:173)
 * reaches the tenant mount when a slug is cached, and the un-prefixed global mount
 * otherwise — which is where `tenantCtx` is undefined for every caller.
 *
 * The fix mirrors `/sweep-schedules`: tenantCtx wins, an unscoped SUPER-ADMIN may
 * read globally, everyone else is confined to the 'global' partition. 'global' is
 * truthy, so all three summarizers take their scoped branch consistently.
 */
describe('systemController GET /dashboard tenant isolation', () => {
  const app = new Elysia().use(systemController)

  function dashboardRequest() {
    return app.handle(new Request('http://localhost/api/admin/system/dashboard'))
  }

  it('confines an authenticated caller without tenant context to one partition', async () => {
    mockAuthUser = { id: 'd1', role: 'viewer', email: 'viewer@nowhere.test' }
    mockTenantContext = undefined
    const spy = vi.spyOn(systemService, 'getDashboardSummary')

    const response = await dashboardRequest()
    const body = (await response.json()) as { stats: typeof GLOBAL_PARTITION }

    expect(response.status).toBe(200)
    // Structural half: undefined is the "read everything" argument, so the route
    // must not produce it for a non-super-admin even if the SQL later changes.
    expect(spy).toHaveBeenCalledWith(expect.anything(), 'global')
    expect(spy.mock.calls[0]?.[1]).not.toBeUndefined()
    // Behavioural half against real SQL: cross-tenant totals must not appear.
    expect(body.stats).not.toEqual(CROSS_TENANT_TOTALS)
    expect(body.stats).toEqual(GLOBAL_PARTITION)
    spy.mockRestore()
  })

  it('returns the caller tenant numbers when a tenant context resolved', async () => {
    mockAuthUser = { id: 'd2', role: 'admin', email: 'a@acme.test', emailVerified: true }
    mockTenantContext = { tenant: { id: 'tenant-acme' } }

    const response = await dashboardRequest()
    const body = (await response.json()) as { stats: typeof ACME }

    expect(response.status).toBe(200)
    expect(body.stats).toEqual(ACME)
    expect(body.stats).not.toEqual(CROSS_TENANT_TOTALS)
  })

  it('still gives an unscoped super-admin the global aggregate', async () => {
    mockAuthUser = { id: 'd3', role: 'superadmin', email: 'root@nowhere.test' }
    mockTenantContext = undefined
    const spy = vi.spyOn(systemService, 'getDashboardSummary')

    const response = await dashboardRequest()
    const body = (await response.json()) as { stats: typeof CROSS_TENANT_TOTALS }

    expect(response.status).toBe(200)
    expect(spy).toHaveBeenCalledWith(expect.anything(), undefined)
    expect(body.stats).toEqual(CROSS_TENANT_TOTALS)
    spy.mockRestore()
  })

  it('rejects an anonymous request before any summarizer runs', async () => {
    mockAuthUser = undefined
    mockTenantContext = undefined
    const spy = vi.spyOn(systemService, 'getDashboardSummary')

    const response = await dashboardRequest()

    expect(response.status).toBe(401)
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })
})
