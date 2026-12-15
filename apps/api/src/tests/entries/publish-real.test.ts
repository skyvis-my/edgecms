/**
 * Real-D1 publish through the untouched controller -> service chain.
 *
 * Publish behavior (status transition, version snapshot, webhook outbox
 * intent) was previously asserted only with mocked repositories, which
 * cannot catch a wiring break that skips the snapshot or outbox write.
 * This suite creates a published entry via POST against createRealD1()
 * and then reads the entries / entry_versions / webhook_outbox tables
 * directly.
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

describe('real-D1 publish', () => {
  it('create-as-published persists status, snapshot, and outbox intent', async () => {
    const created = await callAs(ACME, '/api/admin/entries', {
      method: 'POST',
      body: {
        collectionId: 'col-acme',
        slug: 'brand-new-post',
        status: 'published',
        data: { title: 'Brand New' },
      },
    })
    expect(created.status).toBe(201)
    expect(created.body.success).toBe(true)
    const entry = Array.isArray(created.body.data) ? created.body.data[0] : created.body.data
    expect(entry?.data?.title).toBe('Brand New')
    expect(entry?.id).toBeTruthy()

    const entryRows = await harness.execute(
      `SELECT status, version FROM entries WHERE id = '${entry!.id}'`
    )
    expect(entryRows.rows).toHaveLength(1)
    expect(String(entryRows.rows[0]![0])).toBe('published')
    expect(Number(entryRows.rows[0]![1])).toBe(1)

    const snapshots = await harness.execute(
      `SELECT tenant_id, version FROM entry_versions WHERE "entryId" = '${entry!.id}'`
    )
    expect(snapshots.rows).toHaveLength(1)
    expect(String(snapshots.rows[0]![0])).toBe('tenant-acme')
    expect(Number(snapshots.rows[0]![1])).toBe(1)

    const outbox = await harness.execute(
      `SELECT event_type, status FROM webhook_outbox WHERE tenant_scope = 'tenant-acme' ORDER BY event_type`
    )
    const types = outbox.rows.map((r) => String(r[0]))
    expect(types).toContain('entry.created')
    expect(types).toContain('entry.published')
    expect(outbox.rows.every((r) => String(r[1]) === 'pending')).toBe(true)
  })
})
