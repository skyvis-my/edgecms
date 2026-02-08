import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { z } from 'zod'
import { edenDelete, edenGet, edenPost, edenPut } from '@/lib/eden-client'
import { userListSchema } from './data/schema'

const usersQuerySchema = z.object({
  users: userListSchema,
})

export const usersKeys = {
  all: ['users'] as const,
  byTenant: (tenantSlug?: string) => ['users', tenantSlug ?? 'global'] as const,
}

export function useUsers(tenantSlug?: string) {
  return useQuery({
    queryKey: usersKeys.byTenant(tenantSlug),
    queryFn: async () => {
      const users = await edenGet<unknown>('/admin/users')
      return usersQuerySchema.parse({ users }).users
    },
  })
}

export function useInviteUser(tenantSlug?: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: { userId: string; role: string }) => {
      if (!tenantSlug) {
        throw new Error('Invites require a tenant context')
      }
      return edenPost(`/admin/tenants/${tenantSlug}/users`, input)
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: usersKeys.byTenant(tenantSlug) })
    },
  })
}

export function useUpdateTenantUserRole(tenantSlug?: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: { userId: string; role: string }) => {
      if (!tenantSlug) {
        throw new Error('Role updates require a tenant context')
      }
      return edenPut(`/admin/tenants/${tenantSlug}/users/${input.userId}`, { role: input.role })
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: usersKeys.byTenant(tenantSlug) })
    },
  })
}

export function useRemoveTenantUser(tenantSlug?: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (userId: string) => {
      if (!tenantSlug) {
        throw new Error('Delete requires a tenant context')
      }
      return edenDelete(`/admin/tenants/${tenantSlug}/users/${userId}`)
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: usersKeys.byTenant(tenantSlug) })
    },
  })
}
