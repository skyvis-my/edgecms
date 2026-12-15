/**
 * GraphQL introspection/playground access must be tenant-bound.
 *
 * The old gate accepted ANY valid JWT or session, so a token minted for
 * tenant A (or any account) could introspect tenant B's schema. Access
 * now requires a super-admin, an editor+ global role on the global
 * mount, or an editor+ membership role in the tenant whose schema is
 * served (token tenant binding enforced when a bearer token is used).
 */
import { beforeEach, describe, expect, it, vi } from 'bun:test'
import type { Database } from '@/database/db'

const state = {
  jwtValid: false,
  jwtPayload: undefined as Record<string, unknown> | undefined,
  session: {} as Record<string, unknown>,
  membershipRole: undefined as string | undefined,
}

vi.mock('cloudflare:workers', () => ({ env: {} }))

vi.mock('@/auth/jwt', () => ({
  validateRequestJwt: vi.fn(async () => {
    if (!state.jwtValid) return { valid: false, code: 'JWT_INVALID', message: 'bad' }
    return { valid: true, payload: state.jwtPayload }
  }),
  parseAccessClaims: (payload: unknown) => payload,
}))

vi.mock('@/auth/rbac', () => ({
  resolveActorSessionDetails: vi.fn(async () => state.session),
}))

vi.mock('@/tenants/tenant-context', () => ({
  resolveRequestMembershipRole: vi.fn(async () => state.membershipRole),
}))

vi.mock('@/tenants/with-tenant-bindings', () => ({
  withTenantBindings: { use: () => ({}) },
}))

const { canAccessGraphQLIntrospection } = await import('../../graphql/graphql.controller')

const db = {} as Database
const bTenantCtx = { tenant: { id: 'tenant-b', slug: 'b' } } as never

function requestWithBearer(): Request {
  return new Request('http://localhost/api/graphql', {
    headers: { authorization: 'Bearer token-b' },
  })
}

describe('canAccessGraphQLIntrospection', () => {
  beforeEach(() => {
    state.jwtValid = false
    state.jwtPayload = undefined
    state.session = {}
    state.membershipRole = undefined
  })

  it('denies a tenant-A bearer token on tenant B', async () => {
    state.jwtValid = true
    state.jwtPayload = { sub: 'u1', tid: 'tenant-a', trl: 'owner', role: 'viewer' }
    state.membershipRole = 'owner' // membership lookup would find none for B; token binding denies first
    const allowed = await canAccessGraphQLIntrospection(requestWithBearer(), db, 'tenant-b', bTenantCtx)
    expect(allowed).toBe(false)
  })

  it('denies a tenant viewer member', async () => {
    state.session = { actorId: 'u1', actorRole: 'viewer', actorEmail: 'v@b.test' }
    state.membershipRole = 'viewer'
    const allowed = await canAccessGraphQLIntrospection(
      new Request('http://localhost/api/graphql'),
      db,
      'tenant-b',
      bTenantCtx
    )
    expect(allowed).toBe(false)
  })

  it('allows a tenant editor member', async () => {
    state.session = { actorId: 'u1', actorRole: 'viewer', actorEmail: 'e@b.test' }
    state.membershipRole = 'editor'
    const allowed = await canAccessGraphQLIntrospection(
      new Request('http://localhost/api/graphql'),
      db,
      'tenant-b',
      bTenantCtx
    )
    expect(allowed).toBe(true)
  })

  it('allows a tenant editor bearer token bound to that tenant', async () => {
    state.jwtValid = true
    state.jwtPayload = { sub: 'u1', tid: 'tenant-b', trl: 'editor', role: 'viewer' }
    state.membershipRole = undefined
    const allowed = await canAccessGraphQLIntrospection(requestWithBearer(), db, 'tenant-b', bTenantCtx)
    expect(allowed).toBe(true)
  })

  it('denies a global viewer on the global mount and allows a global admin', async () => {
    state.session = { actorId: 'u1', actorRole: 'viewer' }
    expect(
      await canAccessGraphQLIntrospection(new Request('http://localhost/api/graphql'), db, 'global', undefined)
    ).toBe(false)
    state.session = { actorId: 'u1', actorRole: 'admin' }
    expect(
      await canAccessGraphQLIntrospection(new Request('http://localhost/api/graphql'), db, 'global', undefined)
    ).toBe(true)
  })

  it('allows super-admin claim holders on any tenant', async () => {
    state.jwtValid = true
    state.jwtPayload = { sub: 'root', sa: 1, role: 'super_admin' }
    const allowed = await canAccessGraphQLIntrospection(requestWithBearer(), db, 'tenant-b', bTenantCtx)
    expect(allowed).toBe(true)
  })

  it('denies anonymous requests', async () => {
    const allowed = await canAccessGraphQLIntrospection(
      new Request('http://localhost/api/graphql'),
      db,
      'tenant-b',
      bTenantCtx
    )
    expect(allowed).toBe(false)
  })
})
