/**
 * Auth revision counters (KV-backed).
 *
 * Access tokens embed `rv` (per-user-per-tenant auth revision) and `pv`
 * (per-tenant permission revision). Bumping a counter invalidates previously
 * issued tokens without tracking them individually: validators reject tokens
 * whose embedded revision is older than the current counter.
 *
 * All functions tolerate a missing KV binding (local tests, non-worker
 * runtimes) by returning 0 / no-op.
 */

function userRevisionKey(userId: string, tenantId: string): string {
  return `authrev:user:${userId}:${tenantId}`
}

function permissionRevisionKey(tenantId: string): string {
  return `authrev:perms:${tenantId}`
}

function parseRevision(raw: string | null): number {
  if (!raw) return 0
  const value = Number.parseInt(raw, 10)
  return Number.isFinite(value) && value >= 0 ? value : 0
}

function hasKvGet(kv: unknown): kv is Pick<KVNamespace, 'get'> {
  return (
    !!kv &&
    typeof (kv as { get?: unknown }).get === 'function'
  )
}

function hasKvPut(kv: unknown): kv is Pick<KVNamespace, 'put'> {
  return (
    !!kv &&
    typeof (kv as { put?: unknown }).put === 'function'
  )
}

/** Current auth revision for a user in a tenant (0 when unknown). */
export async function getAuthRevision(
  kv: KVNamespace | undefined | null,
  userId: string,
  tenantId: string
): Promise<number> {
  if (!hasKvGet(kv)) return 0
  return parseRevision(await kv.get(userRevisionKey(userId, tenantId)))
}

/** Current permission revision for a tenant (0 when unknown). */
export async function getPermissionRevision(
  kv: KVNamespace | undefined | null,
  tenantId: string
): Promise<number> {
  if (!hasKvGet(kv)) return 0
  return parseRevision(await kv.get(permissionRevisionKey(tenantId)))
}

/** Bump a user's auth revision (role removed/changed) and return the new value. */
export async function bumpAuthRevision(
  kv: KVNamespace | undefined | null,
  userId: string,
  tenantId: string
): Promise<number> {
  if (!hasKvPut(kv)) return 0
  const next = (await getAuthRevision(kv as KVNamespace, userId, tenantId)) + 1
  await kv.put(userRevisionKey(userId, tenantId), String(next))
  return next
}

/** Bump a tenant's permission revision (role definitions changed). */
export async function bumpPermissionRevision(
  kv: KVNamespace | undefined | null,
  tenantId: string
): Promise<number> {
  if (!hasKvPut(kv)) return 0
  const next = (await getPermissionRevision(kv as KVNamespace, tenantId)) + 1
  await kv.put(permissionRevisionKey(tenantId), String(next))
  return next
}
