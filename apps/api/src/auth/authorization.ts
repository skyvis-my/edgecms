import { AbilityBuilder, createMongoAbility } from '@casl/ability'
import type { ActorRole, TenantActorRole } from './rbac'

export type AuthorizationAction = 'manage' | 'mutate' | 'read'
export type AuthorizationSubject =
  | 'all'
  | 'GlobalAdminApi'
  | 'TenantAdminApi'
  | 'GlobalAdminUsers'
  | 'TenantAdminUsers'
  | 'collection:*'
  | 'collection'
  | 'entry'
  | 'asset'
  | 'user'
  | 'settings'
  | 'webhooks'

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

// /api/mcp is NOT listed: the MCP controller performs its own auth (session or
// constant-time API key) plus a role gate; the plugin's JWT/session pre-check
// would 401 the documented X-EdgeCMS-API-Key flow before the controller runs.
const ADMIN_MUTATION_PREFIXES = ['/api/admin/', '/api/tenants/']
const TENANT_ADMIN_PATH = /^\/api\/tenants\/[^/]+\/api\/admin(?:\/|$)/
/**
 * Public GraphQL delivery endpoints. Query-only: mutations are not mounted here.
 * Authorization stays off this path deliberately, but that does NOT mean
 * unauthenticated readers see more than the REST public path does -- the resolvers
 * read through `entriesRepository.findVisibleByCollection`, the same predicate
 * /api/public uses (public status AND the publish/unpublish window, re-evaluated
 * per request, including the rule that a 'scheduled' row with no publishAt is not
 * public). Any other GraphQL-shaped path (e.g. under /api/admin/ or
 * /api/tenants/:slug/api/admin/) is NOT exempt.
 */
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

function resolveRequirement(
  pathname: string,
  method: string
): AuthorizationRequirement | undefined {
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

  if (principal.actorRole === 'admin') {
    can('mutate', 'GlobalAdminApi')
    can('read', 'GlobalAdminApi')
    can('read', 'GlobalAdminUsers')
  }

  if (principal.actorRole === 'editor') {
    can('mutate', 'GlobalAdminApi')
    can('read', 'GlobalAdminApi')
  }

  if (
    principal.tenantRole === 'owner' ||
    principal.tenantRole === 'admin' ||
    principal.tenantRole === 'editor'
  ) {
    can('mutate', 'TenantAdminApi')
    can('read', 'TenantAdminApi')
  }

  if (principal.tenantRole === 'member') {
    can('read', 'TenantAdminApi')
  }

  if (principal.tenantRole === 'owner' || principal.tenantRole === 'admin') {
    can('read', 'TenantAdminUsers')
  }

  // Apply custom permissions from database
  if (customPermissions && customPermissions.length > 0) {
    for (const perm of customPermissions) {
      // A row carrying conditions states a restriction this gate cannot evaluate
      // (no field/ownership predicates exist yet). Honouring it as a plain grant
      // would over-grant, so it grants nothing. `permissions.conditions` is
      // therefore write-refused at rbac.service.ts, not just ignored here.
      if (hasUnenforceableConditions(perm)) continue
      const subject = mapDbSubjectToAuthorizationSubject(perm.subject)
      const action = mapDbActionToAuthorizationAction(perm.action)
      if (subject && action) {
        can(action, subject)
      }
    }
  }

  return build()
}

/**
 * True when a permission row asserts a restriction the runtime cannot evaluate.
 * NULL / blank conditions mean "no restriction" and stay fully honoured, so only
 * hand-written or future rows are affected.
 */
export function hasUnenforceableConditions(perm: { conditions?: string | null }): boolean {
  return typeof perm.conditions === 'string' && perm.conditions.trim() !== ''
}


/**
 * The vocabulary of `permissions.subject` values this gate consumes.
 *
 * SINGLE SOURCE OF TRUTH: `mapDbSubjectToAuthorizationSubject` reads this table
 * and `isTenantAssignableDbSubject` validates writes against the same table, so
 * the writable set can never be wider than what the gate honours. Adding a new
 * resource here is a deliberate act; until then a tenant cannot pre-mint a
 * subject that silently starts granting on upgrade.
 */
type DbSubjectKind = {
  readonly prefix: string
  readonly instance: AuthorizationSubject
  readonly wildcard?: AuthorizationSubject
}

