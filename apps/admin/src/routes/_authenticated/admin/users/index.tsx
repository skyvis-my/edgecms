import { createFileRoute } from '@tanstack/react-router'
import z from 'zod'
import { UsersPage } from '@/features/users'
import { roles } from '@/features/users/data/data'
import { hasGlobalAdminAccess } from '@/lib/admin-role'

const usersSearchSchema = z.object({
  page: z.number().optional().catch(1),
  pageSize: z.number().optional().catch(10),
  status: z
    .array(
      z.union([
        z.literal('active'),
        z.literal('inactive'),
        z.literal('invited'),
        z.literal('suspended'),
      ])
    )
    .optional()
    .catch([]),
  role: z
    .array(z.enum(roles.map((r) => r.value as (typeof roles)[number]['value'])))
    .optional()
    .catch([]),
  username: z.string().optional().catch(''),
})

export const Route = createFileRoute('/_authenticated/admin/users/')({
  validateSearch: usersSearchSchema,
  component: AdminUsersPage,
})

function AdminUsersPage() {
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const { user } = Route.useRouteContext()
  // Mirror GlobalAdminUsers (super-admin or global admin); API stays authoritative.
  const canViewUsers = hasGlobalAdminAccess(user?.role)

  return (
    <UsersPage
      search={search}
      navigate={navigate}
      tenantSlug={undefined}
      canViewUsers={canViewUsers}
    />
  )
}
