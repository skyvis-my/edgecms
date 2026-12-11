import { useQuery } from '@tanstack/react-query'
import { z } from 'zod'
import { edenGet } from '@/lib/eden-client'
import { userListSchema } from './data/schema'

const usersQuerySchema = z.object({
  users: userListSchema,
})

const usersKeys = {
  all: ['users'] as const,
  byTenant: (tenantSlug?: string) => ['users', tenantSlug ?? 'global'] as const,
}

export function useUsers(tenantSlug?: string) {
  return useQuery({
    queryKey: usersKeys.byTenant(tenantSlug),
    queryFn: async ({ signal }) => {
      const suffix = tenantSlug ? `?tenant=${encodeURIComponent(tenantSlug)}` : ''
      const users = await edenGet<unknown>(`/admin/users${suffix}`, { signal })
      return usersQuerySchema.parse({ users }).users
    },
    staleTime: 5 * 60 * 1000,
  })
}
