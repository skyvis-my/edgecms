/**
 * Regression tests: CASL ability memoization.
 *
 * createAuthorizationAbility runs on every authorized request; it is cached
 * on exactly the inputs the builder reads (super-admin flags, actorRole,
 * tenantRole, custom permission rows). actorId must not bust the cache, and
 * changed roles/permissions must never observe a stale ability.
 */

import { describe, expect, it } from 'bun:test'
import {
  authorizeApiRequest,
  createAuthorizationAbility,
  type AuthorizationPrincipal,
} from '../../auth/authorization'

describe('createAuthorizationAbility memoization', () => {
  it('returns the identical ability for the same role tuple', () => {
    const a = createAuthorizationAbility({ actorId: 'u1', tenantRole: 'editor' })
    const b = createAuthorizationAbility({ actorId: 'u2', tenantRole: 'editor' })

    expect(b).toBe(a)
    expect(b.can('mutate', 'TenantAdminApi')).toBe(true)
  })

  it('builds a distinct ability when the tenant role changes', () => {
    const editor = createAuthorizationAbility({ tenantRole: 'editor' })
    const member = createAuthorizationAbility({ tenantRole: 'member' })

    expect(member).not.toBe(editor)
    expect(editor.can('mutate', 'TenantAdminApi')).toBe(true)
    expect(member.can('mutate', 'TenantAdminApi')).toBe(false)
    expect(member.can('read', 'TenantAdminApi')).toBe(true)
  })

  it('reflects role changes on a mutated principal object (key computed per call)', () => {
    const principal: AuthorizationPrincipal = { tenantRole: 'member' }
    const before = createAuthorizationAbility(principal)
    expect(before.can('mutate', 'TenantAdminApi')).toBe(false)

    principal.tenantRole = 'owner'
    const after = createAuthorizationAbility(principal)
    expect(after).not.toBe(before)
    expect(after.can('mutate', 'TenantAdminApi')).toBe(true)
  })

  it('memoizes custom permission grants by their rows', () => {
    const perms = [{ subject: 'entry:*', action: 'read' }]
    const a = createAuthorizationAbility({ tenantRole: 'viewer' as never }, perms)
    const b = createAuthorizationAbility({ tenantRole: 'viewer' as never }, [...perms])

    expect(b).toBe(a)
    expect(a.can('read', 'entry')).toBe(true)
  })

  it('does not let a conditions-bearing row grant through the cache', () => {
    const ability = createAuthorizationAbility({ tenantRole: 'viewer' as never }, [
      { subject: 'entry:*', action: 'read', conditions: '{"ownerId":"u1"}' },
    ])

    expect(ability.can('read', 'entry')).toBe(false)
  })

  it('keeps super-admin manage-all regardless of cached role abilities', () => {
    const editor = createAuthorizationAbility({ tenantRole: 'editor' })
    const superAdmin = createAuthorizationAbility({ isSuperAdmin: true, tenantRole: 'editor' })

    expect(superAdmin).not.toBe(editor)
    expect(superAdmin.can('manage', 'all')).toBe(true)
    expect(superAdmin.can('mutate', 'GlobalAdminApi')).toBe(true)
  })

  it('authorizeApiRequest outcomes are unchanged through the cache', () => {
    const member = { actorId: 'u1', tenantRole: 'member' as const }
    const denied = authorizeApiRequest({
      pathname: '/api/tenants/acme/api/admin/entries',
      method: 'POST',
      principal: member,
    })
    expect(denied.allowed).toBe(false)

    const allowed = authorizeApiRequest({
      pathname: '/api/tenants/acme/api/admin/entries',
      method: 'GET',
      principal: member,
    })
    expect(allowed.allowed).toBe(true)
  })
})
