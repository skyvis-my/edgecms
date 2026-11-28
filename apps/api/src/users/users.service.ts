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

/** Normalized role aliases for the admin user listing. */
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
  tenantRole: string | null | undefined
): string | null | undefined {
  return globalRole ?? tenantRole
}

export const usersService = {
  async findAdminUsers(
    db: Database,
    options: { tenantId?: string; superAdminEmails: string[] }
  ): Promise<AdminUser[]> {
    const rows = await usersRepository.findForAdminListing(db, options.tenantId)
    const seen = new Set<string>()
    const users: AdminUser[] = []

    for (const row of rows) {
      if (seen.has(row.id)) continue
      seen.add(row.id)

      const { firstName, lastName } = splitName(row.name)
      const isSuperAdmin = options.superAdminEmails.includes(row.email.toLowerCase())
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

    return users
  },
}
