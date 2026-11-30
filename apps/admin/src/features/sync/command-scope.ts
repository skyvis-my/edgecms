import { getCurrentTenantSlug } from '@/lib/tenant-storage'

/**
 * Storage scope for commands queued while no tenant was selected (the
 * super-admin / unscoped view). Distinct from `UNASSIGNED_TENANT_SCOPE`, which
 * means "provenance unknown" and is therefore never auto-replayed.
 */
export const GLOBAL_TENANT_SCOPE = '__global__'

/**
 * Storage scope for command-queue records written before tenant scoping existed
 * (including the records produced by the deprecated v4 queue migration). Their
 * tenant cannot be proven, so they stay queued and visible instead of being
 * replayed against whatever tenant happens to be active.
 */
export const UNASSIGNED_TENANT_SCOPE = '__unassigned__'

/** Scope key to persist for a command queued against `tenantSlug`. */
export function commandScopeForTenant(tenantSlug: string | null | undefined): string {
  const trimmed = typeof tenantSlug === 'string' ? tenantSlug.trim() : ''
  return trimmed.length > 0 ? trimmed : GLOBAL_TENANT_SCOPE
}

/**
 * Scope a persisted command belongs to.
 *
 * The version(6) upgrade gives every stored record an explicit scope, so the
 * absent case only occurs for records read before that upgrade ran; those keep
 * the pre-tenancy behaviour of the unscoped (super-admin) queue.
 */
export function commandScopeOf(item: { tenantSlug?: string | null }): string {
  const scope = item.tenantSlug
  if (scope === undefined || scope === null || scope === '') return GLOBAL_TENANT_SCOPE
  return scope
}

/** Scope the command queue should currently read and write against. */
export function currentCommandScope(): string {
  return commandScopeForTenant(getCurrentTenantSlug())
}

/** Tenant slug to send requests for `scope` under, or `null` for the global route. */
export function tenantSlugForScope(scope: string): string | null {
  if (scope === GLOBAL_TENANT_SCOPE || scope === UNASSIGNED_TENANT_SCOPE) return null
  return scope
}

/**
 * Per-tenant `syncState` row key. A single shared cursor would let tenant A's
 * pull advance the cursor tenant B resumes from, silently skipping B's changes.
 */
export function syncStateKey(tenantSlug: string | null): string {
  return tenantSlug ? `tenant:${tenantSlug}` : 'global'
}
