import { useQuery } from '@tanstack/react-query'
import { z } from 'zod'
import { edenGet } from '@/lib/eden-client'
import { currentTenantQueryKey, tenantQueryKey } from '@/lib/tenant-query-key'
import { userListSchema } from './data/schema'

const usersQuerySchema = z.object({
  users: userListSchema,
})

// Tenant-scoped key factory. `byTenant` keeps the explicit-slug variant for
// the tenant users page; `null` is the global (super-admin) scope.
export const usersKeys = {
  get all() {
    return currentTenantQueryKey('users')
  },
  byTenant: (tenantSlug?: string) => tenantQueryKey(tenantSlug ?? null, 'users'),
}

export function useUsers(tenantSlug?: string) {
  return useQuery({
    queryKey: usersKeys.byTenant(tenantSlug),
    queryFn: async () => {
      // Tenant scoping is enforced server-side: with an active tenant the
      // eden client routes this through /tenants/:slug/admin/users (tenant
      // middleware + membership checks), and the explicit `tenant` query
      // param is validated by the backend (membership or super-admin) even
      // on the global route. The list is rendered as returned — no
      // client-side tenant filtering is applied here.
      const suffix = tenantSlug ? `?tenant=${encodeURIComponent(tenantSlug)}` : ''
      const users = await edenGet<unknown>(`/admin/users${suffix}`)
      return usersQuerySchema.parse({ users }).users
    },
    staleTime: 5 * 60 * 1000,
  })
}
