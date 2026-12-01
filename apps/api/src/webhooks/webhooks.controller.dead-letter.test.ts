/**
 * Route-level auth matrix for POST /dead-letter/redrive (round 2, DEFECT 2).
 *
 * Pattern mirrors src/app.test.ts (401 unauthenticated / 403 wrong role /
 * allowed admin) but runs the REAL controller with a REAL SQL D1 harness as
 * the queue backing store, so cross-tenant denial is behavioral: seeding two
 * tenants' dead rows proves a tenant-scoped principal can never redrive (or
 * delete) another tenant's rows, and an unscoped all-tenant redrive only
 * happens on the global mount for a genuinely global principal.
 */

import { afterEach, beforeEach, describe, expect, it, mock, vi } from 'bun:test'
import { Elysia } from 'elysia'
import { createRealD1, type RealD1Harness } from '../../test-utils/real-d1'

type SessionUser = {
  id: string
  email: string
  name: string
  role?: string
  emailVerified?: boolean
}
let mockUser: SessionUser | null = null
let harness: RealD1Harness

const send = vi.fn(async (_msg: { tenantId: string }) => undefined)
const mockEnv: Record<string, unknown> = {
  DB: {} as D1Database,
  CACHE: { get: vi.fn(async () => null), put: vi.fn(async () => {}) } as unknown as KVNamespace,
  MEDIA: {} as R2Bucket,
  WEBHOOK_QUEUE: { send },
  BETTER_AUTH_SECRET: 'test-secret-at-least-32-characters',
  SUPER_ADMIN_EMAILS: undefined as string | undefined,
}

mock.module('cloudflare:workers', () => ({ env: mockEnv }))
mock.module('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia().macro({
    auth: {
      // Mirrors the real betterAuthPlugin macro (src/auth/auth.middleware.ts:
      // async derive returning status(401) or { user }); the async signature
      // is what satisfies Elysia's derive return contract.
      async derive({ status }) {
        if (!mockUser) return status(401)
        return { user: mockUser }
      },
    },
  }),
}))
mock.module('../../webhooks/webhooks.service', () => ({
  webhooksService: {
    findAll: vi.fn(),
    create: vi.fn(),
    findById: vi.fn(),
    update: vi.fn(),
    deleteById: vi.fn(),
    testDelivery: vi.fn(),
    getDeliveries: vi.fn(),
  },
}))

const { webhooksController } = await import(
  `./webhooks.controller?bypass=${Date.now()}`
)

const TENANT_CTX = {
  tenant: {
    id: 'tenant-acme',
    slug: 'acme',
    name: 'Acme',
    status: 'active',
    mediaUploadMaxBytes: 0,
    mediaUploadMaxDimension: 0,
    mediaAllowedMimeTypes: [],
  },
  resources: { mode: 'shared' as const },
}

function globalApp() {
  return new Elysia().use(webhooksController)
}

function tenantApp() {
  return new Elysia().group('/api/tenants/:tenantSlug', (app) =>
    app.derive(() => ({ tenant: TENANT_CTX })).use(webhooksController)
  )
}

// Structural param type instead of bare `Elysia`: the controller app carries
// decorators/derivations whose generics don't unify with the default
// Elysia<> generic (Elysia instance generics are invariant on '~Definitions').
async function postRedrive(
  app: { handle: (request: Request) => Response | Promise<Response> },
  url: string,
  body?: unknown
) {
  return app.handle(
    new Request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    })
  )
}

async function seedDead(id: string, tenantId: string, createdAt: number) {
  await harness.execute(
    'INSERT INTO dead_deliveries (id, queue, payload, error, attempts, created_at, tenant_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)',
    [id, 'webhook-delivery', JSON.stringify({ tenantId, eventId: id }), 'boom', 5, createdAt, tenantId]
  )
}

async function deadIds(): Promise<string[]> {
  const result = await harness.execute('SELECT id FROM dead_deliveries ORDER BY id')
  return result.rows.map((r) => String(r[0]))
}

beforeEach(async () => {
  harness = await createRealD1()
  mockEnv.DB = harness.db
  mockEnv.SUPER_ADMIN_EMAILS = undefined
  mockUser = null
  send.mockClear()
})

afterEach(() => {
  harness?.close()
})

