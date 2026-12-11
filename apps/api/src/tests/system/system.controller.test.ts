/**
 * Regression tests: system controller tenant scoping (W5-28).
 *
 * The defects: `/stats` had no `auth: true` and passed `tenantCtx?.tenant.id`
 * straight through, so an unscoped authenticated caller received the
 * cross-tenant aggregate (`undefined` = no predicate). `/sweep-schedules`
 * had no role gate and no tenant scope, so any admin-API caller could
 * claim/notify/cancel every tenant's schedule intents.
 *
 * These tests spy on `systemService` (the SQL layer is exercised by the
 * repository/service suites) and pin the scope argument each route passes.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { Elysia, status } from 'elysia'

type MockUser = { id: string; role?: string; email?: string; emailVerified?: boolean }

let mockAuthUser: MockUser | undefined
let mockTenantContext: { tenant: { id: string } } | undefined
const mockWorkerEnv: Record<string, unknown> = {
  SUPER_ADMIN_EMAILS: 'boss@example.com',
  PUBLISH_SCHEDULER: {},
}
const fakeDb = {} as never

vi.mock('cloudflare:workers', () => ({
  env: mockWorkerEnv,
}))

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
    db: fakeDb,
    kv: {},
    r2: {},
  })),
}))

const { systemController } = await import(`../../system/system.controller?bypass=${Date.now()}`)
const { systemService } = await import('../../system/system.service')

const statsResult = { collections: 1, entries: 2, publishedEntries: 3 }
const sweepResult = { claimed: 0, notified: 0, cancelled: 0, stale: 0, failed: 0 }

function spyStats() {
  return vi.spyOn(systemService, 'getStats').mockResolvedValue(statsResult)
}

function spyDashboard() {
  return vi
    .spyOn(systemService, 'getDashboardSummary')
    .mockResolvedValue({
      stats: statsResult,
      webhooks: { total: 0, enabled: 0, failed: 0, pending: 0, delivered: 0 } as never,
      assets: {} as never,
    })
}

function spySweep() {
  return vi.spyOn(systemService, 'sweepSchedules').mockResolvedValue(sweepResult)
}

describe('system controller tenant scoping', () => {
  beforeEach(() => {
    mockAuthUser = undefined
    mockTenantContext = undefined
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('rejects anonymous GET /stats with 401', async () => {
    const getStats = spyStats()
    const response = await systemController.handle(
      new Request('http://localhost/api/admin/system/stats')
    )
    expect(response.status).toBe(401)
    expect(getStats).not.toHaveBeenCalled()
  })

  it('scopes unscoped non-super-admin stats to the global partition', async () => {
    const getStats = spyStats()
    mockAuthUser = { id: 'u1', role: 'editor' }
    const response = await systemController.handle(
      new Request('http://localhost/api/admin/system/stats')
    )
    expect(response.status).toBe(200)
    expect(getStats).toHaveBeenCalledWith(fakeDb, 'global')
  })

  it('scopes tenant-mounted stats to the tenant', async () => {
    const getStats = spyStats()
    mockAuthUser = { id: 'u1', role: 'viewer' }
    mockTenantContext = { tenant: { id: 'tenant-acme' } }
    const response = await systemController.handle(
      new Request('http://localhost/api/admin/system/stats')
    )
    expect(response.status).toBe(200)
    expect(getStats).toHaveBeenCalledWith(fakeDb, 'tenant-acme')
  })

  it('allows a super-admin caller the unscoped aggregate', async () => {
    const getStats = spyStats()
    mockAuthUser = { id: 'root', role: 'superadmin' }
    const response = await systemController.handle(
      new Request('http://localhost/api/admin/system/stats')
    )
    expect(response.status).toBe(200)
    expect(getStats).toHaveBeenCalledWith(fakeDb, undefined)
  })

  it('allows a verified listed-email super-admin the unscoped aggregate', async () => {
    const getStats = spyStats()
    mockAuthUser = { id: 'boss', role: 'viewer', email: 'boss@example.com', emailVerified: true }
    const response = await systemController.handle(
      new Request('http://localhost/api/admin/system/stats')
    )
    expect(response.status).toBe(200)
    expect(getStats).toHaveBeenCalledWith(fakeDb, undefined)
  })

  it('does not grant the aggregate to an unverified listed email', async () => {
    const getStats = spyStats()
    mockAuthUser = { id: 'boss', role: 'viewer', email: 'boss@example.com', emailVerified: false }
    const response = await systemController.handle(
      new Request('http://localhost/api/admin/system/stats')
    )
    expect(response.status).toBe(200)
    expect(getStats).toHaveBeenCalledWith(fakeDb, 'global')
  })

  it('scopes dashboard with the same resolver', async () => {
    const getDashboardSummary = spyDashboard()
    mockAuthUser = { id: 'u1', role: 'editor' }
    const response = await systemController.handle(
      new Request('http://localhost/api/admin/system/dashboard')
    )
    expect(response.status).toBe(200)
    expect(getDashboardSummary).toHaveBeenCalledWith(fakeDb, 'global')
  })

  it('forbids non-admin sweep callers', async () => {
    const sweepSchedules = spySweep()
    mockAuthUser = { id: 'u1', role: 'editor' }
    mockTenantContext = { tenant: { id: 'tenant-acme' } }
    const payload = JSON.stringify({})
    const response = await systemController.handle(
      new Request('http://localhost/api/admin/system/sweep-schedules', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': String(payload.length) },
        body: payload,
      })
    )
    expect(response.status).toBe(403)
    expect(sweepSchedules).not.toHaveBeenCalled()
  })

  it('scopes an admin tenant sweep to that tenant', async () => {
    const sweepSchedules = spySweep()
    mockAuthUser = { id: 'u1', role: 'admin' }
    mockTenantContext = { tenant: { id: 'tenant-acme' } }
    const payload = JSON.stringify({})
    const response = await systemController.handle(
      new Request('http://localhost/api/admin/system/sweep-schedules', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': String(payload.length) },
        body: payload,
      })
    )
    expect(response.status).toBe(200)
    expect(sweepSchedules).toHaveBeenCalledWith(fakeDb, mockWorkerEnv, {
      tenantScope: 'tenant-acme',
    })
  })

  it('scopes an unscoped admin sweep to the global partition', async () => {
    const sweepSchedules = spySweep()
    mockAuthUser = { id: 'u1', role: 'admin' }
    const payload = JSON.stringify({})
    const response = await systemController.handle(
      new Request('http://localhost/api/admin/system/sweep-schedules', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': String(payload.length) },
        body: payload,
      })
    )
    expect(response.status).toBe(200)
    expect(sweepSchedules).toHaveBeenCalledWith(fakeDb, mockWorkerEnv, {
      tenantScope: 'global',
    })
  })
})
