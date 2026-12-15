/**
 * Tenant isolation through the REAL controller -> service -> repository
 * chain (regression pin).
 *
 * `tenant-isolation.test.ts` proves repository scoping only when the test
 * passes the scope explicitly, and `entries.controller.test.ts` mocks the
 * service away. Neither fails if service-to-repository wiring drops or
 * defaults the tenant predicate. This suite runs the untouched
 * `entriesController` + `entriesService` against `createRealD1()` with
 * two seeded tenants, so a wiring break (undefined scope reaching the
 * repository, or a 'global' fallback) shows up as cross-tenant rows in
 * real responses instead of staying green behind mocks.
 *
 * Auth and tenant bindings are mocked at the same seams the stats suite
 * uses (`auth.middleware` macro, `with-tenant-bindings` derive); every
 * layer below them is real SQL.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'bun:test'
import { Elysia, status } from 'elysia'
import { createDb, type Database } from '@/database/db'
import { createRealD1, type RealD1Harness } from '../../../test-utils/real-d1'
import { collectionsRepository } from '@/collections/collections.repository'
import { entriesRepository } from '@/entries/entries.repository'

type MockUser = { id: string; role?: string; email?: string; emailVerified?: boolean }
type MockTenantCtx = { tenant: { id: string; slug: string } } | undefined

let mockTenantContext: MockTenantCtx
const mockWorkerEnv: Record<string, unknown> = {}
const dbHolder: { db?: Database } = {}

vi.mock('cloudflare:workers', () => ({
  env: mockWorkerEnv,
}))

vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia({ name: 'better-auth' }).macro({
    auth: {
      derive() {
        return { user: { id: 'user-1', role: 'admin', email: 'a@acme.test', emailVerified: true } satisfies MockUser }
      },
    },
  }),
}))

vi.mock('@/tenants/with-tenant-bindings', () => ({
  withTenantBindings: new Elysia({ name: 'with-tenant-bindings' }).derive('plugin', () => ({
    workerEnv: mockWorkerEnv,
    tenantCtx: mockTenantContext,
    db: dbHolder.db as Database,
    kv: undefined,
    r2: {},
  })),
}))

const { entriesController } = await import('../../entries/entries.controller')

const NOW = '2026-01-01T00:00:00.000Z'
const ACME = { id: 'tenant-acme', slug: 'acme' }
const GLOBEX = { id: 'tenant-globex', slug: 'globex' }

function db(): Database {
  if (!dbHolder.db) throw new Error('test harness not initialised')
  return dbHolder.db
}

async function seed() {
  await collectionsRepository.create(db(), {
    id: 'col-acme',
    tenantId: ACME.id,
    name: 'Acme posts',
    slug: 'acme-posts',
    fields: [],
    supportedLocales: ['en'],
    createdAt: NOW,
    updatedAt: NOW,
  })
  await collectionsRepository.create(db(), {
    id: 'col-globex',
    tenantId: GLOBEX.id,
    name: 'Globex posts',
    slug: 'globex-posts',
    fields: [],
    supportedLocales: ['en'],
    createdAt: NOW,
    updatedAt: NOW,
  })
  await entriesRepository.create(db(), {
    id: 'e-acme',
    collectionId: 'col-acme',
    slug: 'acme-secret',
    status: 'draft',
    data: { title: 'Acme secret' },
    version: 1,
    createdAt: NOW,
    updatedAt: NOW,
  })
  await entriesRepository.create(db(), {
    id: 'e-globex',
    collectionId: 'col-globex',
    slug: 'globex-post',
    status: 'draft',
    data: { title: 'Globex post' },
    version: 1,
    createdAt: NOW,
    updatedAt: NOW,
  })
}

let harness: RealD1Harness
const app = new Elysia().use(entriesController)

beforeAll(async () => {
  harness = await createRealD1()
  dbHolder.db = createDb(harness.db)
  await seed()
})

afterAll(() => {
  harness?.close()
})

type Envelope = {
  success?: boolean
  data?: Array<{ id?: string; data?: { title?: string } }> | { id?: string; data?: { title?: string } }
  error?: { code?: string }
}

async function callAs(
  tenant: { id: string; slug: string },
  path: string,
  init: { method?: string; body?: unknown } = {}
): Promise<{ status: number; body: Envelope }> {
  mockTenantContext = { tenant }
  const response = await app.handle(
    new Request(`http://localhost${path}`, {
      method: init.method ?? 'GET',
      headers: init.body === undefined ? undefined : { 'content-type': 'application/json' },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    })
  )
  const body = (await response.json().catch(() => null)) as Envelope | null
  return { status: response.status, body: body ?? {} }
}

describe('entries tenant isolation through real controller/service/SQL', () => {
  it('positive control: tenant A lists and reads its own entry', async () => {
    const list = await callAs(ACME, '/api/admin/entries?collectionId=col-acme')
    expect(list.status).toBe(200)
    expect(list.body.success).toBe(true)
    const rows = Array.isArray(list.body.data) ? list.body.data : []
    expect(rows.map((r) => r.id)).toContain('e-acme')

    const one = await callAs(ACME, '/api/admin/entries/e-acme')
    expect(one.body.success).toBe(true)
    const entry = Array.isArray(one.body.data) ? one.body.data[0] : one.body.data
    expect(entry?.data?.title).toBe('Acme secret')
  })

  it('tenant B cannot list tenant A entries through the real chain', async () => {
    const list = await callAs(GLOBEX, '/api/admin/entries?collectionId=col-acme')
    // Scoped collection lookup fails closed: the route may error instead
    // of returning an empty success page. Either outcome isolates; the
    // leak assertion is that no A row or title appears in the body.
    const rows = Array.isArray(list.body.data) ? list.body.data : []
    expect(rows.map((r) => r.id)).not.toContain('e-acme')
    expect(rows).toHaveLength(0)
    expect(JSON.stringify(list.body)).not.toContain('Acme secret')
  })

  it('tenant B cannot read tenant A entry by id', async () => {
    const one = await callAs(GLOBEX, '/api/admin/entries/e-acme')
    expect(one.body.success).not.toBe(true)
    const raw = JSON.stringify(one.body)
    expect(raw).not.toContain('Acme secret')
  })

  it('tenant B cannot update tenant A entry, and the row is unchanged', async () => {
    const put = await callAs(GLOBEX, '/api/admin/entries/e-acme', {
      method: 'PUT',
      body: { data: { title: 'pwned' } },
    })
    expect(put.body.success).not.toBe(true)

    const after = await callAs(ACME, '/api/admin/entries/e-acme')
    const entry = Array.isArray(after.body.data) ? after.body.data[0] : after.body.data
    expect(entry?.data?.title).toBe('Acme secret')
  })
})
