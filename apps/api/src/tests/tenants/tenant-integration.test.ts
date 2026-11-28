import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'
import type { TenantContext } from '../../tenants/tenant-context'

vi.mock('../../tenants/tenants.repository', () => ({
  tenantsRepository: {
    findTenantUser: vi.fn(),
  },
}))

const { hasTenantContext, resolveTenantBindings, verifyTenantMembership } = await import(
  `../../tenants/tenant-context?bypass=${Date.now()}`
)

import { tenantsRepository } from '../../tenants/tenants.repository'

const mockRepo = tenantsRepository as unknown as {
  findTenantUser: ReturnType<typeof vi.fn>
}

describe('resolveTenantBindings', () => {
  const mockD1 = {} as D1Database
  const mockKV = {} as KVNamespace
  const mockR2 = {} as R2Bucket
  const mockEnv = { DB: mockD1, CACHE: mockKV, MEDIA: mockR2 }

  it('falls back to static env bindings when no tenant context', () => {
    const bindings = resolveTenantBindings(undefined, mockEnv)

    expect(bindings.db).toBeDefined()
    expect(bindings.kv).toBe(mockKV)
    expect(bindings.r2).toBe(mockR2)
  })

  it('resolves bindings with tenant context present (shared infrastructure)', () => {
    const tenantContext: TenantContext = {
      tenant: {
        id: 'tenant-1',
        slug: 'acme-corp',
        name: 'Acme Corp',
        status: 'active',
        mediaUploadMaxBytes: 5 * 1024 * 1024,
        mediaUploadMaxDimension: 2048,
        mediaAllowedMimeTypes: ['image/*'],
      },
      resources: {
        mode: 'shared',
      },
    }

    const bindings = resolveTenantBindings(tenantContext, mockEnv)

    expect(bindings.db).toBeDefined()
    expect(bindings.kv).toBe(mockKV)
    expect(bindings.r2).toBe(mockR2)
  })

  it('resolves bindings with tenant context that uses shared mode', () => {
    const tenantContext: TenantContext = {
      tenant: {
        id: 'tenant-2',
        slug: 'beta-co',
        name: 'Beta Co',
        status: 'active',
        mediaUploadMaxBytes: 5 * 1024 * 1024,
        mediaUploadMaxDimension: 2048,
        mediaAllowedMimeTypes: ['image/*'],
      },
      resources: { mode: 'shared' },
    }

    const bindings = resolveTenantBindings(tenantContext, mockEnv)

    expect(bindings.db).toBeDefined()
    expect(bindings.kv).toBe(mockKV)
    expect(bindings.r2).toBe(mockR2)
  })

  it('returns all three binding types (db, kv, r2)', () => {
    const bindings = resolveTenantBindings(undefined, mockEnv)

    expect(bindings).toHaveProperty('db')
    expect(bindings).toHaveProperty('kv')
    expect(bindings).toHaveProperty('r2')
  })
})

describe('hasTenantContext', () => {
  it('returns true when tenant context is present', () => {
    const ctx = {
      tenant: {
        tenant: {
          id: 'tenant-1',
          slug: 'acme-corp',
          name: 'Acme Corp',
          status: 'active',
        },
        resources: { mode: 'shared' },
      },
    }

    expect(hasTenantContext(ctx)).toBe(true)
  })

  it('returns false when no tenant property', () => {
    const ctx = {}
    expect(hasTenantContext(ctx)).toBe(false)
  })

  it('returns false when tenant is null', () => {
    const ctx = { tenant: null }
    expect(hasTenantContext(ctx)).toBe(false)
  })

  it('returns false when tenant is undefined', () => {
    const ctx = { tenant: undefined }
    expect(hasTenantContext(ctx)).toBe(false)
  })

  it('returns false when tenant has wrong shape (no resources object)', () => {
    const ctx = {
      tenant: {
        tenant: { id: 'test' },
      },
    }
    expect(hasTenantContext(ctx)).toBe(false)
  })

  it('returns false when tenant has wrong shape (no inner tenant)', () => {
    const ctx = {
      tenant: {
        resources: { mode: 'shared' },
      },
    }
    expect(hasTenantContext(ctx)).toBe(false)
  })

  it('returns false for non-object context', () => {
    expect(hasTenantContext(null)).toBe(false)
    expect(hasTenantContext(undefined)).toBe(false)
    expect(hasTenantContext('string')).toBe(false)
    expect(hasTenantContext(42)).toBe(false)
  })
})

