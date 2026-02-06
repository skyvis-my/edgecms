import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { apiClient } from '@/lib/api-client'

/**
 * Query key factory for tenants
 */
export const tenantKeys = {
  all: ['tenants'] as const,
  detail: (slug: string) => ['tenants', slug] as const,
  current: ['tenant-current'] as const,
}

/**
 * Type definitions for tenant entities
 */
export type TenantStatus = 'active' | 'suspended'

export type TenantUser = {
  id: string
  email: string
  name: string
  role: string
}

export type Tenant = {
  id: string
  name: string
  slug: string
  status: TenantStatus
  createdAt: string
  updatedAt: string
  userCount?: number
}

export type TenantDetail = Tenant & {
  users: TenantUser[]
}

export type CreateTenantInput = {
  name: string
  slug: string
  status?: TenantStatus
}

export type UpdateTenantInput = Partial<CreateTenantInput>

export type AddTenantUserInput = {
  userId: string
  role: string
}

/**
 * Get the current active tenant slug from localStorage
 */
export function getCurrentTenantSlug(): string | null {
  return localStorage.getItem('edgecms:active-tenant')
}

/**
 * Set the current active tenant slug in localStorage
 */
export function setCurrentTenantSlug(slug: string | null) {
  if (slug) {
    localStorage.setItem('edgecms:active-tenant', slug)
  } else {
    localStorage.removeItem('edgecms:active-tenant')
  }
}

/**
 * Hook to get the current tenant slug from localStorage
 */
export function useCurrentTenantSlug() {
  return useQuery({
    queryKey: tenantKeys.current,
    queryFn: () => getCurrentTenantSlug(),
    staleTime: Number.POSITIVE_INFINITY,
  })
}

/**
 * Hook to fetch all tenants (super-admin only)
 */
export function useTenants() {
  return useQuery({
    queryKey: tenantKeys.all,
    queryFn: async () => {
      const data = await apiClient.get<Tenant[]>('/admin/tenants')
      return data.data as Tenant[]
    },
  })
}

/**
 * Hook to fetch a single tenant by slug
 */
export function useTenant(slug: string) {
  return useQuery({
    queryKey: tenantKeys.detail(slug),
    queryFn: async () => {
      const data = await apiClient.get<TenantDetail>(`/admin/tenants/${slug}`)
      return data.data as TenantDetail
    },
    enabled: !!slug,
  })
}

/**
 * Hook to create a new tenant
 */
export function useCreateTenant() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (input: CreateTenantInput) => {
      const data = await apiClient.post<Tenant>('/admin/tenants', input)
      return data.data as Tenant
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: tenantKeys.all })
    },
  })
}

/**
 * Hook to update an existing tenant
 */
export function useUpdateTenant() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({ slug, input }: { slug: string; input: UpdateTenantInput }) => {
      const data = await apiClient.put<Tenant>(`/admin/tenants/${slug}`, input)
      return data.data as Tenant
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: tenantKeys.all })
      queryClient.invalidateQueries({ queryKey: tenantKeys.detail(data.slug) })
    },
  })
}

/**
 * Hook to delete a tenant
 */
export function useDeleteTenant() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (slug: string) => {
      await apiClient.delete(`/admin/tenants/${slug}`)
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: tenantKeys.all })
    },
  })
}

/**
 * Hook to add a user to a tenant
 */
export function useAddTenantUser() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({ slug, input }: { slug: string; input: AddTenantUserInput }) => {
      const data = await apiClient.post<TenantUser>(`/admin/tenants/${slug}/users`, input)
      return data.data as TenantUser
    },
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({ queryKey: tenantKeys.detail(variables.slug) })
    },
  })
}

/**
 * Hook to remove a user from a tenant
 */
export function useRemoveTenantUser() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({ slug, userId }: { slug: string; userId: string }) => {
      await apiClient.delete(`/admin/tenants/${slug}/users/${userId}`)
    },
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({ queryKey: tenantKeys.detail(variables.slug) })
    },
  })
}
