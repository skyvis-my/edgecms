import { AbilityBuilder, createMongoAbility } from '@casl/ability'
import type { ActorRole, TenantActorRole } from './rbac'

type AuthorizationAction = 'manage' | 'mutate' | 'read'
type AuthorizationSubject =
  | 'all'
  | 'GlobalAdminApi'
  | 'TenantAdminApi'
  | 'GlobalAdminUsers'
  | 'TenantAdminUsers'
  | 'TenantAdminAudit'
  | 'GlobalAdminRoles'
  | 'TenantAdminRoles'
  | 'GlobalAdminWebhooks'
  | 'TenantAdminWebhooks'
  | 'GlobalAdminAssetsHardDelete'
  | 'TenantAdminAssetsHardDelete'
  | 'collection:*'
  | 'collection'
  | 'entry'
  | 'asset'
  | 'user'
  | 'settings'

export type AuthorizationAbility = ReturnType<typeof createAuthorizationAbility>

export type AuthorizationPrincipal = {
  actorId?: string
  actorRole?: ActorRole
  tenantRole?: TenantActorRole
  isSuperAdmin?: boolean
  isSuperAdminByEmail?: boolean
}

export type DbPermission = {
  subject: string
  action: string
  conditions?: string | null
}

type AuthorizationRequirement = {
  action: AuthorizationAction
  subject: AuthorizationSubject
  unauthenticatedMessage: string
  forbiddenMessage: string
}

type AuthorizationDecision =
  | { allowed: true }
  | {
      allowed: false
      status: 401 | 403
      code: 'UNAUTHORIZED' | 'FORBIDDEN'
      message: string
    }

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

const ADMIN_MUTATION_PREFIXES = ['/api/admin/', '/api/tenants/']
const TENANT_ADMIN_PATH = /^\/api\/tenants\/[^/]+\/api\/admin(?:\/|$)/

function isTenantScopedPath(pathname: string): boolean {
  return pathname.startsWith('/api/tenants/')
}

function isGlobalAdminPath(pathname: string): boolean {
  return pathname.startsWith('/api/admin/')
}

function isTenantAdminPath(pathname: string): boolean {
  return TENANT_ADMIN_PATH.test(pathname)
}

function isAdminMutationPath(pathname: string, method: string): boolean {
  if (SAFE_METHODS.has(method)) return false
  if (pathname.includes('/graphql')) return false
  return ADMIN_MUTATION_PREFIXES.some((prefix) => pathname.startsWith(prefix))
}

function isGlobalAdminUsersPath(pathname: string, method: string): boolean {
  if (method !== 'GET') return false
  return pathname === '/api/admin/users' || pathname === '/api/admin/users/'
}

function isTenantAdminUsersPath(pathname: string, method: string): boolean {
  if (method !== 'GET') return false
  return /^\/api\/tenants\/[^/]+\/api\/admin\/users\/?$/.test(pathname)
}

function isTenantAdminAuditPath(pathname: string, method: string): boolean {
  if (method !== 'GET') return false
  return /^\/api\/tenants\/[^/]+\/api\/admin\/audit(?:\/|$)/.test(pathname)
}

function isRolesMutationPath(pathname: string, method: string): boolean {
  if (SAFE_METHODS.has(method)) return false
  return (
    pathname.startsWith('/api/admin/roles') ||
    /^\/api\/tenants\/[^/]+\/api\/admin\/roles(?:\/|$)/.test(pathname)
  )
}

function isWebhooksMutationPath(pathname: string, method: string): boolean {
  if (SAFE_METHODS.has(method)) return false
  return (
    pathname.startsWith('/api/admin/webhooks') ||
    /^\/api\/tenants\/[^/]+\/api\/admin\/webhooks(?:\/|$)/.test(pathname)
  )
}

const ASSET_HARD_DELETE_REGEXES = [
  /\/api\/admin\/assets\/[^/]+\/permanent(?:\/|$)/,
  /^\/api\/tenants\/[^/]+\/api\/admin\/assets\/[^/]+\/permanent(?:\/|$)/,
]
const ASSET_GC_EXACT_PATHS = ['/api/admin/assets/gc', '/api/admin/assets/gc/']
const TENANT_ASSET_GC_REGEX = /^\/api\/tenants\/[^/]+\/api\/admin\/assets\/gc(?:\/|$)/

