
import { createDb, type Database } from '@/database/db'
import { tenantsRepository } from './tenants.repository'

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
