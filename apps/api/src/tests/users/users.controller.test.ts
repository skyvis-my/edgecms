import { beforeEach, describe, expect, it, mock, vi } from 'bun:test'
import { Elysia } from 'elysia'

const mockEnv: { DB: Record<string, never>; SUPER_ADMIN_EMAILS?: string } = {
  DB: {},
  SUPER_ADMIN_EMAILS: undefined,
}

mock.module('cloudflare:workers', () => ({
  env: mockEnv,
}))

function createSelectChain(rows: unknown[]) {
  const all = vi.fn(async () => rows)
  const from = vi.fn(() => ({
    leftJoin: vi.fn(() => ({ all })),
    innerJoin: vi.fn(() => ({ all })),
  }))
  return vi.fn(() => ({ from }))
}

let selectMock = createSelectChain([])
mock.module('@/database/db', () => ({
  createDb: () => ({
    select: selectMock,
  }),
}))

const { Elysia: MockElysia } = await import('elysia')
mock.module('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new MockElysia().macro({
    auth: {
      resolve({ request, status }) {
        const email = request.headers.get('x-test-email')
        const id = request.headers.get('x-test-user-id')
        const sessionRole = request.headers.get('x-test-session-role')
        const userRole = request.headers.get('x-test-user-role')
        if (!email || !id) return status(401)
        return {
          user: { id, email, name: 'Test User', ...(userRole ? { role: userRole } : {}) },
          session: { id: 'session-1', ...(sessionRole ? { role: sessionRole } : {}) },
        }
      },
    },
  }),
}))

const { usersController } = await import('../../users/users.controller')

describe('usersController', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockEnv.SUPER_ADMIN_EMAILS = undefined
    selectMock = createSelectChain([])
  })

  it('returns global user listing for authenticated users', async () => {
    const app = new Elysia().use(usersController)

    const response = await app.handle(
      new Request('http://localhost/api/admin/users', {
        headers: {
          'x-test-email': 'user@example.com',
          'x-test-user-id': 'user-1',
        },
      })
    )

    expect(response.status).toBe(200)
  })

  it('allows global user listing for configured super-admin email', async () => {
    mockEnv.SUPER_ADMIN_EMAILS = 'admin@example.com'
    const app = new Elysia().use(usersController)

    const response = await app.handle(
      new Request('http://localhost/api/admin/users', {
        headers: {
          'x-test-email': 'admin@example.com',
          'x-test-user-id': 'admin-1',
        },
      })
    )

    expect(response.status).toBe(200)
  })

  it('allows global user listing for admin role', async () => {
    const app = new Elysia().use(usersController)

    const response = await app.handle(
      new Request('http://localhost/api/admin/users', {
        headers: {
          'x-test-email': 'admin-role@example.com',
          'x-test-user-id': 'admin-role-1',
          'x-test-session-role': 'admin',
        },
      })
    )

    expect(response.status).toBe(200)
  })

  it('uses global user role for global user listing', async () => {
    selectMock = createSelectChain([
      {
        id: 'user-1',
        name: 'Admin User',
        email: 'admin-role@example.com',
        createdAt: 1736208000000,
        updatedAt: 1736208000000,
        globalRole: 'admin',
        tenantRole: 'member',
      },
    ])
    const app = new Elysia().use(usersController)

    const response = await app.handle(
      new Request('http://localhost/api/admin/users', {
        headers: {
          'x-test-email': 'admin-role@example.com',
          'x-test-user-id': 'admin-role-1',
          'x-test-session-role': 'admin',
        },
      })
    )

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      success: true,
      data: [
        expect.objectContaining({
          id: 'user-1',
          role: 'admin',
        }),
      ],
    })
  })

  it('preserves editor role from global user role', async () => {
    selectMock = createSelectChain([
      {
        id: 'user-2',
        name: 'Editor User',
        email: 'editor-role@example.com',
        createdAt: 1736208000000,
        updatedAt: 1736208000000,
        globalRole: 'editor',
        tenantRole: 'member',
      },
    ])
    const app = new Elysia().use(usersController)

    const response = await app.handle(
      new Request('http://localhost/api/admin/users', {
        headers: {
          'x-test-email': 'admin-role@example.com',
          'x-test-user-id': 'admin-role-1',
          'x-test-session-role': 'admin',
        },
      })
    )

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      success: true,
      data: [
        expect.objectContaining({
          id: 'user-2',
          role: 'editor',
        }),
      ],
    })
  })

  it('returns tenant-scoped user listing when tenant context exists', async () => {
    const tenantCtx = {
      tenant: { id: 'tenant-1', slug: 'acme', name: 'Acme', status: 'active' },
      resources: { mode: 'shared' as const },
    }
    const app = new Elysia().group('/api/tenants/:tenantSlug', (tenantApp) =>
      tenantApp.derive(() => ({ tenant: tenantCtx })).use(usersController)
    )

    const response = await app.handle(
      new Request('http://localhost/api/tenants/acme/api/admin/users', {
        headers: {
          'x-test-email': 'user@example.com',
          'x-test-user-id': 'user-1',
        },
      })
    )

    expect(response.status).toBe(200)
  })
})
