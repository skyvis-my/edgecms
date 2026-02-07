export type ActorRole = 'viewer' | 'editor' | 'admin'

const ADMIN_MUTATION_PREFIXES = ['/api/admin/', '/api/tenants/']

export function isAdminMutationPath(pathname: string, method: string): boolean {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false
  return ADMIN_MUTATION_PREFIXES.some((prefix) => pathname.startsWith(prefix))
}

export function canMutate(role: ActorRole | undefined): boolean {
  return role === 'admin' || role === 'editor'
}

function asActorRole(role: unknown): ActorRole | undefined {
  if (role === 'viewer' || role === 'editor' || role === 'admin') return role
  return undefined
}

async function resolveFallbackRole(
  d1: D1Database,
  sessionUser: { id: string; email?: string | null }
): Promise<ActorRole | undefined> {
  const firstUser = await d1
    .prepare('SELECT id FROM user ORDER BY createdAt ASC LIMIT 1')
    .first<{ id?: string | null }>()
  if (firstUser?.id === sessionUser.id) return 'admin'
  return undefined
}

export async function resolveActorFromSession(request: Request): Promise<{
  actorId?: string
  actorRole?: ActorRole
}> {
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
  const roleFromSession = asActorRole((session.user as { role?: unknown }).role)
  const actorRole =
    roleFromSession ??
    (await resolveFallbackRole(typedEnv.DB, {
      id: session.user.id,
      email: session.user.email,
    }))

  return {
    actorId: session.user.id,
    actorRole,
  }
}