describe('POST /api/admin/webhooks/dead-letter/redrive (global mount)', () => {
  it('requires authentication (401)', async () => {
    const res = await postRedrive(globalApp(), 'http://localhost/api/admin/webhooks/dead-letter/redrive')
    expect(res.status).toBe(401)
    expect(send).not.toHaveBeenCalled()
  })

  it('rejects non-admin roles with 403 (viewer, even with tenant admins elsewhere)', async () => {
    mockUser = { id: 'u-viewer', email: 'v@example.com', name: 'V', role: 'viewer' }
    const res = await postRedrive(globalApp(), 'http://localhost/api/admin/webhooks/dead-letter/redrive')
    expect(res.status).toBe(403)
    const body = (await res.json()) as { error: { code: string } }
    expect(body.error.code).toBe('FORBIDDEN')
    expect(send).not.toHaveBeenCalled()
  })

  it('a tenant-only admin (global role viewer) cannot reach the global redrive at all', async () => {
    // The escalation vector from the audit: tenant A's admin hitting the
    // GLOBAL mount. Their global user-table role is 'viewer', so the gate
    // 403s before any repository call (no cross-tenant redrive possible).
    await seedDead('acme-1', 'tenant-acme', 1)
    await seedDead('other-1', 'tenant-other', 2)
    mockUser = { id: 'u-tadmin', email: 'ta@example.com', name: 'TA', role: 'viewer' }

    const res = await postRedrive(globalApp(), 'http://localhost/api/admin/webhooks/dead-letter/redrive')
    expect(res.status).toBe(403)
    expect(send).not.toHaveBeenCalled()
    expect(await deadIds()).toEqual(['acme-1', 'other-1'])
  })

  it('global admin gets an EXPLICIT all-tenants redrive (capability preserved)', async () => {
    await seedDead('acme-1', 'tenant-acme', 1)
    await seedDead('other-1', 'tenant-other', 2)
    mockUser = { id: 'u-admin', email: 'a@example.com', name: 'A', role: 'admin' }

    const res = await postRedrive(globalApp(), 'http://localhost/api/admin/webhooks/dead-letter/redrive')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: { redriven: number } }
    expect(body.data.redriven).toBe(2)
    expect(await deadIds()).toEqual([])
  })

  it('clamps an oversized limit (queue flood guard)', async () => {
    for (let i = 0; i < 3; i++) await seedDead(`r${i}`, 'tenant-acme', i + 1)
    mockUser = { id: 'u-admin', email: 'a@example.com', name: 'A', role: 'admin' }

    // Schema already rejects limit > 200 with 422:
    const rejected = await postRedrive(
      globalApp(),
      'http://localhost/api/admin/webhooks/dead-letter/redrive',
      { limit: 500 }
    )
    expect(rejected.status).toBe(422)

    // In-range limits flow through bounded:
    const ok = await postRedrive(
      globalApp(),
      'http://localhost/api/admin/webhooks/dead-letter/redrive',
      { limit: 2 }
    )
    expect(ok.status).toBe(200)
    const body = (await ok.json()) as { data: { redriven: number } }
    expect(body.data.redriven).toBe(2)
    expect(await deadIds()).toEqual(['r2'])
  })
})

describe('POST /api/tenants/:slug/api/admin/webhooks/dead-letter/redrive (tenant mount)', () => {
  it('401 without a session', async () => {
    const res = await postRedrive(
      tenantApp(),
      'http://localhost/api/tenants/acme/api/admin/webhooks/dead-letter/redrive'
    )
    expect(res.status).toBe(401)
  })

  it('403 for a non-admin global role', async () => {
    mockUser = { id: 'u-viewer', email: 'v@example.com', name: 'V', role: 'viewer' }
    const res = await postRedrive(
      tenantApp(),
      'http://localhost/api/tenants/acme/api/admin/webhooks/dead-letter/redrive'
    )
    expect(res.status).toBe(403)
    expect(send).not.toHaveBeenCalled()
  })

  it('cross-tenant denial: admin on tenant A redrive only moves tenant A rows', async () => {
    await seedDead('acme-1', 'tenant-acme', 1)
    await seedDead('other-1', 'tenant-other', 2)
    await seedDead('legacy-null', 'tenant-ghost', 3)
    // tenant_id spoofed away on the ghost row: payload-only scoping fallback.
    await harness.execute('UPDATE dead_deliveries SET tenant_id = NULL WHERE id = ?1', ['legacy-null'])
    mockUser = { id: 'u-admin', email: 'a@example.com', name: 'A', role: 'admin' }

    const res = await postRedrive(
      tenantApp(),
      'http://localhost/api/tenants/acme/api/admin/webhooks/dead-letter/redrive'
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: { redriven: number } }
    expect(body.data.redriven).toBe(1)
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0]?.[0].tenantId).toBe('tenant-acme')
    // Other tenants' rows (including the NULL-column legacy row whose payload
    // says tenant-ghost) are untouched.
    expect((await deadIds()).sort()).toEqual(['legacy-null', 'other-1'])
  })

  it('super-admin under a tenant mount is still hard-scoped to that tenant', async () => {
    mockEnv.SUPER_ADMIN_EMAILS = 'root@example.com'
    await seedDead('acme-1', 'tenant-acme', 1)
    await seedDead('other-1', 'tenant-other', 2)
    // r6-e-f-superadmin-email: the allowlisted address now needs the mailbox
    // proof before it carries super-admin onto a tenant mount.
    mockUser = {
      id: 'u-root',
      email: 'root@example.com',
      emailVerified: true,
      name: 'Root',
      role: 'viewer',
    }

    const res = await postRedrive(
      tenantApp(),
      'http://localhost/api/tenants/acme/api/admin/webhooks/dead-letter/redrive'
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: { redriven: number } }
    expect(body.data.redriven).toBe(1)
    expect(await deadIds()).toEqual(['other-1'])
  })
})