const DB_SUBJECT_KINDS: readonly DbSubjectKind[] = [
  { prefix: 'collection', instance: 'collection', wildcard: 'collection:*' },
  { prefix: 'entry', instance: 'entry' },
  { prefix: 'asset', instance: 'asset' },
  { prefix: 'user', instance: 'user' },
  { prefix: 'settings', instance: 'settings' },
  // builtin-roles.ts grants admin `webhooks:*`; unmapped until now, so the row
  // was stored and silently ignored. Nothing in resolveRequirement asserts
  // 'webhooks' yet, so this adds no reachable grant — it only stops the row
  // from being a lie.
  { prefix: 'webhooks', instance: 'webhooks' },
]

/**
 * Subjects `createAuthorizationAbility` asserts from the principal's own role.
 * A tenant must never be able to store one:
 * `TenantAdminApi`/`GlobalAdminApi` rows are already honoured by every
 * tenant-admin mutation (resolveRequirement) and by the AI-command gate in
 * commands/engine.ts, so minting one is privilege escalation, not a content
 * grant. Read-only legacy rows are still honoured (see the compat pin in
 * r3b-rbac-subject-allowlist.test.ts); the write path is what closes.
 */
const GATE_ASSERTED_SUBJECTS: readonly string[] = [
  'all',
  'GlobalAdminApi',
  'TenantAdminApi',
  'GlobalAdminUsers',
  'TenantAdminUsers',
]

const DB_ACTION_GRANTING = ['manage', '*', 'read', 'mutate', 'create', 'update', 'delete', 'publish'] as const

/** Pattern form of DB_SUBJECT_KINDS, for request-schema validation. */
export const DB_SUBJECT_PATTERN = `^(\\*:\\*|${DB_SUBJECT_KINDS.map((k) => `${escapeRe(k.prefix)}:.+`).join('|')})$`

/** Pattern form of the granting actions, for request-schema validation. */
export const DB_ACTION_PATTERN = `^(${DB_ACTION_GRANTING.map(escapeRe).join('|')})$`

/** Human-readable vocabulary for rejection messages. */
export function describeDbSubjectVocabulary(): string {
  return `*:* or one of ${DB_SUBJECT_KINDS.map((k) => `${k.prefix}:<slug|*>`).join(', ')}`
}

export function describeDbActionVocabulary(): string {
  return DB_ACTION_GRANTING.join(', ')
}

function escapeRe(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Map database permission subject to authorization subject. */
export function mapDbSubjectToAuthorizationSubject(dbSubject: string): AuthorizationSubject | null {
  // Direct mapping for API subjects
  if (dbSubject === 'TenantAdminApi') return 'TenantAdminApi'
  if (dbSubject === 'GlobalAdminApi') return 'GlobalAdminApi'
  if (dbSubject === '*:*') return 'collection:*'

  for (const kind of DB_SUBJECT_KINDS) {
    if (!dbSubject.startsWith(`${kind.prefix}:`)) continue
    return dbSubject.slice(kind.prefix.length + 1) === '*' && kind.wildcard
      ? kind.wildcard
      : kind.instance
  }
  return null
}

/** Map database permission action to authorization action. */
export function mapDbActionToAuthorizationAction(dbAction: string): AuthorizationAction | null {
  if (dbAction === 'manage' || dbAction === '*') return 'manage'
  if (dbAction === 'read') return 'read'
  if (dbAction === 'mutate') return 'mutate'
  if (dbAction === 'create' || dbAction === 'update' || dbAction === 'delete' || dbAction === 'publish') {
    return 'mutate'
  }
  return null
}

/**
 * Can a tenant store a permission row with this subject? True only when the gate
 * actually consumes the subject AND the subject is not one the gate reserves for
 * role identity. Unknown subjects therefore fail CLOSED both here (write) and in
 * `createAuthorizationAbility` (read), which keeps pre-existing rows readable
 * without ever widening access.
 */
export function isTenantAssignableDbSubject(dbSubject: string): boolean {
  if (GATE_ASSERTED_SUBJECTS.includes(dbSubject)) return false
  return mapDbSubjectToAuthorizationSubject(dbSubject) !== null
}

/** Can a tenant store a permission row with this action? */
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
