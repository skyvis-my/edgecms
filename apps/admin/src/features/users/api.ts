import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { z } from 'zod'
import { edenGet } from '@/lib/eden-client'
import { currentTenantQueryKey, tenantQueryKey } from '@/lib/tenant-query-key'
import { userListSchema } from './data/schema'

/**
 * The API clamps `perPage` to 100 (apps/api/src/users/users.service.ts
 * clampAdminUserPage), so this is both the default and the ceiling for the
 * listing window.
 */
export const USERS_MAX_PER_PAGE = 100

const usersPaginationSchema = z.object({
  page: z.number(),
  perPage: z.number(),
  total: z.number(),
  hasMore: z.boolean(),
})

const usersPageSchema = z.object({
  users: userListSchema,
  pagination: usersPaginationSchema,
})

export type UsersPageResult = z.infer<typeof usersPageSchema>
export type UsersPagination = z.infer<typeof usersPaginationSchema>

// Tenant-scoped key factory. `byTenant` is the invalidation prefix used by
// other features (see features/tenants/api.ts); `page` is the per-window cache
// key and always starts with `byTenant`.
export const usersKeys = {
  get all() {
    return currentTenantQueryKey('users')
  },
  byTenant: (tenantSlug?: string) => tenantQueryKey(tenantSlug ?? null, 'users'),
  page: (tenantSlug?: string, page = 1, perPage = USERS_MAX_PER_PAGE) => [
    ...tenantQueryKey(tenantSlug ?? null, 'users'),
    'page',
    { page, perPage },
  ],
}

export function useUsers(
  tenantSlug?: string,
  options?: { page?: number; perPage?: number }
) {
  const page = options?.page ?? 1
  const perPage = options?.perPage ?? USERS_MAX_PER_PAGE

  return useQuery({
    queryKey: usersKeys.page(tenantSlug, page, perPage),
    queryFn: async ({ signal }): Promise<UsersPageResult> => {
      // Tenant scoping is enforced server-side: with an active tenant the
      // eden client routes this through /tenants/:slug/admin/users (tenant
      // middleware + membership checks), and the explicit `tenant` query
      // param is validated by the backend (membership or super-admin) even
      // on the global route. The list is rendered as returned — no
      // client-side tenant filtering is applied here.
      //
      // The window is requested from the server: the endpoint returns one
      // page plus a real total, so members past the window stay reachable.
      const params = new URLSearchParams()
      if (tenantSlug) params.set('tenant', tenantSlug)
      params.set('page', String(page))
      params.set('perPage', String(perPage))

      const response = await edenGet<{ data?: unknown; pagination?: unknown }>(
        `/admin/users?${params.toString()}`,
        { signal }
      )

      return usersPageSchema.parse({
        users: response.data,
        pagination: response.pagination,
      })
    },
    staleTime: 30 * 1000,
    placeholderData: keepPreviousData,
  })
}
