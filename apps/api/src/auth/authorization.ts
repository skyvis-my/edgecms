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

export type AuthorizationAbility = ReturnType<typeof buildAuthorizationAbilityUncached>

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

const PUBLIC_GRAPHQL_PATH = /^\/api(?:\/tenants\/[^/]+\/api)?\/graphql\/?$/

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
  if (PUBLIC_GRAPHQL_PATH.test(pathname)) return false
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

// R41 PE-48: safe-method reads of roles/webhooks were falling through
// to the generic TenantAdminApi read (any member could enumerate).
function isRolesReadPath(pathname: string, method: string): boolean {
  if (!SAFE_METHODS.has(method)) return false
  return (
    pathname.startsWith('/api/admin/roles') ||
    /^\/api\/tenants\/[^/]+\/api\/admin\/roles(?:\/|$)/.test(pathname)
  )
}

function isWebhooksReadPath(pathname: string, method: string): boolean {
  if (!SAFE_METHODS.has(method)) return false
  return (
    pathname.startsWith('/api/admin/webhooks') ||
    /^\/api\/tenants\/[^/]+\/api\/admin\/webhooks(?:\/|$)/.test(pathname)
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

const UNAUTHENTICATED_MESSAGE = 'Authentication required'
const TENANT_FORBIDDEN_MESSAGE = 'Tenant owner or admin access required'
const ADMIN_FORBIDDEN_MESSAGE = 'Admin access required'
const INSUFFICIENT_ROLE_MESSAGE = 'Insufficient role'

function staticRequirement(
  action: AuthorizationAction,
  subject: AuthorizationSubject,
  forbiddenMessage: string
): AuthorizationRequirement {
  return {
    action,
    subject,
    unauthenticatedMessage: UNAUTHENTICATED_MESSAGE,
    forbiddenMessage,
  }
}

function tenantScopedRequirement(
  pathname: string,
  action: AuthorizationAction,
  tenantSubject: AuthorizationSubject,
  globalSubject: AuthorizationSubject
): AuthorizationRequirement {
  const isTenant = isTenantScopedPath(pathname)
  return {
    action,
    subject: isTenant ? tenantSubject : globalSubject,
    unauthenticatedMessage: UNAUTHENTICATED_MESSAGE,
    forbiddenMessage: isTenant ? TENANT_FORBIDDEN_MESSAGE : ADMIN_FORBIDDEN_MESSAGE,
  }
}

function adminApiRequirement(
  pathname: string,
  action: AuthorizationAction
): AuthorizationRequirement {
  const isTenant = isTenantScopedPath(pathname)
  return {
    action,
    subject: isTenant ? 'TenantAdminApi' : 'GlobalAdminApi',
    unauthenticatedMessage: UNAUTHENTICATED_MESSAGE,
    forbiddenMessage: INSUFFICIENT_ROLE_MESSAGE,
  }
}

type AuthorizationRule = {
  matches: (pathname: string, method: string) => boolean
  requirement: (pathname: string) => AuthorizationRequirement
}

function forSafeMethods(isPath: (pathname: string) => boolean) {
  return (pathname: string, method: string) => SAFE_METHODS.has(method) && isPath(pathname)
}

const AUTHORIZATION_RULES: readonly AuthorizationRule[] = [
  {
    matches: isAssetHardDeletePath,
    requirement: (pathname) =>
      tenantScopedRequirement(
        pathname,
        'manage',
        'TenantAdminAssetsHardDelete',
        'GlobalAdminAssetsHardDelete'
      ),
  },
  {
    matches: isRolesReadPath,
    requirement: (pathname) =>
      tenantScopedRequirement(pathname, 'read', 'TenantAdminRoles', 'GlobalAdminRoles'),
  },
  {
    matches: isWebhooksReadPath,
    requirement: (pathname) =>
      tenantScopedRequirement(pathname, 'read', 'TenantAdminWebhooks', 'GlobalAdminWebhooks'),
  },
  {
    matches: isRolesMutationPath,
    requirement: (pathname) =>
      tenantScopedRequirement(pathname, 'manage', 'TenantAdminRoles', 'GlobalAdminRoles'),
  },
  {
    matches: isWebhooksMutationPath,
    requirement: (pathname) =>
      tenantScopedRequirement(pathname, 'manage', 'TenantAdminWebhooks', 'GlobalAdminWebhooks'),
  },
  {
    matches: isTenantAdminAuditPath,
    requirement: () => staticRequirement('read', 'TenantAdminAudit', TENANT_FORBIDDEN_MESSAGE),
  },
  {
    matches: isTenantAdminUsersPath,
    requirement: () => staticRequirement('read', 'TenantAdminUsers', 'Tenant admin access required'),
  },
  {
    matches: isGlobalAdminUsersPath,
    requirement: () => staticRequirement('read', 'GlobalAdminUsers', ADMIN_FORBIDDEN_MESSAGE),
  },
  {
    matches: isAdminMutationPath,
    requirement: (pathname) => adminApiRequirement(pathname, 'mutate'),
  },
  {
    matches: forSafeMethods(isTenantAdminPath),
    requirement: () => staticRequirement('read', 'TenantAdminApi', INSUFFICIENT_ROLE_MESSAGE),
  },
  {
    matches: forSafeMethods(isGlobalAdminPath),
    requirement: () => staticRequirement('read', 'GlobalAdminApi', INSUFFICIENT_ROLE_MESSAGE),
  },
]

function resolveRequirement(
  pathname: string,
  method: string
): AuthorizationRequirement | undefined {
  for (const rule of AUTHORIZATION_RULES) {
    if (rule.matches(pathname, method)) return rule.requirement(pathname)
  }
  return undefined
}

export function requiresAuthorizationCheck(pathname: string, method: string): boolean {
  return resolveRequirement(pathname, method) !== undefined
}

type AbilityGrant = readonly [AuthorizationAction, AuthorizationSubject]

function globalRoleGrants(actorRole?: ActorRole): readonly AbilityGrant[] {
  if (actorRole === 'admin') {
    return [
      ['mutate', 'GlobalAdminApi'],
      ['read', 'GlobalAdminApi'],
      ['read', 'GlobalAdminUsers'],
      ['manage', 'GlobalAdminRoles'],
      ['manage', 'GlobalAdminWebhooks'],
      ['manage', 'GlobalAdminAssetsHardDelete'],
    ]
  }

  if (actorRole === 'editor') {
    return [
      ['mutate', 'GlobalAdminApi'],
      ['read', 'GlobalAdminApi'],
      // R41 PE-48: editor read access to roles/webhooks surfaces (global mount).
      ['read', 'GlobalAdminRoles'],
      ['read', 'GlobalAdminWebhooks'],
    ]
  }

  return []
}

function tenantRoleGrants(tenantRole?: TenantActorRole): readonly AbilityGrant[] {
  if (tenantRole === 'owner' || tenantRole === 'admin') {
    return [
      ['mutate', 'TenantAdminApi'],
      ['read', 'TenantAdminApi'],
      ['read', 'TenantAdminUsers'],
      ['read', 'TenantAdminAudit'],
      ['manage', 'TenantAdminRoles'],
      ['manage', 'TenantAdminWebhooks'],
      ['manage', 'TenantAdminAssetsHardDelete'],
    ]
  }

  if (tenantRole === 'editor') {
    return [
      ['mutate', 'TenantAdminApi'],
      ['read', 'TenantAdminApi'],
      // R41 PE-48: editors read roles/webhooks config; members do not.
      ['read', 'TenantAdminRoles'],
      ['read', 'TenantAdminWebhooks'],
    ]
  }

  if (tenantRole === 'member') {
    return [['read', 'TenantAdminApi']]
  }

  return []
}

function customPermissionGrants(
  customPermissions?: readonly DbPermission[]
): readonly AbilityGrant[] {
  const grants: AbilityGrant[] = []
  for (const perm of customPermissions ?? []) {
    // A row carrying conditions states a restriction this gate cannot evaluate
    // (no field/ownership predicates exist yet). Honouring it as a plain grant
    // would over-grant, so it grants nothing (MAIN parity).
    if (typeof perm.conditions === 'string' && perm.conditions.trim() !== '') continue
    const subject = mapDbSubjectToAuthorizationSubject(perm.subject)
    const action = mapDbActionToAuthorizationAction(perm.action)
    if (subject && action) grants.push([action, subject])
  }
  return grants
}

const MAX_CACHED_ABILITIES = 256
const authorizationAbilityCache = new Map<string, AuthorizationAbility>()

function authorizationAbilityCacheKey(
  principal: AuthorizationPrincipal,
  customPermissions?: DbPermission[]
): string {
  const perms =
    customPermissions && customPermissions.length > 0
      ? JSON.stringify(customPermissions.map((perm) => [perm.subject, perm.action, perm.conditions ?? '']))
      : ''
  // JSON keying: a role string containing NUL/JSON metacharacters must
  // never shift segment boundaries and collide with another principal's
  // cached ability.
  return JSON.stringify([
    principal.isSuperAdmin ? '1' : '0',
    principal.isSuperAdminByEmail ? '1' : '0',
    principal.actorRole ?? '',
    principal.tenantRole ?? '',
    perms,
  ])
}

/**
 * Ability construction runs on every authorized request (the security plugin
 * and the command engine each build one). The built ability depends only on
 * the principal's role/super-admin flags and the custom permission rows, so
 * it is memoized on exactly those inputs; `actorId` deliberately does not
 * bust the cache. Built abilities are immutable for read checks.
 */
export function createAuthorizationAbility(
  principal: AuthorizationPrincipal,
  customPermissions?: DbPermission[]
): AuthorizationAbility {
  const key = authorizationAbilityCacheKey(principal, customPermissions)
  const cached = authorizationAbilityCache.get(key)
  if (cached) return cached
  const ability = buildAuthorizationAbilityUncached(principal, customPermissions)
  if (authorizationAbilityCache.size >= MAX_CACHED_ABILITIES) {
    const oldest = authorizationAbilityCache.keys().next().value
    if (oldest !== undefined) authorizationAbilityCache.delete(oldest)
  }
  authorizationAbilityCache.set(key, ability)
  return ability
}

function buildAuthorizationAbilityUncached(
  principal: AuthorizationPrincipal,
  customPermissions?: DbPermission[]
) {
  const { can, build } = new AbilityBuilder(createMongoAbility)

  if (principal.isSuperAdmin || principal.isSuperAdminByEmail) {
    can('manage', 'all')
    return build()
  }

  const grants = [
    ...globalRoleGrants(principal.actorRole),
    ...tenantRoleGrants(principal.tenantRole),
    ...customPermissionGrants(customPermissions),
  ]

  for (const [action, subject] of grants) {
    can(action, subject)
  }

  return build()
}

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

const DB_SUBJECT_PREFIX_MAP: ReadonlyArray<readonly [string, AuthorizationSubject]> = [
  ['webhooks:', 'TenantAdminWebhooks'],
  ['collection:*', 'collection:*'],
  ['collection:', 'collection'],
  ['entry:', 'entry'],
  ['asset:', 'asset'],
  ['user:', 'user'],
  ['settings:', 'settings'],
]

function mapDbSubjectToAuthorizationSubject(dbSubject: string): AuthorizationSubject | null {
  const exactSubject = DB_SUBJECT_EXACT_MAP.get(dbSubject)
  if (exactSubject !== undefined) return exactSubject
  const prefixed = DB_SUBJECT_PREFIX_MAP.find(([prefix]) => dbSubject.startsWith(prefix))
  return prefixed?.[1] ?? null
}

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

function mapDbActionToAuthorizationAction(dbAction: string): AuthorizationAction | null {
  return DB_ACTION_MAP.get(dbAction) ?? null
}

/**
 * R11 P1-11 (MAIN parity): subjects a tenant may STORE on a custom role.
 * Derived from the gate's own mapper: anything the gate asserts for role
 * identity (the TenantAdmin and GlobalAdmin subjects) or cannot map is refused at write
 * time, so a stored row can never silently widen into a gate grant.
 */
const GATE_ASSERTED_AUTHORIZATION_SUBJECTS: ReadonlySet<string> = new Set([
  'TenantAdminApi',
  'GlobalAdminApi',
  'TenantAdminRoles',
  'GlobalAdminRoles',
  'TenantAdminWebhooks',
  'GlobalAdminWebhooks',
  'TenantAdminAssetsHardDelete',
  'GlobalAdminAssetsHardDelete',
])

export function isTenantAssignableDbSubject(dbSubject: string): boolean {
  if (dbSubject === 'all' || dbSubject === '*') return false
  const mapped = mapDbSubjectToAuthorizationSubject(dbSubject)
  if (!mapped) return false
  return !GATE_ASSERTED_AUTHORIZATION_SUBJECTS.has(mapped)
}

export function isTenantAssignableDbAction(dbAction: string): boolean {
  return mapDbActionToAuthorizationAction(dbAction) !== null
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
