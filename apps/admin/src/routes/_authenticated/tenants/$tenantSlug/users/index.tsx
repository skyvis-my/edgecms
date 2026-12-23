import { createFileRoute } from '@tanstack/react-router'
import z from 'zod'
import { UsersPage } from '@/features/users'
import { tenantScopedRoles } from '@/features/users/data/data'
import { useMyTenants } from '@/features/tenants/api'
import { hasGlobalAdminAccess } from '@/lib/admin-role'
import { requireActiveTenantSlug } from '@/lib/tenant-route'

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
    .array(
      z.enum(tenantScopedRoles.map((r) => r.value as (typeof tenantScopedRoles)[number]['value']))
    )
    .optional()
    .catch([]),
  username: z.string().optional().catch(''),
})

export const Route = createFileRoute('/_authenticated/tenants/$tenantSlug/users/')({
  beforeLoad: ({ location }) => {
    requireActiveTenantSlug(location.href)
  },
  validateSearch: usersSearchSchema,
  component: TenantUsersPage,
})

function TenantUsersPage() {
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const { tenantSlug } = Route.useParams()
  const { user } = Route.useRouteContext()
  const userId = (user as { id?: unknown } | undefined)?.id
  // Membership role from /me/tenants: the tenant-detail route is
  // super-admin-only, so pure tenant owner/admins were locked out here.
  const { data: myTenants, isLoading } = useMyTenants(userId)
  // Mirror TenantAdminUsers (tenant owner/admin) plus global principals;
  // the API stays authoritative, this only pre-gates page + query.
  const globalPrivileged = hasGlobalAdminAccess(user?.role)
  const workspace = myTenants?.find((w) => w.slug === tenantSlug)
  const tenantRole = workspace?.role?.trim().toLowerCase()
  // MAIN parity: a KNOWN-inactive tenant fails closed here instead of
  // passing the gate into tenant.middleware's 403 on the query itself.
  const knownInactive = workspace !== undefined && workspace.status !== 'active'
  const canViewUsers =
    !knownInactive && (globalPrivileged || tenantRole === 'owner' || tenantRole === 'admin')

  if (!globalPrivileged && isLoading) {
    return <p className='p-6 text-muted-foreground'>Loading…</p>
  }

  return (
    <UsersPage
      search={search}
      navigate={navigate}
      roleOptions={tenantScopedRoles}
      tenantSlug={tenantSlug}
      canViewUsers={canViewUsers}
    />
  )
}
