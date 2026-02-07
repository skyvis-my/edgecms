import { beforeEach, describe, expect, it, vi } from 'bun:test'

const mockCreateAuth = vi.fn()
const firstUserQuery = vi.fn()
const userRoleQuery = vi.fn()
const tenantRoleQuery = vi.fn()
const mockEnv = {
  DB: {
    prepare: vi.fn((sql: string) => {
      if (sql.includes('FROM tenant_users')) {
        return {
          bind: vi.fn(() => ({
            first: tenantRoleQuery,
          })),
        }
      }
      if (sql.includes('SELECT role FROM user')) {
        return {
          bind: vi.fn(() => ({
            first: userRoleQuery,
          })),
        }
      }
      return {
        first: firstUserQuery,
      }
    }),
  } as unknown as D1Database,
  BETTER_AUTH_SECRET: 'test-secret-at-least-32-characters',
}

vi.mock('cloudflare:workers', () => ({
  env: mockEnv,
}))

vi.mock('../../auth/auth', () => ({
  createAuth: mockCreateAuth,
}))

describe('resolveActorFromSession', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    firstUserQuery.mockResolvedValue(null)
    userRoleQuery.mockResolvedValue(null)
    tenantRoleQuery.mockResolvedValue(null)
  })

  it('returns empty actor when no valid session exists', async () => {
    mockCreateAuth.mockReturnValue({
      api: { getSession: vi.fn(async () => null) },
    })
    const { resolveActorFromSession } = await import(`../../auth/rbac?case=${Date.now()}`)

    const actor = await resolveActorFromSession(
      new Request('http://localhost/api/admin/collections')
    )

    expect(actor).toEqual({})
  })

  it('uses role from session when available', async () => {
    mockCreateAuth.mockReturnValue({
      api: {
        getSession: vi.fn(async () => ({
          user: { id: 'u-1', email: 'first@example.com', role: 'editor' },
        })),
      },
    })
    const { resolveActorFromSession } = await import(`../../auth/rbac?case=${Date.now()}`)

    const actor = await resolveActorFromSession(
      new Request('http://localhost/api/admin/collections')
    )

    expect(actor).toEqual({ actorId: 'u-1', actorRole: 'editor' })
  })

  it('promotes first registered user to admin when session role is missing', async () => {
    firstUserQuery.mockResolvedValue({ id: 'u-first' })
    mockCreateAuth.mockReturnValue({
      api: {
        getSession: vi.fn(async () => ({
          user: { id: 'u-first', email: 'first@example.com' },
        })),
      },
    })
    const { resolveActorFromSession } = await import(`../../auth/rbac?case=${Date.now()}`)

    const actor = await resolveActorFromSession(
      new Request('http://localhost/api/admin/collections')
    )

    expect(actor).toEqual({ actorId: 'u-first', actorRole: 'admin' })
  })

  it('uses persisted global user role when session role is missing', async () => {
    userRoleQuery.mockResolvedValue({ role: 'editor' })
    mockCreateAuth.mockReturnValue({
      api: {
        getSession: vi.fn(async () => ({
          user: { id: 'u-2', email: 'editor@example.com' },
        })),
      },
    })
    const { resolveActorFromSession } = await import(`../../auth/rbac?case=${Date.now()}`)

    const actor = await resolveActorFromSession(
      new Request('http://localhost/api/admin/collections')
    )

    expect(actor).toEqual({ actorId: 'u-2', actorRole: 'editor' })
  })

  it('resolves tenant role by actor and tenant slug', async () => {
    tenantRoleQuery.mockResolvedValue({ role: 'admin' })
    const { resolveTenantRoleForActor } = await import(`../../auth/rbac?case=${Date.now()}`)

    const role = await resolveTenantRoleForActor(mockEnv.DB, 'u-1', 'acme')

    expect(role).toBe('admin')
  })

  it('allows mutation for tenant admin roles', async () => {
    const { canMutateTenantRole } = await import(`../../auth/rbac?case=${Date.now()}`)

    expect(canMutateTenantRole('owner')).toBe(true)
    expect(canMutateTenantRole('admin')).toBe(true)
    expect(canMutateTenantRole('editor')).toBe(true)
    expect(canMutateTenantRole('member')).toBe(true)
    expect(canMutateTenantRole('viewer')).toBe(false)
    expect(canMutateTenantRole(undefined)).toBe(false)
  })
})
