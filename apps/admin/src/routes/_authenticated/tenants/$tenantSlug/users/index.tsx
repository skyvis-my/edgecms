import { createFileRoute } from '@tanstack/react-router'
import z from 'zod'
import { UsersPage } from '@/features/users'
import { tenantScopedRoles } from '@/features/users/data/data'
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
  beforeLoad: ({ location, preload }) => {
    requireActiveTenantSlug(location.href, { preload })
  },
  validateSearch: usersSearchSchema,
  component: TenantUsersPage,
})

function TenantUsersPage() {
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const { tenantSlug } = Route.useParams()

  return (
    <UsersPage
      search={search}
      navigate={navigate}
      roleOptions={tenantScopedRoles}
      tenantSlug={tenantSlug}
    />
  )
}
