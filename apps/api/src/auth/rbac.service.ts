import type { Database } from '@/database/db'
import type { ServiceResult } from '@/shared/types/result'
import { permissions, roles } from '@/database/schema'
import {
  BUILTIN_PERMISSIONS,
  buildBuiltInSeedRows,
  type BuiltInRoleName,
} from './builtin-roles'
import type { NewPermission } from './rbac.repository'
import { rbacRepository } from './rbac.repository'
import {
  isTenantAssignableDbAction,
  isTenantAssignableDbSubject,
} from './authorization'

interface CreateRoleInput {
  name: string
  description?: string
  baseRole?: BuiltInRoleName
  permissions?: Array<{ subject: string; action: string }>
}

type RoleWithPermissionCount = RoleRow & { permissionCount: number }

type RoleRow = import('./rbac.repository').RoleRow

function batchCapable(db: Database) {
  return db as unknown as {
    batch?: (queries: Parameters<Database['batch']>[0]) => ReturnType<Database['batch']>
  }
}
const PERMS_CACHE_TTL_MS = 60_000
// Per-client cache (WeakMap): scope to the underlying D1 client (`$client`),
// NOT the drizzle wrapper — `createDb` allocates a fresh wrapper per call,
// so keying by the wrapper missed on every cross-request read and the SaaS
// invalidation deletes below hit empty maps (W4-02). Wrappers without
// `$client` (test fakes) fall back to themselves.
const permsCache = new WeakMap<
  object,
  Map<string, { expiresAt: number; perms: Array<{ subject: string; action: string; conditions?: string | null }> }>
>()

function permsCacheScope(db: Database): object {
  const client = (db as unknown as { $client?: unknown }).$client
  if ((typeof client === 'object' && client !== null) || typeof client === 'function') {
    return client
  }
  return db as unknown as object
}

const BUILT_IN_ROLE_NAMES: BuiltInRoleName[] = ['viewer', 'editor', 'admin', 'owner']
const BUILT_IN_ROLE_DESCRIPTIONS: Record<BuiltInRoleName, string> = {
  viewer: 'Can read content only',
  editor: 'Can create, edit, and publish content',
  admin: 'Can manage all content and users',
  owner: 'Full access to all resources',
}

// Narrower than the batch pattern on purpose: other constraint failures must still throw here.
const UNIQUE_ROLE_ERROR = 'UNIQUE constraint failed'
const UNIQUE_BATCH_ERROR = /unique|UNIQUE|SQLITE_CONSTRAINT/i

type BatchSeedOutcome = 'done' | 'row-by-row'

function isUniqueBatchError(err: unknown): boolean {
  return err instanceof Error && UNIQUE_BATCH_ERROR.test(err.message)
}

function buildPermissionRow(
  roleId: string,
  perm: { subject: string; action: string },
  now: string
): NewPermission {
  return {
    id: crypto.randomUUID(),
    roleId,
    subject: perm.subject,
    action: perm.action,
    conditions: null,
    createdAt: now,
  }
}

async function batchSeedBuiltInRoles(
  db: Database,
  tenantId: string
): Promise<BatchSeedOutcome> {
  const batched = batchCapable(db)
  if (typeof batched.batch !== 'function') return 'row-by-row'
  if (typeof rbacRepository.findRolesByTenant !== 'function') return 'row-by-row'

  const existing = await rbacRepository.findRolesByTenant(db, tenantId)
  if (existing.length >= BUILT_IN_ROLE_NAMES.length) return 'done'
  if (existing.length > 0) return 'row-by-row'

  const now = new Date().toISOString()
  const { roleRows, permRows } = buildBuiltInSeedRows(tenantId, now)
  try {
    await batched.batch([db.insert(roles).values(roleRows), db.insert(permissions).values(permRows)])
  } catch (err) {
    if (!isUniqueBatchError(err)) throw err
    return 'row-by-row'
  }
  return 'done'
}

async function seedRolePermissions(
  db: Database,
  roleId: string,
  roleName: BuiltInRoleName,
  now: string
): Promise<void> {
  const perms = BUILTIN_PERMISSIONS[roleName]
  if (perms.length === 0) return

  if (typeof rbacRepository.createPermissions === 'function') {
    await rbacRepository.createPermissions(db, perms.map((perm) => buildPermissionRow(roleId, perm, now)))
    return
  }

  for (const perm of perms) {
    await rbacRepository.createPermission(db, buildPermissionRow(roleId, perm, now))
  }
}

async function seedRole(
  db: Database,
  tenantId: string,
  roleName: BuiltInRoleName,
  now: string
): Promise<void> {
  const existing = await rbacRepository.findRoleByTenantAndName(db, tenantId, roleName)
  if (existing) return

  let role
  try {
    role = await rbacRepository.createRole(db, {
      id: crypto.randomUUID(),
      tenantId,
      name: roleName,
      description: BUILT_IN_ROLE_DESCRIPTIONS[roleName],
      isDefault: roleName === 'viewer',
      createdAt: now,
      updatedAt: now,
    })
  } catch (err) {
    if (err instanceof Error && err.message.includes(UNIQUE_ROLE_ERROR)) return
    throw err
  }

  await seedRolePermissions(db, role.id, roleName, now)
}

