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

export function useUsers(tenantSlug?: string, options?: { enabled?: boolean }) {
  return useQuery({
    enabled: options?.enabled ?? true,
    queryKey: usersKeys.byTenant(tenantSlug),
    queryFn: async ({ signal }) => {
      // R5 P2 #53 (MAIN parity): walk pages (server clamp: perPage <= 100,
      // page * perPage <= 10000) instead of silently truncating at 100
      // users; a short page is the last page.
      const PAGE_SIZE = 100
      const all: unknown[] = []
      for (let page = 1; page <= 100; page++) {
        const params = new URLSearchParams({ page: String(page), perPage: String(PAGE_SIZE) })
        if (tenantSlug) params.set('tenant', tenantSlug)
        const users = await edenGet<unknown>(`/admin/users?${params.toString()}`, {
          signal,
          // PE-242: explicit tenantSlug -> tenant-mounted route gate.
          tenantSlug: tenantSlug ?? null,
        })
        const batch = Array.isArray(users) ? users : []
        all.push(...batch)
        if (batch.length < PAGE_SIZE) break
      }
      return usersQuerySchema.parse({ users: all }).users
    },
    // R5 P2 #53: member changes must surface promptly (MAIN parity 30s,
    // was 5 minutes).
    staleTime: 30 * 1000,
  })
}
