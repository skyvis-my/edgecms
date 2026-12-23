import { isSuperAdminEmail } from '@/auth/super-admin'
import type { Database } from '@/database/db'
import { usersRepository } from './users.repository'

type AdminUser = {
  id: string
  firstName: string
  lastName: string
  username: string
  email: string
  phoneNumber: string
  status: 'active' | 'inactive' | 'invited' | 'suspended'
  role: 'superadmin' | 'admin' | 'editor' | 'viewer'
  // R35 P2-8: raw tenant membership role (un-collapsed) for tenant-scoped
  // edit dialogs — `role` collapses owner->admin/member->editor.
  membershipRole: string | null
  createdAt: string
  updatedAt: string
}

function splitName(name: string): { firstName: string; lastName: string } {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length <= 1) {
    return { firstName: parts[0] ?? '', lastName: '' }
  }

  const [firstName, ...rest] = parts
  return {
    firstName: firstName ?? '',
    lastName: rest.join(' '),
  }
}

const EPOCH_ISO = new Date(0).toISOString()

function isoFromTimestamp(timestamp: number): string {
  return Number.isNaN(timestamp) ? EPOCH_ISO : new Date(timestamp).toISOString()
}

function toIsoDate(value: Date | string | number | null | undefined): string {
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'number') return new Date(value).toISOString()
  return typeof value === 'string' ? isoFromTimestamp(Date.parse(value)) : EPOCH_ISO
}

const ADMIN_ROLE_ALIASES: ReadonlyMap<string, AdminUser['role']> = new Map<string, AdminUser['role']>([
  ['owner', 'admin'],
  ['admin', 'admin'],
  ['member', 'editor'],
  ['editor', 'editor'],
  ['superadmin', 'superadmin'],
])

function mapRole(rawRole: string | null | undefined, isSuperAdmin: boolean): AdminUser['role'] {
  if (isSuperAdmin) return 'superadmin'
  return ADMIN_ROLE_ALIASES.get((rawRole ?? '').trim().toLowerCase()) ?? 'viewer'
}

function resolveAdminUserRole(
  globalRole: string | null | undefined,
  tenantRole: string | null | undefined,
  tenantScoped = false
): string | null | undefined {
  // user.role defaults to 'viewer' (notNull), so in a tenant-scoped listing
  // the membership role must win or a tenant owner shows as viewer. In the
  // global listing the global role wins (tenantRole is null-scoped there).
  return tenantScoped ? (tenantRole ?? globalRole) : (globalRole ?? tenantRole)
}

/**
 * Clamp listing pagination using the repo-wide window convention
 * (MAIN parity): perPage <= 100 and page * perPage <= 10000 to stop
 * unbounded OFFSET scans. R5 P2 #53: without paging the admin listing
 * silently truncated at the repository's 100-row default.
 */
export function clampAdminUserPage(
  page?: number,
  perPage?: number
): { page: number; perPage: number } {
  const rawPerPage = Number.isFinite(perPage) ? Math.floor(perPage as number) : 100
  const clampedPerPage = Math.min(100, Math.max(1, rawPerPage || 100))
  const maxPage = Math.max(1, Math.floor(10000 / clampedPerPage))
  const rawPage = Number.isFinite(page) ? Math.floor(page as number) : 1
  const clampedPage = Math.min(Math.max(1, rawPage || 1), maxPage)
  return { page: clampedPage, perPage: clampedPerPage }
}

export const usersService = {
  async findAdminUsers(
    db: Database,
    options: { tenantId?: string; superAdminEmails: string[]; page?: number; perPage?: number }
  ): Promise<AdminUser[]> {
    const { page, perPage } = clampAdminUserPage(options.page, options.perPage)
    const rows = await usersRepository.findForAdminListing(db, options.tenantId, {
      limit: perPage,
      offset: (page - 1) * perPage,
    })
    const seen = new Set<string>()
    const users: AdminUser[] = []

    for (const row of rows) {
      if (seen.has(row.id)) continue
      seen.add(row.id)

      const { firstName, lastName } = splitName(row.name)
      const isSuperAdmin = isSuperAdminEmail(row.email, options.superAdminEmails, row.emailVerified)
      const username = row.email.includes('@') ? (row.email.split('@')[0] ?? row.email) : row.email

      users.push({
        id: row.id,
        firstName,
        lastName,
        username,
        email: row.email,
        phoneNumber: '',
        status: 'active',
        role: mapRole(resolveAdminUserRole(row.globalRole, row.tenantRole, !!options.tenantId), isSuperAdmin),
        membershipRole: row.tenantRole ?? null,
        createdAt: toIsoDate(row.createdAt),
        updatedAt: toIsoDate(row.updatedAt),
      })
    }

    return users
  },
}