function isAssetHardDeletePath(pathname: string, method: string): boolean {
  if (method === 'DELETE') return ASSET_HARD_DELETE_REGEXES.some((pattern) => pattern.test(pathname))
  if (method === 'POST') {
    return ASSET_GC_EXACT_PATHS.includes(pathname) || TENANT_ASSET_GC_REGEX.test(pathname)
  }
  return false
}

function resolveRequirement(
  pathname: string,
  method: string
): AuthorizationRequirement | undefined {
  if (isAssetHardDeletePath(pathname, method)) {
    const isTenant = isTenantScopedPath(pathname)
    return {
      action: 'manage',
      subject: isTenant ? 'TenantAdminAssetsHardDelete' : 'GlobalAdminAssetsHardDelete',
      unauthenticatedMessage: 'Authentication required',
      forbiddenMessage: isTenant ? 'Tenant owner or admin access required' : 'Admin access required',
    }
  }

  if (isRolesMutationPath(pathname, method)) {
    const isTenant = isTenantScopedPath(pathname)
    return {
      action: 'manage',
      subject: isTenant ? 'TenantAdminRoles' : 'GlobalAdminRoles',
      unauthenticatedMessage: 'Authentication required',
      forbiddenMessage: isTenant ? 'Tenant owner or admin access required' : 'Admin access required',
    }
  }

  if (isWebhooksMutationPath(pathname, method)) {
    const isTenant = isTenantScopedPath(pathname)
    return {
      action: 'manage',
      subject: isTenant ? 'TenantAdminWebhooks' : 'GlobalAdminWebhooks',
      unauthenticatedMessage: 'Authentication required',
      forbiddenMessage: isTenant ? 'Tenant owner or admin access required' : 'Admin access required',
    }
  }

  if (isTenantAdminAuditPath(pathname, method)) {
    return {
      action: 'read',
      subject: 'TenantAdminAudit',
      unauthenticatedMessage: 'Authentication required',
      forbiddenMessage: 'Tenant owner or admin access required',
    }
  }

  if (isTenantAdminUsersPath(pathname, method)) {
    return {
      action: 'read',
      subject: 'TenantAdminUsers',
      unauthenticatedMessage: 'Authentication required',
      forbiddenMessage: 'Tenant admin access required',
    }
  }

  if (isGlobalAdminUsersPath(pathname, method)) {
    return {
      action: 'read',
      subject: 'GlobalAdminUsers',
      unauthenticatedMessage: 'Authentication required',
      forbiddenMessage: 'Admin access required',
    }
  }

  if (isAdminMutationPath(pathname, method)) {
    return {
      action: 'mutate',
      subject: isTenantScopedPath(pathname) ? 'TenantAdminApi' : 'GlobalAdminApi',
      unauthenticatedMessage: 'Authentication required',
      forbiddenMessage: 'Insufficient role',
    }
  }

  if (SAFE_METHODS.has(method) && isTenantAdminPath(pathname)) {
    return {
      action: 'read',
      subject: 'TenantAdminApi',
      unauthenticatedMessage: 'Authentication required',
      forbiddenMessage: 'Insufficient role',
    }
  }

  if (SAFE_METHODS.has(method) && isGlobalAdminPath(pathname)) {
    return {
      action: 'read',
      subject: 'GlobalAdminApi',
      unauthenticatedMessage: 'Authentication required',
      forbiddenMessage: 'Insufficient role',
    }
  }

  return undefined
}

export function requiresAuthorizationCheck(pathname: string, method: string): boolean {
  return resolveRequirement(pathname, method) !== undefined
}

export function createAuthorizationAbility(
  principal: AuthorizationPrincipal,
  customPermissions?: DbPermission[]
) {
  const { can, build } = new AbilityBuilder(createMongoAbility)

  if (principal.isSuperAdmin || principal.isSuperAdminByEmail) {
    can('manage', 'all')
    return build()
  }

  if (principal.actorRole === 'admin') {
    can('mutate', 'GlobalAdminApi')
    can('read', 'GlobalAdminApi')
    can('read', 'GlobalAdminUsers')
    can('manage', 'GlobalAdminRoles')
    can('manage', 'GlobalAdminWebhooks')
    can('manage', 'GlobalAdminAssetsHardDelete')
  }

  if (principal.actorRole === 'editor') {
    can('mutate', 'GlobalAdminApi')
    can('read', 'GlobalAdminApi')
  }

  if (
    principal.tenantRole === 'owner' ||
    principal.tenantRole === 'admin'
  ) {
    can('mutate', 'TenantAdminApi')
    can('read', 'TenantAdminApi')
    can('read', 'TenantAdminUsers')
    can('read', 'TenantAdminAudit')
    can('manage', 'TenantAdminRoles')
    can('manage', 'TenantAdminWebhooks')
    can('manage', 'TenantAdminAssetsHardDelete')
  }

  if (principal.tenantRole === 'editor') {
    can('mutate', 'TenantAdminApi')
    can('read', 'TenantAdminApi')
  }

  if (principal.tenantRole === 'member') {
    can('read', 'TenantAdminApi')
  }

  // Apply custom permissions from database
  if (customPermissions && customPermissions.length > 0) {
    for (const perm of customPermissions) {
      const subject = mapDbSubjectToAuthorizationSubject(perm.subject)
      const action = mapDbActionToAuthorizationAction(perm.action)
      if (subject && action) {
        can(action, subject)
      }
    }
  }

  return build()
}

