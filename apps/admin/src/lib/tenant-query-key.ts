import { getCurrentTenantSlug } from './tenant-storage'

/**
 * Single tenant-aware query key factory.
 *
 * Every tenant-scoped feature key factory MUST build its keys through
 * `tenantQueryKey` / `currentTenantQueryKey` so cached data can never leak
 * across tenants: the active tenant slug is always part of the key, and
 * switching tenants evicts everything except fresh, explicitly reusable Home queries (see `eden-client.ts` and
 * `auth-client.ts`).
 *
 * Keys are prefixed (not suffixed) so `invalidateQueries({ queryKey })`
 * prefix-matching keeps working for list/detail invalidation.
 */
export const TENANT_QUERY_KEY_PREFIX = 'tenant'

/**
 * Build a query key explicitly scoped to a tenant.
 * `null` represents the global (no active tenant) scope and is distinct
 * from every named tenant.
 */
export function tenantQueryKey(
  tenantSlug: string | null,
  ...parts: readonly unknown[]
): readonly unknown[] {
  return [TENANT_QUERY_KEY_PREFIX, tenantSlug, ...parts]
}

/**
 * Build a query key scoped to the currently active tenant, read from
 * `lib/tenant-storage` (the single source of truth) at call time.
 */
export function currentTenantQueryKey(...parts: readonly unknown[]): readonly unknown[] {
  return tenantQueryKey(getCurrentTenantSlug(), ...parts)
}