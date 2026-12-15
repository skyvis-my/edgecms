import { beforeEach, describe, expect, it, mock, vi } from 'bun:test'
import { Elysia } from 'elysia'

const mockFindAdminUsers = vi.fn()
const mockEnv = {
  DB: {} as D1Database,
  SUPER_ADMIN_EMAILS: undefined as string | undefined,
}
let mockUser = { id: 'user-1', email: 'root@example.com', name: 'Root', role: 'superadmin' }

mock.module('cloudflare:workers', () => ({ env: mockEnv }))
mock.module('@/database/db', () => ({ createDb: vi.fn(() => ({ select: vi.fn() })) }))
mock.module('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia().macro({
    auth: {
      derive() {
        return { user: mockUser }
      },
    },
  }),
}))
mock.module('@/tenants/tenant-context', () => ({
  resolveRequestMembershipRole: async () => undefined,
  hasTenantContext: vi.fn(() => false),
  resolveTenantBindings: () => ({ db: mockEnv.DB, kv: {} as KVNamespace, r2: {} as R2Bucket }),
}))
mock.module('./users.service', () => ({
  usersService: { findAdminUsers: mockFindAdminUsers },
}))

async function loadUsersController() {
  const module = await import(`./users.controller`)
  return module.usersController
}

type ListBody = {
  success: boolean
  data: unknown[]
  pagination: { page: number; perPage: number; total?: number; hasMore?: boolean }
}

describe('usersController pagination contract', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockEnv.SUPER_ADMIN_EMAILS = 'root@example.com'
    mockUser = { id: 'user-1', email: 'root@example.com', name: 'Root', role: 'superadmin' }
    mockFindAdminUsers.mockResolvedValue({
      users: [{ id: 'u-1' }],
      page: 3,
      perPage: 1,
      total: 5,
      hasMore: true,
    })
  })

  it('exposes the server total and hasMore additively alongside data', async () => {
    const app = new Elysia().use(await loadUsersController())

    const response = await app.handle(new Request('http://localhost/api/admin/users?page=3&perPage=1'))
    expect(response.status).toBe(200)

    const body = (await response.json()) as ListBody
    expect(body.success).toBe(true)
    expect(body.data).toEqual([{ id: 'u-1' }])
    expect(body.pagination.page).toBe(3)
    expect(body.pagination.perPage).toBe(1)
    expect(body.pagination.total).toBe(5)
    expect(body.pagination.hasMore).toBe(true)
  })

  it('forwards the requested page window to the service', async () => {
    const app = new Elysia().use(await loadUsersController())

    await app.handle(new Request('http://localhost/api/admin/users?page=7&perPage=25'))

    expect(mockFindAdminUsers).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ page: 7, perPage: 25 })
    )
  })

  it('reports no-more-pages when the last window is not full', async () => {
    mockFindAdminUsers.mockResolvedValue({
      users: [],
      page: 4,
      perPage: 100,
      total: 301,
      hasMore: false,
    })
    const app = new Elysia().use(await loadUsersController())

    const response = await app.handle(new Request('http://localhost/api/admin/users?page=4'))
    const body = (await response.json()) as ListBody

    expect(body.pagination.hasMore).toBe(false)
    expect(body.pagination.total).toBe(301)
  })
})
