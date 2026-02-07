import { describe, expect, it } from 'bun:test'
import {
  buildTenantAdminUrl,
  buildTenantRedirectUrl,
  requireActiveTenantSlug,
} from './tenant-route'

describe('requireActiveTenantSlug', () => {
  it('returns tenant slug when available', () => {
    localStorage.setItem('edgecms:active-tenant', 'acme')
    expect(requireActiveTenantSlug('/collections')).toBe('acme')
  })

  it('resolves tenant slug from URL query when active tenant is missing', () => {
    localStorage.removeItem('edgecms:active-tenant')

    const slug = requireActiveTenantSlug('http://localhost:5173/collections?tenant=acme')

    expect(slug).toBe('acme')
    expect(localStorage.getItem('edgecms:active-tenant')).toBe('acme')
  })

  it('resolves tenant slug from /admin/tenants/:slug path when active tenant is missing', () => {
    localStorage.removeItem('edgecms:active-tenant')

    const slug = requireActiveTenantSlug('http://localhost:5173/admin/tenants/acme')

    expect(slug).toBe('acme')
    expect(localStorage.getItem('edgecms:active-tenant')).toBe('acme')
  })

  it('throws redirect to tenant management when tenant is missing', () => {
    localStorage.removeItem('edgecms:active-tenant')

    try {
      requireActiveTenantSlug('/collections')
      expect.unreachable('expected requireActiveTenantSlug to throw redirect response')
    } catch (error) {
      expect(error).toBeInstanceOf(Response)
      expect((error as Response).status).toBe(307)
    }
  })
})

describe('buildTenantRedirectUrl', () => {
  it('adds tenant query to URL path', () => {
    expect(buildTenantRedirectUrl('/collections', 'acme')).toBe('/collections?tenant=acme')
  })

  it('preserves existing query parameters while setting tenant', () => {
    expect(buildTenantRedirectUrl('/collections?page=2', 'acme')).toBe(
      '/collections?page=2&tenant=acme'
    )
  })
})

describe('buildTenantAdminUrl', () => {
  it('builds tenant management detail URL', () => {
    expect(buildTenantAdminUrl('acme')).toBe('/admin/tenants/acme')
  })
})