describe('verifyTenantMembership', () => {
  const db = {} as Database

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns the role when user is a member of the tenant', async () => {
    mockRepo.findTenantUser.mockResolvedValue({
      tenantId: 'tenant-1',
      userId: 'user-1',
      role: 'admin',
      createdAt: '2026-01-01T00:00:00.000Z',
    })

    const role = await verifyTenantMembership(db, 'user-1', 'tenant-1')

    expect(role).toBe('admin')
    expect(mockRepo.findTenantUser).toHaveBeenCalledWith(db, 'tenant-1', 'user-1')
  })

  it('returns null when user is not a member', async () => {
    mockRepo.findTenantUser.mockResolvedValue(undefined)

    const role = await verifyTenantMembership(db, 'user-1', 'tenant-1')

    expect(role).toBeNull()
    expect(mockRepo.findTenantUser).toHaveBeenCalledWith(db, 'tenant-1', 'user-1')
  })

  it('returns different roles correctly (owner)', async () => {
    mockRepo.findTenantUser.mockResolvedValue({
      tenantId: 'tenant-1',
      userId: 'user-1',
      role: 'owner',
      createdAt: '2026-01-01T00:00:00.000Z',
    })

    const role = await verifyTenantMembership(db, 'user-1', 'tenant-1')
    expect(role).toBe('owner')
  })

  it('returns different roles correctly (member)', async () => {
    mockRepo.findTenantUser.mockResolvedValue({
      tenantId: 'tenant-1',
      userId: 'user-1',
      role: 'member',
      createdAt: '2026-01-01T00:00:00.000Z',
    })

    const role = await verifyTenantMembership(db, 'user-1', 'tenant-1')
    expect(role).toBe('member')
  })

  it('passes correct parameters to repository', async () => {
    mockRepo.findTenantUser.mockResolvedValue(undefined)

    await verifyTenantMembership(db, 'specific-user', 'specific-tenant')

    expect(mockRepo.findTenantUser).toHaveBeenCalledWith(db, 'specific-tenant', 'specific-user')
  })
})

describe('Controller binding resolution pattern', () => {

  const mockD1 = {} as D1Database
  const mockKV = {} as KVNamespace
  const mockR2 = {} as R2Bucket
  const mockEnv = { DB: mockD1, CACHE: mockKV, MEDIA: mockR2 }

  it('resolves correctly for non-tenant route (no tenant context)', () => {
    const ctx = { params: {}, query: {} }

    const tenantCtx = hasTenantContext(ctx) ? (ctx as unknown as { tenant: TenantContext }).tenant : undefined
    const bindings = resolveTenantBindings(tenantCtx, mockEnv)

    expect(bindings.db).toBeDefined()
    expect(bindings.kv).toBe(mockKV)
    expect(bindings.r2).toBe(mockR2)
  })

  it('resolves correctly for tenant-scoped route (with tenant context)', () => {
    const ctx = {
      params: { tenantSlug: 'acme-corp' },
      query: {},
      tenant: {
        tenant: {
          id: 'tenant-1',
          slug: 'acme-corp',
          name: 'Acme Corp',
          status: 'active',
        },
        resources: {
          mode: 'shared',
        },
      },
    }

    const tenantCtx = hasTenantContext(ctx) ? ctx.tenant : undefined
    const bindings = resolveTenantBindings(tenantCtx, mockEnv)

    expect(bindings.db).toBeDefined()
    expect(bindings.kv).toBe(mockKV)
    expect(bindings.r2).toBe(mockR2)
  })

  it('handles tenant context where middleware sets tenant to undefined', () => {
    const ctx: {
      params: Record<string, string>
      query: Record<string, string>
      tenant?: TenantContext
    } = {
      params: {},
      query: {},
      tenant: undefined,
    }

    expect(hasTenantContext(ctx)).toBe(false)

    const tenantCtx = hasTenantContext(ctx) ? ctx.tenant : undefined
    const bindings = resolveTenantBindings(tenantCtx, mockEnv)

    expect(bindings.db).toBeDefined()
    expect(bindings.kv).toBe(mockKV)
  })
})

describe('Membership verification integration', () => {
  const db = {} as Database

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('authorized user can proceed with tenant-scoped operations', async () => {
    mockRepo.findTenantUser.mockResolvedValue({
      tenantId: 'tenant-1',
      userId: 'user-1',
      role: 'admin',
      createdAt: '2026-01-01T00:00:00.000Z',
    })

    const role = await verifyTenantMembership(db, 'user-1', 'tenant-1')
    expect(role).not.toBeNull()
    expect(role).toBe('admin')
  })

  it('unauthorized user is rejected from tenant-scoped operations', async () => {
    mockRepo.findTenantUser.mockResolvedValue(undefined)

    const role = await verifyTenantMembership(db, 'unauthorized-user', 'tenant-1')
    expect(role).toBeNull()
  })

  it('membership check with correct tenant and user IDs', async () => {
    mockRepo.findTenantUser.mockResolvedValue(undefined)

    const tenantContext: TenantContext = {
      tenant: {
        id: 'tenant-abc',
        slug: 'my-tenant',
        name: 'My Tenant',
        status: 'active',
        mediaUploadMaxBytes: 5 * 1024 * 1024,
        mediaUploadMaxDimension: 2048,
        mediaAllowedMimeTypes: ['image/*'],
      },
      resources: { mode: 'shared' },
    }

    const userId = 'user-xyz'
    const role = await verifyTenantMembership(db, userId, tenantContext.tenant.id)

    expect(mockRepo.findTenantUser).toHaveBeenCalledWith(db, 'tenant-abc', 'user-xyz')
    expect(role).toBeNull()
  })
})
