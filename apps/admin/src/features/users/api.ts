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
      // NOTE: the backend currently returns the full user list without
      // server-side tenant filtering; tenantSlug only scopes the cache key
      // (client-side filtering happens at the call site). The query param
      // below future-proofs server filtering without breaking current behavior.
      const suffix = tenantSlug ? `?tenant=${encodeURIComponent(tenantSlug)}` : ''
      const users = await edenGet<unknown>(`/admin/users${suffix}`)
      return usersQuerySchema.parse({ users }).users
    },
    staleTime: 5 * 60 * 1000,
  })
}
