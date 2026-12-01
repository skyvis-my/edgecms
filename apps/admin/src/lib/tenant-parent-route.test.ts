import { describe, expect, it } from 'bun:test'
import { Route as TenantParentRoute } from '@/routes/_authenticated/tenants/$tenantSlug'
import { Route as TenantSplatRoute } from '@/routes/_authenticated/tenants/$tenantSlug/$'

describe('tenant parent route redirect behavior', () => {
  it('does not redirect when navigating to a tenant child route', () => {
    const beforeLoad = TenantParentRoute.options.beforeLoad
    if (!beforeLoad) {
      expect.unreachable('tenant parent route beforeLoad must be defined')
    }

    expect(() =>
      beforeLoad({
        params: { tenantSlug: 'acme' },
        location: { pathname: '/tenants/acme/collections' },
      } as never)
    ).not.toThrow()
  })

  it('redirects to collections when opening tenant root route', () => {
    const beforeLoad = TenantParentRoute.options.beforeLoad
    if (!beforeLoad) {
      expect.unreachable('tenant parent route beforeLoad must be defined')
    }

    expect(() =>
      beforeLoad({
        params: { tenantSlug: 'acme' },
        location: { pathname: '/tenants/acme' },
      } as never)
    ).toThrow(Response)
  })

  it('does not commit the hovered tenant slug as active scope during an intent preload', () => {
    localStorage.setItem('edgecms:active-tenant', 'incumbent')
    const beforeLoad = TenantParentRoute.options.beforeLoad
    if (!beforeLoad) {
      expect.unreachable('tenant parent route beforeLoad must be defined')
    }

    expect(() =>
      beforeLoad({
        params: { tenantSlug: 'hovered' },
        location: { pathname: '/tenants/hovered/collections' },
        preload: true,
      } as never)
    ).not.toThrow()

    // A hover must not repoint the active tenant of the page still in use.
    expect(localStorage.getItem('edgecms:active-tenant')).toBe('incumbent')
  })

  it('still commits the slug for a real (non-preload) navigation', () => {
    localStorage.setItem('edgecms:active-tenant', 'incumbent')
    const beforeLoad = TenantParentRoute.options.beforeLoad
    if (!beforeLoad) {
      expect.unreachable('tenant parent route beforeLoad must be defined')
    }

    expect(() =>
      beforeLoad({
        params: { tenantSlug: 'visited' },
        location: { pathname: '/tenants/visited/collections' },
        preload: false,
      } as never)
    ).not.toThrow()

    expect(localStorage.getItem('edgecms:active-tenant')).toBe('visited')
  })

  it('tenant splat route does not commit the hovered slug during an intent preload', () => {
    localStorage.setItem('edgecms:active-tenant', 'incumbent')
    const beforeLoad = TenantSplatRoute.options.beforeLoad
    if (!beforeLoad) {
      expect.unreachable('tenant splat route beforeLoad must be defined')
    }

    // It still throws its masked redirect (preloads are cancelled/redirected
    // internally); what must NOT happen is an active-scope switch.
    expect(() =>
      beforeLoad({
        params: { tenantSlug: 'hovered', _splat: 'entries' },
        location: { pathname: '/tenants/hovered/entries' },
        preload: true,
      } as never)
    ).toThrow(Response)

    expect(localStorage.getItem('edgecms:active-tenant')).toBe('incumbent')
  })
})
