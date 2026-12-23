import { createDb, type Database } from '@/database/db'
import type { Env } from '@/env'
import { hasSuperAdminRole, isSuperAdminEmail, parseSuperAdminEmails } from '@/auth/super-admin'
import { usersRepository } from '@/users/users.repository'
import type { TenantContext } from '@/tenants/tenant-context'
import { verifyTenantMembership } from '@/tenants/tenant-context'
import { AUDIT_GLOBAL_SCOPE } from './audit-chain'

type AuditUser = { id: string; email?: string | null; emailVerified?: boolean | null; role?: unknown }

const TENANT_AUDIT_ROLES = new Set(['owner', 'admin'])

export function getAuditDb(workerEnv: Pick<Env, 'DB'> | undefined, fallback: Database): Database {
  return workerEnv?.DB ? createDb(workerEnv.DB) : fallback
}

export function isSuperAdminUser(user: AuditUser | undefined, workerEnv: Partial<Env>): boolean {
  if (!user) return false
  if (hasSuperAdminRole(user.role)) return true
  return isSuperAdminEmail(
    user.email ?? undefined,
    parseSuperAdminEmails(workerEnv.SUPER_ADMIN_EMAILS),
    user.emailVerified
  )
}

export type AuditScopeAccess =
  | { allowed: true; scope: string }
  | { allowed: false; status: 401 | 403; code: 'UNAUTHORIZED' | 'FORBIDDEN'; message: string }

export async function resolveAuditScopeAccess(input: {
  user: AuditUser | undefined
  tenantCtx: TenantContext | undefined
  workerEnv: Partial<Env>
  db: Database
}): Promise<AuditScopeAccess> {
  const { user, tenantCtx, workerEnv, db } = input
  if (!user?.id) {
    return { allowed: false, status: 401, code: 'UNAUTHORIZED', message: 'Authentication required' }
  }
  const superAdmin =
    (hasSuperAdminRole(user.role) &&
      hasSuperAdminRole(
        await usersRepository.findRoleById(db, user.id).catch(() => undefined)
      )) ||
    isSuperAdminUser({ ...user, role: undefined }, workerEnv)

  if (!tenantCtx?.tenant) {
    return superAdmin
      ? { allowed: true, scope: AUDIT_GLOBAL_SCOPE }
      : forbidden('Super-admin access required')
  }

  if (superAdmin) return { allowed: true, scope: tenantCtx.tenant.id }

  const role = await verifyTenantMembership(db, user.id, tenantCtx.tenant.id)
  if (role && TENANT_AUDIT_ROLES.has(role)) {
    return { allowed: true, scope: tenantCtx.tenant.id }
  }
  return forbidden('Tenant owner or admin access required')
}

function forbidden(message: string): AuditScopeAccess {
  return { allowed: false, status: 403, code: 'FORBIDDEN', message }
}