/** Direct database permission subject -> authorization subject. */
const DB_SUBJECT_EXACT_MAP: ReadonlyMap<string, AuthorizationSubject> = new Map<string, AuthorizationSubject>([
  ['TenantAdminApi', 'TenantAdminApi'],
  ['GlobalAdminApi', 'GlobalAdminApi'],
  ['TenantAdminRoles', 'TenantAdminRoles'],
  ['GlobalAdminRoles', 'GlobalAdminRoles'],
  ['TenantAdminWebhooks', 'TenantAdminWebhooks'],
  ['webhooks:*', 'TenantAdminWebhooks'],
  ['GlobalAdminWebhooks', 'GlobalAdminWebhooks'],
  ['TenantAdminAssetsHardDelete', 'TenantAdminAssetsHardDelete'],
  ['GlobalAdminAssetsHardDelete', 'GlobalAdminAssetsHardDelete'],
  ['*:*', 'collection:*'],
])

/**
 * Prefix rules, evaluated in order after the exact map. `webhooks:` and
 * `collection:*` must stay ahead of the `collection:` wildcard so a wildcard
 * grant does not collapse into the plain `collection` subject.
 */
const DB_SUBJECT_PREFIX_MAP: ReadonlyArray<readonly [string, AuthorizationSubject]> = [
  ['webhooks:', 'TenantAdminWebhooks'],
  ['collection:*', 'collection:*'],
  ['collection:', 'collection'],
  ['entry:', 'entry'],
  ['asset:', 'asset'],
  ['user:', 'user'],
  ['settings:', 'settings'],
]

/** Map database permission subject to authorization subject. */
function mapDbSubjectToAuthorizationSubject(dbSubject: string): AuthorizationSubject | null {
  const exactSubject = DB_SUBJECT_EXACT_MAP.get(dbSubject)
  if (exactSubject !== undefined) return exactSubject
  const prefixed = DB_SUBJECT_PREFIX_MAP.find(([prefix]) => dbSubject.startsWith(prefix))
  return prefixed?.[1] ?? null
}

/** Direct database permission action -> authorization action. */
const DB_ACTION_MAP: ReadonlyMap<string, AuthorizationAction> = new Map<string, AuthorizationAction>([
  ['manage', 'manage'],
  ['*', 'manage'],
  ['read', 'read'],
  ['mutate', 'mutate'],
  ['create', 'mutate'],
  ['update', 'mutate'],
  ['delete', 'mutate'],
  ['publish', 'mutate'],
])

/** Map database permission action to authorization action. */
function mapDbActionToAuthorizationAction(dbAction: string): AuthorizationAction | null {
  return DB_ACTION_MAP.get(dbAction) ?? null
}

export function defineAbilityForPrincipal(principal: AuthorizationPrincipal): AuthorizationAbility {
  return createAuthorizationAbility(principal)
}

export function authorizeApiRequest(input: {
  pathname: string
  method: string
  principal: AuthorizationPrincipal
  customPermissions?: DbPermission[]
}): AuthorizationDecision {
  const requirement = resolveRequirement(input.pathname, input.method)
  if (!requirement) return { allowed: true }

  if (!input.principal.actorId) {
    return {
      allowed: false,
      status: 401,
      code: 'UNAUTHORIZED',
      message: requirement.unauthenticatedMessage,
    }
  }

  const ability = createAuthorizationAbility(input.principal, input.customPermissions)
  if (ability.can(requirement.action, requirement.subject)) {
    return { allowed: true }
  }

  return {
    allowed: false,
    status: 403,
    code: 'FORBIDDEN',
    message: requirement.forbiddenMessage,
  }
}
