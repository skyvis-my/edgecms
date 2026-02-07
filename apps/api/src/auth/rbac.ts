export type ActorRole = 'viewer' | 'editor' | 'admin'
export type TenantActorRole = 'viewer' | 'member' | 'editor' | 'admin' | 'owner'
export type ActorSessionDetails = {
  actorId?: string
  actorRole?: ActorRole
  actorEmail?: string
  actorUserRoleRaw?: string
  actorSessionRoleRaw?: string
}

const ADMIN_MUTATION_PREFIXES = ['/api/admin/', '/api/tenants/']

export function isAdminMutationPath(pathname: string, method: string): boolean {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false
  return ADMIN_MUTATION_PREFIXES.some((prefix) => pathname.startsWith(prefix))
}

export function canMutate(role: ActorRole | undefined): boolean {
  return role === 'admin' || role === 'editor'
}

function asTenantActorRole(role: unknown): TenantActorRole | undefined {
  if (
    role === 'viewer' ||
    role === 'member' ||
    role === 'editor' ||
    role === 'admin' ||
    role === 'owner'
  ) {
    return role
  }
  return undefined
}

export function canMutateTenantRole(role: TenantActorRole | undefined): boolean {
  return role === 'owner' || role === 'admin' || role === 'editor' || role === 'member'
}

function asActorRole(role: unknown): ActorRole | undefined {
  if (role === 'viewer' || role === 'editor' || role === 'admin') return role
  return undefined
}

async function resolveFallbackRole(
  d1: D1Database,
  sessionUser: { id: string; email?: string | null }
): Promise<ActorRole | undefined> {
  const persistedRole = await d1
    .prepare('SELECT role FROM user WHERE id = ?1 LIMIT 1')
    .bind(sessionUser.id)
    .first<{ role?: string | null }>()
  const actorRole = asActorRole(persistedRole?.role)
  if (actorRole) return actorRole

  const firstUser = await d1
    .prepare('SELECT id FROM user ORDER BY createdAt ASC LIMIT 1')
    .first<{ id?: string | null }>()
  if (firstUser?.id === sessionUser.id) return 'admin'
  return undefined
}

export async function resolveActorSessionDetails(request: Request): Promise<ActorSessionDetails> {
  const { env } = await import('cloudflare:workers')
  const { createAuth } = await import('./auth')
  const typedEnv = env as {
    DB: D1Database
    BETTER_AUTH_SECRET?: string
  }
  const auth = createAuth(typedEnv.DB, {
    secret: typedEnv.BETTER_AUTH_SECRET,
    baseURL: new URL(request.url).origin,
  })
  const session = await auth.api.getSession({ headers: request.headers })
  if (!session?.user) return {}
  const actorUserRoleRaw =
    typeof (session.user as { role?: unknown }).role === 'string'
      ? (session.user as { role?: string }).role
      : undefined
  const actorSessionRoleRaw =
    typeof (session.session as { role?: unknown } | undefined)?.role === 'string'
      ? (session.session as { role?: string }).role
      : undefined
  const roleFromSession = asActorRole(actorUserRoleRaw)
  const actorRole =
    roleFromSession ??
    (await resolveFallbackRole(typedEnv.DB, {
      id: session.user.id,
      email: session.user.email,
    }))

  return {
    actorId: session.user.id,
    actorRole,
    actorEmail: session.user.email,
    actorUserRoleRaw,
    actorSessionRoleRaw,
  }
}

export async function resolveActorFromSession(request: Request): Promise<{
  actorId?: string
  actorRole?: ActorRole
}> {
  const details = await resolveActorSessionDetails(request)
  return {
    actorId: details.actorId,
    actorRole: details.actorRole,
  }
}

export async function resolveTenantRoleForActor(
  d1: D1Database,
  actorId: string,
  tenantSlug: string
): Promise<TenantActorRole | undefined> {
  const membership = await d1
    .prepare(
      `
      SELECT tu.role AS role
      FROM tenant_users tu
      INNER JOIN tenants t ON t.id = tu.tenantId
      WHERE tu.userId = ?1 AND t.slug = ?2
      LIMIT 1
      `
    )
    .bind(actorId, tenantSlug)
    .first<{ role?: string | null }>()

  return asTenantActorRole(membership?.role)
}
