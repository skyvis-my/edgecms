import { Eye, FileText, Shield, UserCheck } from 'lucide-react'
import type { UserStatus } from './schema'

export const callTypes = new Map<UserStatus, string>([
  ['active', 'bg-teal-100/30 text-teal-900 dark:text-teal-200 border-teal-200'],
  ['inactive', 'bg-neutral-300/40 border-neutral-300'],
  ['invited', 'bg-sky-200/40 text-sky-900 dark:text-sky-100 border-sky-300'],
  [
    'suspended',
    'bg-destructive/10 dark:bg-destructive/50 text-destructive dark:text-primary border-destructive/10',
  ],
])

export const roles = [
  {
    label: 'Superadmin',
    value: 'superadmin',
    icon: Shield,
  },
  {
    label: 'Admin',
    value: 'admin',
    icon: UserCheck,
  },
  {
    label: 'Editor',
    value: 'editor',
    icon: FileText,
  },
  {
    label: 'Viewer',
    value: 'viewer',
    icon: Eye,
  },
] as const

export type UserRoleOption = (typeof roles)[number] | (typeof tenantScopedRoles)[number]

// R7 P1 (MAIN parity): tenant-role vocabulary is owner/admin/member
// (tenants/api TENANT_USER_ROLES + server VALID_ROLES); the previous
// admin/editor/viewer values threw in parseTenantUserRole client-side.
export const tenantScopedRoles = [
  {
    label: 'Admin',
    value: 'admin',
    icon: UserCheck,
  },
  {
    label: 'Member',
    value: 'member',
    icon: FileText,
  },
  {
    label: 'Owner',
    value: 'owner',
    icon: Eye,
  },
] as const
