import type { ActorRole, TenantActorRole } from './rbac'
import type { AccessTokenClaims } from './jwt'
import {
  getAuthRevision,
  getPermissionRevision,
  isRevisionFresh,
  isTokenFresh,
} from './auth-revision'

export type FastPathActor = {
  actorId: string
  actorRole?: ActorRole
  actorEmail?: string
  isSuperAdminByToken?: boolean
  mfaVerified?: boolean
  emailVerified?: boolean
  tenantId?: string
  tenantRole?: TenantActorRole
  customTenantRole?: string
}

export type FastPathResult = { kind: 'hit'; actor: FastPathActor } | { kind: 'stale' } | { kind: 'miss' }

function asFastPathActorRole(role: string | undefined): ActorRole | undefined {
  if (role === 'viewer' || role === 'editor' || role === 'admin') return role
  return undefined
}

const FAST_PATH_TENANT_ROLE_SET = new Set<string>(['viewer', 'member', 'editor', 'admin', 'owner'])

function asFastPathTenantRole(role: string | undefined): TenantActorRole | undefined {
  return FAST_PATH_TENANT_ROLE_SET.has(role as string) ? (role as TenantActorRole) : undefined
}

export async function resolveFastPathActor(input: {
  claims: AccessTokenClaims
  tenantSlug: string | undefined
  kv: Pick<KVNamespace, 'get'> | undefined
}): Promise<FastPathResult> {
  const { claims, tenantSlug, kv } = input
  const actorRole = asFastPathActorRole(claims.role)

  if (tenantSlug) {
    if (!claims.tid || !claims.trl || claims.tsl !== tenantSlug) return { kind: 'miss' }

    if (!isTokenFresh(claims.iat)) {
      const [storedRv, storedPv] = await Promise.all([
        getAuthRevision(kv, claims.sub, claims.tid),
        getPermissionRevision(kv, claims.tid),
      ])
      // Fail closed: an aged token whose revision store cannot answer
      // (absent KV, missing keys, read error) is treated as revoked
      // rather than silently accepted until expiry.
      if (
        storedRv === undefined ||
        storedPv === undefined ||
        !isRevisionFresh({ tokenRv: claims.rv, tokenPv: claims.pv, storedRv, storedPv })
      ) {
        return { kind: 'stale' }
      }
    }

    const base = {
      actorId: claims.sub,
      actorRole,
      actorEmail: claims.email,
      isSuperAdminByToken: claims.sa === 1,
      mfaVerified: claims.mfa === 1,
      emailVerified: claims.ev === 1,
      tenantId: claims.tid,
    }
    const tenantRole = asFastPathTenantRole(claims.trl)
    if (tenantRole) {
      return { kind: 'hit', actor: { ...base, tenantRole } }
    }
    if (claims.trl) {
      return { kind: 'hit', actor: { ...base, customTenantRole: claims.trl } }
    }
    return { kind: 'miss' }
  }

  if (!isTokenFresh(claims.iat)) {
    // Global tokens carry the global-scope auth revision (minted rv).
    // Same fail-closed rule as the tenant path: aged + unanswerable store
    // (or a bumped revision) means the token is revoked.
    const storedRv = await getAuthRevision(kv, claims.sub, 'global')
    if (
      storedRv === undefined ||
      !isRevisionFresh({ tokenRv: claims.rv, storedRv })
    ) {
      return { kind: 'stale' }
    }
  }
  return {
    kind: 'hit',
    actor: {
      actorId: claims.sub,
      actorRole,
      actorEmail: claims.email,
      isSuperAdminByToken: claims.sa === 1,
      mfaVerified: claims.mfa === 1,
      emailVerified: claims.ev === 1,
    },
  }
}
