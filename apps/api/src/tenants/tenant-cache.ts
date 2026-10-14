import type { TenantRow } from './tenants.repository'

const requestTenantCache = new WeakMap<Request, Map<string, Promise<TenantRow | undefined>>>()
const requestMembershipCache = new WeakMap<Request, Map<string, Promise<string | null>>>()

/**
 * Retrieves a cached tenant resolution promise for this Request lifecycle.
 */
export function getCachedTenant(
  request: Request,
  slug: string
): Promise<TenantRow | undefined> | undefined {
  return requestTenantCache.get(request)?.get(slug)
}

/**
 * Stores a tenant resolution promise for this Request lifecycle.
 */
export function setCachedTenant(
  request: Request,
  slug: string,
  promise: Promise<TenantRow | undefined>
): void {
  let map = requestTenantCache.get(request)
  if (!map) {
    map = new Map()
    requestTenantCache.set(request, map)
  }
  map.set(slug, promise)
}

/**
 * Retrieves a cached tenant membership role for this Request lifecycle.
 */
export function getCachedMembership(
  request: Request,
  userId: string,
  tenantIdOrSlug: string
): Promise<string | null> | undefined {
  const key = `${userId}:${tenantIdOrSlug}`
  return requestMembershipCache.get(request)?.get(key)
}

/**
 * Stores a tenant membership role resolution promise for this Request lifecycle.
 */
export function setCachedMembership(
  request: Request,
  userId: string,
  tenantIdOrSlug: string,
  promise: Promise<string | null>
): void {
  let map = requestMembershipCache.get(request)
  if (!map) {
    map = new Map()
    requestMembershipCache.set(request, map)
  }
  map.set(`${userId}:${tenantIdOrSlug}`, promise)
}