/** R11 P1-11 (MAIN parity): refuse permission tuples the gate reserves
 * for role identity (or cannot consume) at write time. */
function findUnassignablePermission(
  perms: Array<{ subject: string; action: string }> | undefined
): string | null {
  for (const perm of perms ?? []) {
    if ('conditions' in (perm as Record<string, unknown>)) {
      return "Permission 'conditions' are not supported: the authorization gate cannot evaluate them. Remove the field."
    }
    if (typeof perm.subject !== 'string' || perm.subject.length === 0) {
      return 'Permission subject is required'
    }
    if (!isTenantAssignableDbSubject(perm.subject)) {
      return `Permission subject '${perm.subject}' is not usable by the authorization gate`
    }
    if (typeof perm.action !== 'string' || perm.action.length === 0) {
      return `Permission action is required for subject '${perm.subject}'`
    }
    if (!isTenantAssignableDbAction(perm.action)) {
      return `Permission action '${perm.action}' is not usable by the authorization gate`
    }
  }
  return null
}

export const rbacService = {
  async seedBuiltInRoles(db: Database, tenantId: string): Promise<void> {
    if (await batchSeedBuiltInRoles(db, tenantId) === 'done') return

    const now = new Date().toISOString()
    for (const roleName of BUILT_IN_ROLE_NAMES) {
      await seedRole(db, tenantId, roleName, now)
    }
  },

  async getRolesForTenant(
    db: Database,
    tenantId: string
  ): Promise<ServiceResult<RoleWithPermissionCount[]>> {
    const roles = await rbacRepository.findRolesByTenant(db, tenantId)
    const countsMap =
      typeof rbacRepository.findPermissionCountsByTenant === 'function'
        ? await rbacRepository.findPermissionCountsByTenant(db, tenantId)
        : new Map<string, number>(
            await Promise.all(
              roles.map(
                async (role): Promise<[string, number]> => [
                  role.id,
                  (await rbacRepository.findPermissionsByRole(db, role.id)).length,
                ]
              )
            )
          )

    const rolesWithCounts: RoleWithPermissionCount[] = roles.map((role) => ({
      ...role,
      permissionCount: countsMap.get(role.id) ?? 0,
    }))

    return { success: true, data: rolesWithCounts }
  },

  async getEffectivePermissions(
    db: Database,
    tenantId: string,
    roleName: string
  ): Promise<ServiceResult<Array<{ subject: string; action: string; conditions?: string | null }>>> {
    const cacheKey = `${tenantId}:${roleName}`
    const cached = permsCache.get(permsCacheScope(db))?.get(cacheKey)
    if (cached && cached.expiresAt > Date.now()) {
      return { success: true, data: cached.perms }
    }
    const role = await rbacRepository.findRoleByTenantAndName(db, tenantId, roleName)
    if (!role) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Role '${roleName}' not found for tenant` },
      }
    }

    const permissions = await rbacRepository.findPermissionsByRole(db, role.id)
    const data = permissions.map((p) => ({
      subject: p.subject,
      action: p.action,
      conditions: p.conditions,
    }))
    const scope = permsCacheScope(db)
    let scoped = permsCache.get(scope)
    if (!scoped) {
      scoped = new Map()
      permsCache.set(scope, scoped)
    }
    scoped.set(cacheKey, { expiresAt: Date.now() + PERMS_CACHE_TTL_MS, perms: data })
    if (scoped.size > 2048) {
      // Bound the per-client map: sweep expired entries on overflow, and
      // fail open to a cold cache rather than growing without limit.
      const now = Date.now()
      for (const [key, entry] of scoped) {
        if (entry.expiresAt <= now) scoped.delete(key)
      }
      if (scoped.size > 2048) scoped.clear()
    }
    return { success: true, data }
  },

  async canPerformAction(
    db: Database,
    tenantId: string,
    roleName: string,
    subject: string,
    action: string
  ): Promise<ServiceResult<boolean>> {
    const result = await this.getEffectivePermissions(db, tenantId, roleName)
    if (!result.success) return result

    const permissions = result.data
    const canPerform = permissions.some(
      (p) => this._permissionMatches(p.subject, p.action, subject, action)
    )

    return { success: true, data: canPerform }
  },

  async createCustomRole(
    db: Database,
    tenantId: string,
    input: CreateRoleInput
  ): Promise<ServiceResult<RoleRow>> {
    const unassignable = findUnassignablePermission(input.permissions)
    if (unassignable) {
      return { success: false, error: { code: 'VALIDATION_ERROR', message: unassignable } }
    }

    const existing = await rbacRepository.findRoleByTenantAndName(db, tenantId, input.name)
    if (existing) {
      return {
        success: false,
        error: {
          code: 'CONFLICT',
          message: `Role '${input.name}' already exists for tenant`,
        },
      }
    }

    const now = new Date().toISOString()
    const id = crypto.randomUUID()

    let role
    try {
      role = await rbacRepository.createRole(db, {
        id,
        tenantId,
        name: input.name,
        description: input.description ?? null,
        isDefault: false,
        createdAt: now,
        updatedAt: now,
      })
    } catch (err) {
      if (err instanceof Error && err.message.includes('UNIQUE constraint failed')) {
        return {
          success: false,
          error: {
            code: 'CONFLICT',
            message: `Role '${input.name}' already exists for tenant`,
          },
        }
      }
      throw err
    }

    if (input.permissions && input.permissions.length > 0) {
      if (typeof rbacRepository.createPermissions === 'function') {
        await rbacRepository.createPermissions(
          db,
          input.permissions.map((perm) => ({
            id: crypto.randomUUID(),
            roleId: role.id,
            subject: perm.subject,
            action: perm.action,
            conditions: null,
            createdAt: now,
          }))
        )
      } else {
        for (const perm of input.permissions) {
          await rbacRepository.createPermission(db, {
            id: crypto.randomUUID(),
            roleId: role.id,
            subject: perm.subject,
            action: perm.action,
            conditions: null,
            createdAt: now,
          })
        }
      }
    }

    return { success: true, data: role }
  },

  async deleteCustomRole(
    db: Database,
    tenantId: string,
    roleId: string
  ): Promise<ServiceResult<{ id: string }>> {
    const role = await rbacRepository.findRoleByTenantAndId(db, tenantId, roleId)
    if (!role) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Role '${roleId}' not found` },
      }
    }

    const builtInRoles: BuiltInRoleName[] = ['viewer', 'editor', 'admin', 'owner']
    if (builtInRoles.includes(role.name as BuiltInRoleName)) {
      return {
        success: false,
        error: {
          code: 'FORBIDDEN',
          message: `Cannot delete built-in role '${role.name}'`,
        },
      }
    }

    // R15 P2-30: refuse while members still carry this role name.
    const assignmentCount = await rbacRepository.countRoleAssignments(db, tenantId, role.name)
    if (assignmentCount > 0) {
      return {
        success: false,
        error: {
          code: 'CONFLICT',
          message: `Role '${role.name}' is assigned to ${assignmentCount} member(s); reassign them before deleting`,
        },
      }
    }

    const deleted = await rbacRepository.deleteRole(db, tenantId, roleId)
    if (!deleted) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Role '${roleId}' not found` },
      }
    }

    return { success: true, data: { id: roleId } }
  },

  async updateRole(
    db: Database,
    tenantId: string,
    roleId: string,
    updates: { name?: string; description?: string }
  ): Promise<ServiceResult<RoleRow>> {
    const existing = await rbacRepository.findRoleByTenantAndId(db, tenantId, roleId)
    if (!existing) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Role '${roleId}' not found` },
      }
    }

    const builtInRoles: BuiltInRoleName[] = ['viewer', 'editor', 'admin', 'owner']
    if (builtInRoles.includes(existing.name as BuiltInRoleName) && updates.name) {
      return {
        success: false,
        error: {
          code: 'FORBIDDEN',
          message: 'Cannot rename built-in roles',
        },
      }
    }

    // R11 P2-106 (MAIN parity): renaming onto an existing tenant role name
    // is a CONFLICT, not an uncaught UNIQUE 500.
    if (updates.name && updates.name !== existing.name) {
      const clash = await rbacRepository.findRoleByTenantAndName(db, tenantId, updates.name)
      if (clash && clash.id !== roleId) {
        return {
          success: false,
          error: {
            code: 'CONFLICT',
            message: `Role '${updates.name}' already exists for tenant`,
          },
        }
      }
    }

    const updated = await rbacRepository.updateRole(db, tenantId, roleId, {
      ...(updates.name && { name: updates.name }),
      ...(updates.description !== undefined && { description: updates.description }),
      updatedAt: new Date().toISOString(),
    })

    if (!updated) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Role '${roleId}' not found` },
      }
    }

    // R15 P2-30: sweep name-based assignments onto the new name so
    // members keep their role across the rename.
    if (updated.name !== existing.name) {
      await rbacRepository.renameRoleAssignments(db, tenantId, existing.name, updated.name)
    }

    return { success: true, data: updated }
  },

  _permissionMatches(
    permSubject: string,
    permAction: string,
    requestedSubject: string,
    requestedAction: string
  ): boolean {
    const actionMatches =
      permAction === requestedAction ||
      permAction === 'manage' ||
      permAction === '*'

    if (!actionMatches) return false

    if (permSubject === '*:*' || permSubject === requestedSubject) {
      return true
    }

    if (permSubject.endsWith(':*')) {
      const permPrefix = permSubject.split(':')[0]
      const requestedPrefix = requestedSubject.split(':')[0]
      if (permPrefix === requestedPrefix) {
        return true
      }
    }

    if (permSubject === requestedSubject) {
      return true
    }

    return false
  },
}
