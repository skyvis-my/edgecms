import type { TenantRow } from './tenants.repository'
import type { FastPathActor } from '@/auth/access-token-guard'

/**
 * Isolate-local tenant-by-slug L1 (positive entries only, 30s TTL).
 * findBySlug otherwise costs a D1 read on EVERY tenant-scoped request —
 * including public KV-hit requests that are otherwise zero-D1. Bounded
 * FIFO at 512 entries. Stale window: status/rename lag ≤30s; the
 * slug-reuse guard still fails closed (stale row id ≠ token tenant id).
 * Negative results are never cached (unknown slugs must stay 404-live
 * and must not allocate bounded-map space per probe).
 */
const TENANT_L1_TTL_MS = 30_000
const TENANT_L1_MAX = 512
type TenantL1Entry = { tenant: TenantRow; expiresAt: number }
// Keyed by D1 binding identity (one binding per isolate in prod; fresh
// mocks per test case) so entries never leak across databases.
let tenantL1ByDb = new WeakMap<object, Map<string, TenantL1Entry>>()

/** Test-only reset (suites that reuse one mock binding across cases). */
export function resetIsolateTenantCache(): void {
  tenantL1ByDb = new WeakMap()
}

export function getIsolateTenant(binding: object, slug: string): TenantRow | undefined {
  const map = tenantL1ByDb.get(binding)
  const hit = map?.get(slug)
  if (!hit) return undefined
  if (hit.expiresAt <= Date.now()) {
    map?.delete(slug)
    return undefined
  }
  return hit.tenant
}

export function setIsolateTenant(binding: object, slug: string, tenant: TenantRow): void {
  let map = tenantL1ByDb.get(binding)
  if (!map) {
    map = new Map()
    tenantL1ByDb.set(binding, map)
  }
  if (map.size >= TENANT_L1_MAX) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(slug, { tenant, expiresAt: Date.now() + TENANT_L1_TTL_MS })
}

const requestTenantCache = new WeakMap<Request, Map<string, Promise<TenantRow | undefined>>>()
const requestMembershipCache = new WeakMap<Request, Map<string, Promise<string | null>>>()
export type CachedFastPath = { actor: FastPathActor; tenantSlug: string | undefined }
const requestFastPathCache = new WeakMap<Request, CachedFastPath>()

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

/**
 * Stateless RBAC fast-path actor verified earlier in the request lifecycle
 * (api-security guard). Stored per-Request so tenant middleware and the
 * `{ auth: true }` macro reuse verified claims with zero D1 reads.
 */
export function getCachedFastActor(request: Request): CachedFastPath | undefined {
  return requestFastPathCache.get(request)
}

export function setCachedFastActor(
  request: Request,
  actor: FastPathActor,
  tenantSlug: string | undefined
): void {
  requestFastPathCache.set(request, { actor, tenantSlug })
}
