import { createDb } from '@/database/db'
import { isDevEnvironment } from '@/env'
import { getRequestUrl } from '@/shared/utils/request-url'
import { tenantsRepository } from '@/tenants/tenants.repository'
import { usersRepository } from '@/users/users.repository'
import { createAuth } from './auth'
import { getSessionForRequest } from './session-cache'

export type ActorRole = 'viewer' | 'editor' | 'admin'
export type TenantActorRole = 'viewer' | 'member' | 'editor' | 'admin' | 'owner'
export type ActorSessionDetails = {
  actorId?: string
  actorRole?: ActorRole
  actorEmail?: string
  /**
   * Positive proof the actor controls the mailbox behind `actorEmail`, read from
   * the session's user record (`user.emailVerified`, D1 default false). This is
   * the ONLY evidence the SUPER_ADMIN_EMAILS grant accepts — see
   * auth/super-admin.ts. It travels next to `actorEmail` on purpose so no
   * consumer can carry the address without the verification verdict.
   */
  actorEmailVerified?: boolean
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
  return role === 'owner' || role === 'admin' || role === 'editor'
}

/**
 * Strict `=== true` only. A missing or malformed field means "not proven", which
 * must fail closed: an undefined-as-verified default would re-open the exact
 * escalation this exists to close.
 */
function readEmailVerified(user: unknown): boolean {
  return (user as { emailVerified?: unknown } | undefined)?.emailVerified === true
}

function asActorRole(role: unknown): ActorRole | undefined {
  if (role === 'viewer' || role === 'editor' || role === 'admin') return role
  return undefined
}

async function resolveFallbackRole(
  d1: D1Database,
  sessionUser: { id: string; email?: string | null }
): Promise<ActorRole | undefined> {
  const db = createDb(d1)
  const persistedRole = await usersRepository.findRoleById(db, sessionUser.id)
  const actorRole = asActorRole(persistedRole)
  if (actorRole) return actorRole

  const firstUserId = await usersRepository.findFirstUserId(db)
  if (firstUserId === sessionUser.id) return 'admin'
  return undefined
}

const actorSessionCache = new WeakMap<Request, Promise<ActorSessionDetails>>()

/**
 * STALENESS BOUND for the global role resolved here (verified 2026-11-30):
 *
 * - `session.user.role` comes from better-auth, whose cookie cache is enabled
 *   with `maxAge: 60 * 5` (auth/auth.ts:151-154). Within that window a role
 *   change made in D1 is NOT re-read, so the value returned here can be up to
 *   **300s** behind the database. `actorSessionCache` itself is a WeakMap
 *   keyed on the Request, so it adds no cross-request staleness.
 * - When the cached session carries no usable role, `resolveFallbackRole`
 *   reads D1 per request and is never stale.
 * - Bearer-only callers are bounded by the access-token layer instead:
 *   revision checks apply after `AUTH_REVISION_CHECK_AFTER_SECONDS` (60s,
 *   auth/auth-revision.ts) and the token self-expires at 600s
 *   (auth/jwt.ts:`ACCESS_TOKEN_DEFAULT_TTL_SECONDS`). A global-role bump
 *   (`bumpGlobalAuthRevision`) cuts that to <=60s — but the bump has no caller
 *   and cannot yet have one: no in-app route writes `user.role` (users.controller
 *   is listing-only, the better-auth admin plugin is not installed, and the only
 *   `.set({ role })` in the repo is the tenant-member role, fenced by `rv`).
 *   Out-of-band D1/seed role changes are therefore bounded by the full 600s TTL,
 *   not 60s. `bumpGlobalAuthRevision` has its mint side (app.ts:324, the single
 *   minter) and check side (access-token-guard.ts:83,113) fully wired, so wiring
 *   a bump to sign-out would immediately activate the fence; that is a
 *   session-semantics decision (a user-scoped bump over-revokes the user's other
 *   devices) and is held for the owner. A plain logout also stays bounded by the
 *   600s TTL for already-minted bearer tokens (session cookies die immediately).
 *
 * Callers that need the authoritative global role inside the 300s window must
 * read `usersRepository.findRoleById`, not this function.
 */
export async function resolveActorSessionDetails(request: Request): Promise<ActorSessionDetails> {
  let cached = actorSessionCache.get(request)
  if (cached) {
    return cached
  }

  cached = (async () => {
    const { env } = await import('cloudflare:workers')
    const typedEnv = env as {
      DB: D1Database
      ENVIRONMENT?: string
      BETTER_AUTH_SECRET?: string
      ENTRA_CLIENT_ID?: string
      ENTRA_CLIENT_SECRET?: string
      ENTRA_TENANT_ID?: string
      GOOGLE_CLIENT_ID?: string
      GOOGLE_CLIENT_SECRET?: string
    }
    const auth = createAuth(typedEnv.DB, {
      secret: typedEnv.BETTER_AUTH_SECRET,
      baseURL: getRequestUrl(request).origin,
      allowDevOrigins: isDevEnvironment(typedEnv),
      entra: {
        clientId: typedEnv.ENTRA_CLIENT_ID,
        clientSecret: typedEnv.ENTRA_CLIENT_SECRET,
        tenantId: typedEnv.ENTRA_TENANT_ID,
      },
      google: {
        clientId: typedEnv.GOOGLE_CLIENT_ID,
        clientSecret: typedEnv.GOOGLE_CLIENT_SECRET,
      },
    })
    const session = await getSessionForRequest(auth, request)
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
      actorEmailVerified: readEmailVerified(session.user),
      actorUserRoleRaw,
      actorSessionRoleRaw,
    }
  })()

  actorSessionCache.set(request, cached)
  return cached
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

/**
 * Tenant membership role, read straight from D1: NOT served from the
 * better-auth cookie cache, so it is as fresh as the underlying row.
 * The bearer-token equivalent (`trl` claim) is what the revision
 * counters in auth/auth-revision.ts keep in check.
 */
export async function resolveTenantRoleForActor(
  d1: D1Database,
  actorId: string,
  tenantSlug: string
): Promise<TenantActorRole | undefined> {
  const db = createDb(d1)
  const role = await tenantsRepository.findMembershipRole(db, actorId, tenantSlug)
  return asTenantActorRole(role)
}
