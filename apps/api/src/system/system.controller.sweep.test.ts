/**
 * Regression tests: POST /api/admin/system/sweep-schedules authorization.
 *
 * - Non-admin authenticated users are rejected (403) and never sweep.
 * - Tenant admins sweep only their own tenant's intents.
 * - Global admins without tenant context are scoped to 'global'.
 * - Super-admins (role or configured email) may sweep all tenants.
 */

import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia } from 'elysia'

const mockDb = {}
const mockKv = {} as KVNamespace
const mockSweepSchedules = vi.fn()
let mockAuthUser:
  { id: string; role?: string; email?: string; emailVerified?: boolean } | undefined
let mockTenantContext: { tenant: { id: string } } | undefined
const mockWorkerEnv: Record<string, unknown> = {
  PUBLISH_SCHEDULER: {},
  SUPER_ADMIN_EMAILS: 'boss@example.com',
}

vi.mock('cloudflare:workers', () => ({
  env: mockWorkerEnv,
}))

vi.mock('@/auth/auth.middleware', () => ({
  betterAuthPlugin: new Elysia().macro({
    auth: {
      derive() {
        return { user: mockAuthUser }
      },
    },
  }),
}))

vi.mock('@/tenants/tenant-context', () => ({
  resolveRequestMembershipRole: async () => undefined,
  hasTenantContext: (ctx: unknown) => {
    if (!mockTenantContext || typeof ctx !== 'object' || ctx === null) return false
    Object.assign(ctx as Record<string, unknown>, { tenant: mockTenantContext })
    return true
  },
  getTenantContext: (ctx: { tenant: unknown }) => ctx.tenant,
  resolveTenantBindings: () => ({ db: mockDb, kv: mockKv, r2: {} as R2Bucket }),
}))

vi.mock('./system.service', () => ({
  systemService: {
    sweepSchedules: mockSweepSchedules,
    getStats: vi.fn(),
    getDashboardSummary: vi.fn(),
  },
}))

const { systemController } = await import(`./system.controller`)

const SWEEP_RESULT = { claimed: 0, notified: 0, cancelled: 0, stale: 0, failed: 0 }

describe('systemController sweep-schedules authorization', () => {
  const app = new Elysia().use(systemController)

  beforeEach(() => {
    vi.clearAllMocks()
    mockSweepSchedules.mockResolvedValue(SWEEP_RESULT)
    mockAuthUser = { id: 'u1', role: 'viewer', email: 'viewer@example.com' }
    mockTenantContext = undefined
    mockWorkerEnv.PUBLISH_SCHEDULER = {}
  })

  function sweepRequest() {
    return app.handle(
      new Request('http://localhost/api/admin/system/sweep-schedules', { method: 'POST' })
    )
  }

  it('rejects non-admin users with 403 and does not sweep', async () => {
    const response = await sweepRequest()
    expect(response.status).toBe(403)
    expect(mockSweepSchedules).not.toHaveBeenCalled()
  })

  it('rejects unauthenticated callers', async () => {
    mockAuthUser = undefined
    const response = await sweepRequest()
    expect(response.status).toBe(403)
    expect(mockSweepSchedules).not.toHaveBeenCalled()
  })

  it('scopes tenant admins to their own tenant intents', async () => {
    mockAuthUser = { id: 'u1', role: 'admin', email: 'admin@acme.com' }
    mockTenantContext = { tenant: { id: 'tenant-acme' } }

    const response = await sweepRequest()

    expect(response.status).toBe(200)
    expect(mockSweepSchedules).toHaveBeenCalledWith(mockDb, mockWorkerEnv, {
      tenantScope: 'tenant-acme',
    })
  })

  it('scopes global admins without tenant context to the global partition', async () => {
    mockAuthUser = { id: 'u1', role: 'admin', email: 'admin@example.com' }

    const response = await sweepRequest()

    expect(response.status).toBe(200)
    expect(mockSweepSchedules).toHaveBeenCalledWith(mockDb, mockWorkerEnv, {
      tenantScope: 'global',
    })
  })

  it('allows super-admin role to sweep all tenants', async () => {
    mockAuthUser = { id: 'u1', role: 'superadmin', email: 'root@example.com' }

    const response = await sweepRequest()

    expect(response.status).toBe(200)
    expect(mockSweepSchedules).toHaveBeenCalledWith(mockDb, mockWorkerEnv, {
      tenantScope: undefined,
    })
  })

  // r6-e-f-superadmin-email: sweeping every tenant is a cross-tenant operation,
  // so the configured email must also be a verified one.
  it('allows verified configured super-admin email to sweep all tenants', async () => {
    mockAuthUser = {
      id: 'u1',
      role: 'viewer',
      email: 'boss@example.com',
      emailVerified: true,
    }

    const response = await sweepRequest()

    expect(response.status).toBe(200)
    expect(mockSweepSchedules).toHaveBeenCalledWith(mockDb, mockWorkerEnv, {
      tenantScope: undefined,
    })
  })

  it('returns 500 when the scheduler binding is unavailable', async () => {
    mockAuthUser = { id: 'u1', role: 'admin' }
    mockWorkerEnv.PUBLISH_SCHEDULER = undefined

    const response = await sweepRequest()

    expect(response.status).toBe(500)
    expect(mockSweepSchedules).not.toHaveBeenCalled()
  })
})