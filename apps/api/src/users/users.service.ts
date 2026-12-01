import { isSuperAdminEmail } from '@/auth/super-admin'
import type { Database } from '@/database/db'
import { usersRepository } from './users.repository'

export type AdminUser = {
  id: string
  firstName: string
  lastName: string
  username: string
  email: string
  phoneNumber: string
  status: 'active' | 'inactive' | 'invited' | 'suspended'
  role: 'superadmin' | 'admin' | 'editor' | 'viewer'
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

function toIsoDate(value: Date | string | number | null | undefined): string {
  if (value instanceof Date) {
    return value.toISOString()
  }
  if (typeof value === 'number') {
    return new Date(value).toISOString()
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString()
    }
  }
  return new Date(0).toISOString()
}

function mapRole(rawRole: string | null | undefined, isSuperAdmin: boolean): AdminUser['role'] {
  if (isSuperAdmin) return 'superadmin'
  if (!rawRole) return 'viewer'

  const normalizedRole = rawRole.trim().toLowerCase()
  if (normalizedRole === 'owner' || normalizedRole === 'admin') return 'admin'
  if (normalizedRole === 'member' || normalizedRole === 'editor') return 'editor'
  if (normalizedRole === 'superadmin') return 'superadmin'
  return 'viewer'
}

function resolveAdminUserRole(
  globalRole: string | null | undefined,
  tenantRole: string | null | undefined
): string | null | undefined {
  return globalRole ?? tenantRole
}

/**
 * Clamp listing pagination using the repo-wide window convention
 * (see entries.service / public.controller): perPage <= 100 and
 * page * perPage <= 10000 to stop unbounded OFFSET scans.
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

export type AdminUserListResult = {
  users: AdminUser[]
  page: number
  perPage: number
  total: number
  hasMore: boolean
}

export const usersService = {
  async findAdminUsers(
    db: Database,
    options: { tenantId?: string; superAdminEmails: string[]; page?: number; perPage?: number }
  ): Promise<AdminUserListResult> {
    const { page, perPage } = clampAdminUserPage(options.page, options.perPage)
    const [rows, total] = await Promise.all([
      usersRepository.findForAdminListing(db, options.tenantId, {
        limit: perPage,
        offset: (page - 1) * perPage,
      }),
      usersRepository.countForAdminListing(db, options.tenantId),
    ])
    const seen = new Set<string>()
    const users: AdminUser[] = []

    for (const row of rows) {
      if (seen.has(row.id)) continue
      seen.add(row.id)

      const { firstName, lastName } = splitName(row.name)
      // Was a raw `superAdminEmails.includes(row.email.toLowerCase())`, i.e. a
      // second implementation of the grant that skipped the verification check
      // entirely. Route through the shared predicate so the rule lives once.
      const isSuperAdmin = isSuperAdminEmail(row, options.superAdminEmails)
      const username = row.email.includes('@') ? (row.email.split('@')[0] ?? row.email) : row.email

      users.push({
        id: row.id,
        firstName,
        lastName,
        username,
        email: row.email,
        phoneNumber: '',
        status: 'active',
        role: mapRole(resolveAdminUserRole(row.globalRole, row.tenantRole), isSuperAdmin),
        createdAt: toIsoDate(row.createdAt),
        updatedAt: toIsoDate(row.updatedAt),
      })
    }

    return { users, page, perPage, total, hasMore: page * perPage < total }
  },
}
