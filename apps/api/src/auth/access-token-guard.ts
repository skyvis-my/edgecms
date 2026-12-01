import type { ActorRole, TenantActorRole } from './rbac'
import type { AccessTokenClaims } from './jwt'
import {
  isGlobalRevisionRevoked,
  isRevisionFresh,
  isTokenFresh,
  readAuthRevision,
  readGlobalAuthRevision,
  readPermissionRevision,
} from './auth-revision'

export type FastPathActor = {
  actorId: string
  actorRole?: ActorRole
  actorEmail?: string
  /**
   * Carried next to `actorEmail`: the `ev` claim stamped at mint from the
   * session's `user.emailVerified`. Strictly `claims.ev === 1`, so an older or
   * hand-rolled token with no `ev` claim resolves to false (no evidence), never
   * to "assumed verified".
   */
  emailVerified?: boolean
  isSuperAdminByToken?: boolean
  tenantId?: string
  tenantRole?: TenantActorRole
  customTenantRole?: string
}

export type FastPathResult = { kind: 'hit'; actor: FastPathActor } | { kind: 'stale' } | { kind: 'miss' }

function asFastPathActorRole(role: string | undefined): ActorRole | undefined {
  if (role === 'viewer' || role === 'editor' || role === 'admin') return role
  return undefined
}

function asFastPathTenantRole(role: string | undefined): TenantActorRole | undefined {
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

/**
 * Stateless fast path: trust signature-verified RBAC claims instead of D1 reads.
 *
 * - `hit`: claims cover this request; use `actor` with zero D1 reads.
 * - `stale`: a revision bump (tenant auth, tenant permissions, or the users
 *   global role) invalidated these claims. Caller must reject with
 *   `TOKEN_STALE` so the client refreshes — never
 *   silently fall back, or role demotions would stay effective until TTL expiry.
 * - `miss`: token cannot cover this request (wrong tenant, global-only token
 *   on a tenant route, unrecognized shape). Caller falls back to the D1 path.
 */
export async function resolveFastPathActor(input: {
  claims: AccessTokenClaims
  tenantSlug: string | undefined
  kv: Pick<KVNamespace, 'get'> | undefined
}): Promise<FastPathResult> {
  const { claims, tenantSlug, kv } = input
  const actorRole = asFastPathActorRole(claims.role)

  if (tenantSlug) {
    // Token covers exactly one tenant; slug mismatch (rename or foreign
    // tenant) must fall back to DB rather than mis-authorize.
    if (!claims.tid || !claims.trl || claims.tsl !== tenantSlug) return { kind: 'miss' }

    if (!isTokenFresh(claims.iat)) {
      const [storedRv, storedPv, storedGrv] = await Promise.all([
        readAuthRevision(kv, claims.sub, claims.tid),
        readPermissionRevision(kv, claims.tid),
        readGlobalAuthRevision(kv, claims.sub),
      ])
      // Tenant revocations use the match rule; the global revision uses the
      // revoked rule, so a global-role bump also kills this tenant token.
      if (
        !isRevisionFresh({ tokenRv: claims.rv, tokenPv: claims.pv, storedRv, storedPv }) ||
        isGlobalRevisionRevoked({ tokenGrv: claims.grv, storedGrv })
      ) {
        return { kind: 'stale' }
      }
    }

    const base = {
      actorId: claims.sub,
      actorRole,
      actorEmail: claims.email,
      emailVerified: claims.ev === 1,
      isSuperAdminByToken: claims.sa === 1,
      tenantId: claims.tid,
    }
    const tenantRole = asFastPathTenantRole(claims.trl)
    if (tenantRole) {
      return { kind: 'hit', actor: { ...base, tenantRole } }
    }
    // Custom role name: identity is trusted, but permissions still need one DB read.
    if (claims.trl) {
      return { kind: 'hit', actor: { ...base, customTenantRole: claims.trl } }
    }
    return { kind: 'miss' }
  }

  // Global-only token: same bump-and-check primitive as the tenant path, on
  // the user's global-role revision. Young tokens keep the zero-I/O window;
  // a token with no `iat` is treated as aged, so it is always checked.
  if (!isTokenFresh(claims.iat)) {
    const storedGrv = await readGlobalAuthRevision(kv, claims.sub)
    if (isGlobalRevisionRevoked({ tokenGrv: claims.grv, storedGrv })) {
      return { kind: 'stale' }
    }
  }
  return {
    kind: 'hit',
    actor: {
      actorId: claims.sub,
      actorRole,
      actorEmail: claims.email,
      emailVerified: claims.ev === 1,
      isSuperAdminByToken: claims.sa === 1,
    },
  }
}
