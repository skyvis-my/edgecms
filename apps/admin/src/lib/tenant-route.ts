import { redirect } from '@tanstack/react-router'
import { getCurrentTenantSlug, setCurrentTenantSlug } from '@/features/tenants/api'

const TENANT_QUERY_PARAM = 'tenant'
const TENANT_SLUG_PATTERN = /^[a-z0-9-]+$/
const TENANT_MANAGEMENT_PATH_PREFIX = '/admin/tenants/'

function resolveTenantSlugFromLocation(locationHref: string): string | null {
  const baseOrigin = globalThis.location?.origin ?? 'http://localhost'
  const url = new URL(locationHref, baseOrigin)
  const slug = url.searchParams.get(TENANT_QUERY_PARAM)
  if (slug && TENANT_SLUG_PATTERN.test(slug)) {
    return slug
  }

  const pathSlug = url.pathname.startsWith(TENANT_MANAGEMENT_PATH_PREFIX)
    ? url.pathname.slice(TENANT_MANAGEMENT_PATH_PREFIX.length).split('/')[0]
    : null
  if (!pathSlug || !TENANT_SLUG_PATTERN.test(pathSlug)) {
    return null
  }
  return pathSlug
}

export function buildTenantRedirectUrl(path: string, tenantSlug: string): string {
  const baseOrigin = globalThis.location?.origin ?? 'http://localhost'
  const url = new URL(path, baseOrigin)
  url.searchParams.set(TENANT_QUERY_PARAM, tenantSlug)
  return `${url.pathname}${url.search}${url.hash}`
}

export function buildTenantAdminUrl(tenantSlug: string): string {
  return `${TENANT_MANAGEMENT_PATH_PREFIX}${tenantSlug}`
}

export function requireActiveTenantSlug(locationHref: string): string {
  const tenantSlug = getCurrentTenantSlug() ?? resolveTenantSlugFromLocation(locationHref)
  if (tenantSlug) {
    if (getCurrentTenantSlug() !== tenantSlug) {
      setCurrentTenantSlug(tenantSlug)
    }
    return tenantSlug
  }

  throw redirect({
    to: '/admin/tenants',
    search: {
      reason: 'tenant-required',
      redirect: locationHref,
    },
  })
}
