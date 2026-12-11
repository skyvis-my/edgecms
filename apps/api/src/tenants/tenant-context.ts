
import { createDb, type Database } from '@/database/db'
import { tenantsRepository } from './tenants.repository'
import { getCachedMembership, setCachedMembership } from './tenant-cache'

export interface TenantContext {
  tenant: {
    id: string
    slug: string
    name: string
    status: string
    mediaUploadMaxBytes: number
    mediaUploadMaxDimension: number
    mediaAllowedMimeTypes: string[]
  }
  resources: {
    mode: 'shared'
  } | {
    mode: 'isolated'
    bindings: {
      db?: string
      kv?: string
      r2?: string
    }
  }
}

export interface ResolvedBindings {
  db: Database
  kv: KVNamespace
  r2: R2Bucket
}

export function hasTenantContext(ctx: unknown): ctx is { tenant: TenantContext } {
  return (
    typeof ctx === 'object' &&
    ctx !== null &&
    'tenant' in ctx &&
    typeof (ctx as { tenant: unknown }).tenant === 'object' &&
    (ctx as { tenant: unknown }).tenant !== null &&
    'tenant' in ((ctx as { tenant: unknown }).tenant as object) &&
    'resources' in ((ctx as { tenant: unknown }).tenant as object)
  )
}

// fallow-ignore-next-line unused-export
export function getTenantContext(ctx: { tenant: TenantContext }): TenantContext {
  if (!hasTenantContext(ctx)) {
    throw new Error('Tenant context not available. Ensure tenant middleware is applied.')
  }
  return ctx.tenant
}

export interface ResolveTenantBindingsOptions {
  sessionBookmark?: string
}

export function resolveTenantBindings(
  tenantContext: TenantContext | undefined,
  workerEnv: { DB: D1Database; CACHE: KVNamespace; MEDIA: R2Bucket },
  options?: ResolveTenantBindingsOptions
): ResolvedBindings {
  const dbOpts = options?.sessionBookmark ? { sessionBookmark: options.sessionBookmark } : undefined

  if (tenantContext?.resources.mode === 'isolated') {
    const dbBindingName = tenantContext.resources.bindings.db
    const kvBindingName = tenantContext.resources.bindings.kv
    const r2BindingName = tenantContext.resources.bindings.r2

    const dynamicBindings = workerEnv as unknown as Record<string, unknown>
    const dbBinding = (dbBindingName ? dynamicBindings[dbBindingName] : undefined) as
      | D1Database
      | undefined
    const kvBinding = (kvBindingName ? dynamicBindings[kvBindingName] : undefined) as
      | KVNamespace
      | undefined
    const r2Binding = (r2BindingName ? dynamicBindings[r2BindingName] : undefined) as
      | R2Bucket
      | undefined

    return {
      db: dbOpts ? createDb(dbBinding ?? workerEnv.DB, dbOpts) : createDb(dbBinding ?? workerEnv.DB),
      kv: kvBinding ?? workerEnv.CACHE,
      r2: r2Binding ?? workerEnv.MEDIA,
    }
  }

  return {
    db: dbOpts ? createDb(workerEnv.DB, dbOpts) : createDb(workerEnv.DB),
    kv: workerEnv.CACHE,
    r2: workerEnv.MEDIA,
  }
}

export async function verifyTenantMembership(
  db: Database,
  userId: string,
  tenantId: string
): Promise<string | null> {
  const membership = await tenantsRepository.findTenantUser(db, tenantId, userId)
  return membership?.role ?? null
}

/**
 * Resolve the acting user's RAW tenant membership role for this request:
 * the per-request membership cache first (seeded by tenant middleware /
 * the api-security plugin from D1 or verified token claims), then a direct
 * membership read on cache miss (seeded back into the same cache so later
 * readers in this request reuse it). Returns undefined when there is no
 * tenant context, no user, or no membership row.
 *
 * The raw role name is returned unfiltered: builtin tenant-role names map
 * to tenant abilities in the command engine, custom names resolve DB
 * permissions there. Callers MUST bind the result to the tenant it was
 * resolved for (e.g. CommandContext.actorTenantId) — a role resolved for
 * one tenant must never be presented as authority in another tenant's
 * scope; the engine enforces that binding.
 */
export async function resolveRequestMembershipRole(
  db: Database,
  request: Request,
  userId: string | undefined,
  tenant: TenantContext | undefined
): Promise<string | undefined> {
  if (!userId || !tenant) return undefined
  const { id, slug } = tenant.tenant
  const cached =
    getCachedMembership(request, userId, id) ??
    (slug ? getCachedMembership(request, userId, slug) : undefined)
  if (cached) {
    try {
      return (await cached) ?? undefined
    } catch {
      // A rejected cache promise must not 500 the boundary; fall through
      // to the global-role path (fail-closed relative to tenant grants).
      return undefined
    }
  }
  const role = await tenantsRepository.findMembershipRole(db, userId, slug)
  const resolved = Promise.resolve(role ?? null)
  setCachedMembership(request, userId, id, resolved)
  if (slug) setCachedMembership(request, userId, slug, resolved)
  return role
}
