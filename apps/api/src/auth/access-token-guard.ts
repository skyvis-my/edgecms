import type { ActorRole, TenantActorRole } from './rbac'
import type { AccessTokenClaims } from './jwt'
import {
  isGlobalRevisionRevoked,
  isRevisionFresh,
  isTokenFresh,
  readAuthRevision,
  readPermissionRevision,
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
        readAuthRevision(kv, claims.sub, claims.tid),
        readPermissionRevision(kv, claims.tid),
      ])
      // R11 P1-1 (MAIN parity): missing/unconfigured keys are OPEN (nothing
      // to compare against — failing closed locked every bearer out at 60s
      // on fresh tenants); a read ERROR fails closed.
      if (!isRevisionFresh({ tokenRv: claims.rv, tokenPv: claims.pv, storedRv, storedPv })) {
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
    // R11 P1-1/P2-21 (MAIN parity): missing key = no revocation recorded
    // (open); read error or bumped revision revokes.
    const storedGrv = await readAuthRevision(kv, claims.sub, 'global')
    // R7 P1 (MAIN grv parity): no global revision was ever written for
    // this user — missing means no revocation recorded, NOT stale.
    // Treating undefined as stale killed every global token at 60s.
    if (isGlobalRevisionRevoked({ tokenRv: claims.rv, storedGrv })) {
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
