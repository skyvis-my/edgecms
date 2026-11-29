import { describe, expect, it } from 'bun:test'
import {
  authorizeApiRequest,
  requiresAuthorizationCheck,
} from './authorization'

describe('authorization: GraphQL exemption removal (regression)', () => {
  it('requires authorization for admin-shaped GraphQL mutation paths', () => {
    expect(requiresAuthorizationCheck('/api/admin/graphql', 'POST')).toBe(true)
    expect(requiresAuthorizationCheck('/api/tenants/acme/api/admin/graphql', 'POST')).toBe(true)

    const anonymous = authorizeApiRequest({
      pathname: '/api/admin/graphql',
      method: 'POST',
      principal: {},
    })
    expect(anonymous).toMatchObject({ allowed: false, status: 401, code: 'UNAUTHORIZED' })

    const viewer = authorizeApiRequest({
      pathname: '/api/admin/graphql',
      method: 'POST',
      principal: { actorId: 'u1', actorRole: 'viewer' },
    })
    expect(viewer).toMatchObject({ allowed: false, status: 403, code: 'FORBIDDEN' })

    const editor = authorizeApiRequest({
      pathname: '/api/admin/graphql',
      method: 'POST',
      principal: { actorId: 'u1', actorRole: 'editor' },
    })
    expect(editor).toEqual({ allowed: true })
  })

  it('requires tenant admin role for tenant admin GraphQL mutation paths', () => {
    const anonymous = authorizeApiRequest({
      pathname: '/api/tenants/acme/api/admin/graphql',
      method: 'POST',
      principal: {},
    })
    expect(anonymous).toMatchObject({ allowed: false, status: 401 })

    const member = authorizeApiRequest({
      pathname: '/api/tenants/acme/api/admin/graphql',
      method: 'POST',
      principal: { actorId: 'u1', tenantRole: 'member' },
    })
    expect(member).toMatchObject({ allowed: false, status: 403 })

    const tenantEditor = authorizeApiRequest({
      pathname: '/api/tenants/acme/api/admin/graphql',
      method: 'POST',
      principal: { actorId: 'u1', tenantRole: 'editor' },
    })
    expect(tenantEditor).toEqual({ allowed: true })
  })

  it('keeps the public GraphQL delivery endpoints readable without auth', () => {
    for (const pathname of ['/api/graphql', '/api/tenants/acme/api/graphql']) {
      for (const method of ['GET', 'POST']) {
        expect(
          authorizeApiRequest({ pathname, method, principal: {} })
        ).toEqual({ allowed: true })
      }
    }
  })

  it('does not exempt graphql-suffixed paths outside the public delivery routes', () => {
    expect(requiresAuthorizationCheck('/api/tenants/acme/graphql', 'POST')).toBe(true)
    expect(requiresAuthorizationCheck('/api/admin/graphql/extra', 'POST')).toBe(true)
  })
})

describe('authorization: /api/mcp controller-owned auth (regression)', () => {
  it('leaves /api/mcp to the controller auth + role gate so API-key flows work', () => {
    // The plugin's JWT/session pre-check would 401 the documented
    // X-EdgeCMS-API-Key flow before mcp.controller runs; MCP authorization
    // is enforced by resolveMcpAuth + the mcp-server role gate instead.
    expect(requiresAuthorizationCheck('/api/mcp', 'POST')).toBe(false)
    expect(requiresAuthorizationCheck('/api/mcp', 'GET')).toBe(false)
  })
})