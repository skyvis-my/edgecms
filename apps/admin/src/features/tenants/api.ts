import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { z } from 'zod'
import { DEFAULT_ASSET_ALLOWED_MIME_TYPES } from '@/features/assets/file-policy'
import {
  appendListItem,
  filterListItems,
  mapListItems,
  patchDetail,
  restoreQuerySnapshot,
  snapshotDetailQuery,
  snapshotListQuery,
} from '@/features/sync/query-cache-optimistic'
import { type OfflineMutationDescriptor, useOfflineMutation } from '@/features/sync/use-offline-mutation'
import { edenDelete, edenGet, edenPost, edenPut } from '@/lib/eden-client'
import { getCurrentTenantSlug, setCurrentTenantSlug } from '@/lib/tenant-storage'

export const tenantsKeys = {
  all: ['tenants'] as const,
  detail: (slug: string) => ['tenants', slug] as const,
  current: ['tenant-current'] as const,
}

export const TENANT_STATUSES = ['pending', 'active', 'suspended', 'disabled'] as const
export type TenantStatus = (typeof TENANT_STATUSES)[number]
export const TENANT_USER_ROLES = ['owner', 'admin', 'member'] as const
export type TenantUserRole = (typeof TENANT_USER_ROLES)[number]
const tenantUserRoleSchema = z.enum(TENANT_USER_ROLES)

export type TenantUser = {
  id: string
  email: string
  name: string
  role: TenantUserRole
}

export type Tenant = {
  id: string
  name: string
  slug: string
  status: TenantStatus
  localeCatalog: string[]
  targetUrl?: string | null
  corsOrigin?: string | null
  mediaUploadMaxBytes: number
  mediaUploadMaxDimension: number
  mediaAllowedMimeTypes: string[]
  createdAt: string
  updatedAt: string
  userCount?: number
  /** Caller's membership role when loaded via /me/tenants. */
  role?: string
}

export type TenantDetail = Tenant & {
  users: TenantUser[]
}

type CreateTenantInput = {
  name: string
  slug: string
  localeCatalog?: string[]
  targetUrl?: string | null
  corsOrigin?: string | null
  mediaUploadMaxBytes?: number
  mediaUploadMaxDimension?: number
  mediaAllowedMimeTypes?: string[]
}

type UpdateTenantInput = Partial<CreateTenantInput> & {
  status?: TenantStatus
}

type AddTenantUserInput = {
  userId: string
  role: TenantUserRole
}

function parseTenantUserRole(role: string): TenantUserRole {
  const parsed = tenantUserRoleSchema.safeParse(role)
  if (!parsed.success) {
    throw new Error('Invalid tenant role')
  }
  return parsed.data
}

function buildOptimisticTenant(input: CreateTenantInput): Tenant {
  const now = new Date().toISOString()
  return {
    id: `offline-${crypto.randomUUID()}`,
    name: input.name,
    slug: input.slug,
    status: 'active',
    localeCatalog: input.localeCatalog ?? ['en'],
    targetUrl: input.targetUrl ?? null,
    corsOrigin: input.corsOrigin ?? null,
    mediaUploadMaxBytes: input.mediaUploadMaxBytes ?? 5 * 1024 * 1024,
    mediaUploadMaxDimension: input.mediaUploadMaxDimension ?? 2048,
    mediaAllowedMimeTypes: input.mediaAllowedMimeTypes ?? [...DEFAULT_ASSET_ALLOWED_MIME_TYPES],
    createdAt: now,
    updatedAt: now,
    userCount: 0,
  }
}

const createTenantDescriptor: OfflineMutationDescriptor<CreateTenantInput> = {
  method: 'POST',
  path: () => '/admin/tenants',
  body: (input) => input,
}

const updateTenantDescriptor: OfflineMutationDescriptor<{
  slug: string
  input: UpdateTenantInput
}> = {
  method: 'PUT',
  path: ({ slug }) => `/admin/tenants/${encodeURIComponent(slug)}`,
  body: ({ input }) => input,
}

const deleteTenantDescriptor: OfflineMutationDescriptor<string> = {
  method: 'DELETE',
  path: (slug) => `/admin/tenants/${encodeURIComponent(slug)}`,
}

const addTenantUserDescriptor: OfflineMutationDescriptor<{
  slug: string
  input: AddTenantUserInput
}> = {
  method: 'POST',
  path: ({ slug }) => `/admin/tenants/${encodeURIComponent(slug)}/users`,
  body: ({ input }) => ({
    ...input,
    role: parseTenantUserRole(input.role),
  }),
}

const removeTenantUserDescriptor: OfflineMutationDescriptor<{ slug: string; userId: string }> = {
  method: 'DELETE',
  path: ({ slug, userId }) => `/admin/tenants/${encodeURIComponent(slug)}/users/${encodeURIComponent(userId)}`,
}

const updateTenantUserRoleDescriptor: OfflineMutationDescriptor<{
  slug: string
  userId: string
  role: TenantUserRole
}> = {
  method: 'PUT',
  path: ({ slug, userId }) => `/admin/tenants/${encodeURIComponent(slug)}/users/${encodeURIComponent(userId)}`,
  body: ({ role }) => ({ role }),
}

export { getCurrentTenantSlug, setCurrentTenantSlug }

export function useCurrentTenantSlug() {
  return useQuery({
    queryKey: tenantsKeys.current,
    queryFn: () => getCurrentTenantSlug(),
    staleTime: Number.POSITIVE_INFINITY,
  })
}

export type TenantsQueryOptions = {
  refetchInterval?: number | false
}

// Polling is opt-in per observer: the dashboard passes a 60s interval so a
// failed tenant fetch recovers on the next poll (and on reconnect), while
// other surfaces keep the default no-poll behaviour with the 10-minute
// stale time below.
export function useTenants(enabled = true, options?: TenantsQueryOptions) {
  const refetchInterval = options?.refetchInterval ?? false
  return useQuery({
    // /admin/tenants is global. Reuse only within the current login.
    meta: { dashboardReuseMs: 60_000 },
    queryKey: tenantsKeys.all,
    queryFn: async ({ signal }) => edenGet<Tenant[]>('/admin/tenants', { signal }),
    enabled,
    staleTime: refetchInterval || 10 * 60 * 1000,
    refetchInterval,
    ...(refetchInterval ? { refetchOnReconnect: true as const } : {}),
  })
}

export function useMyTenants(userId: unknown) {
  const workspaceUserId = typeof userId === 'string' ? userId : null
  return useQuery({
    queryKey: [...tenantsKeys.all, 'mine', workspaceUserId],
    staleTime: 60_000,
    queryFn: ({ signal }) => edenGet<Tenant[]>('/me/tenants', { signal }),
    enabled: !!workspaceUserId,
  })
}

export function useTenant(slug: string) {
  return useQuery({
    queryKey: tenantsKeys.detail(slug),
    queryFn: async ({ signal }) => edenGet<TenantDetail>(`/admin/tenants/${encodeURIComponent(slug)}`, { signal }),
    enabled: !!slug,
    staleTime: 10 * 60 * 1000,
  })
}

export function useCreateTenant() {
  return useOfflineMutation<Tenant, CreateTenantInput, { previousTenants: Tenant[] }>({
    descriptor: createTenantDescriptor,
    runOnline: (input) => edenPost<Tenant>('/admin/tenants', input),
    buildOfflineResult: (_queryClient, input) => buildOptimisticTenant(input),
    onMutateOptimistic: async (queryClient, input) => {
      const previousTenants = await snapshotListQuery<Tenant>(queryClient, tenantsKeys.all)
      appendListItem(queryClient, tenantsKeys.all, buildOptimisticTenant(input))
      return { previousTenants }
    },
    onRollbackOptimistic: (queryClient, context) => {
      if (context?.previousTenants) {
        restoreQuerySnapshot(queryClient, tenantsKeys.all, context.previousTenants)
      }
    },
    onMutationSuccess: (queryClient) => {
      queryClient.invalidateQueries({ queryKey: tenantsKeys.all })
    },
  })
}

export function useUpdateTenant() {
  return useOfflineMutation<
    Tenant,
    { slug: string; input: UpdateTenantInput },
    { previousTenants: Tenant[]; previousDetail: TenantDetail | null; slug: string }
  >({
    descriptor: updateTenantDescriptor,
    runOnline: ({ slug, input }) => edenPut<Tenant>(`/admin/tenants/${encodeURIComponent(slug)}`, input),
    buildOfflineResult: (queryClient, { slug, input }) => {
      const cached = queryClient.getQueryData<TenantDetail>(tenantsKeys.detail(slug))
      return {
        ...(cached ?? buildOptimisticTenant({ name: slug, slug })),
        ...input,
        slug,
        updatedAt: new Date().toISOString(),
      } as Tenant
    },
    onMutateOptimistic: async (queryClient, { slug, input }) => {
      const previousTenants = await snapshotListQuery<Tenant>(queryClient, tenantsKeys.all)
      const previousDetail = await snapshotDetailQuery<TenantDetail>(
        queryClient,
        tenantsKeys.detail(slug)
      )

      mapListItems(queryClient, tenantsKeys.all, (tenant: Tenant) =>
        tenant.slug === slug ? { ...tenant, ...input, updatedAt: new Date().toISOString() } : tenant
      )
      patchDetail(queryClient, tenantsKeys.detail(slug), (detail: TenantDetail) => ({
        ...detail,
        ...input,
        updatedAt: new Date().toISOString(),
      }))

      return { previousTenants, previousDetail, slug }
    },
    onRollbackOptimistic: (queryClient, context) => {
      if (context?.previousTenants) {
        restoreQuerySnapshot(queryClient, tenantsKeys.all, context.previousTenants)
      }
      if (context?.slug && context.previousDetail) {
        restoreQuerySnapshot(queryClient, tenantsKeys.detail(context.slug), context.previousDetail)
      }
    },
    onMutationSuccess: (queryClient, data) => {
      queryClient.invalidateQueries({ queryKey: tenantsKeys.all })
      queryClient.invalidateQueries({ queryKey: tenantsKeys.detail(data.slug) })
    },
  })
}

export function useDeleteTenant() {
  return useOfflineMutation<void, string, { previousTenants: Tenant[] }>({
    descriptor: deleteTenantDescriptor,
    runOnline: (slug) => edenDelete(`/admin/tenants/${encodeURIComponent(slug)}`),
    buildOfflineResult: () => undefined,
    onMutateOptimistic: async (queryClient, slug) => {
      const previousTenants = await snapshotListQuery<Tenant>(queryClient, tenantsKeys.all)
      filterListItems(queryClient, tenantsKeys.all, (tenant: Tenant) => tenant.slug !== slug)
      return { previousTenants }
    },
    onRollbackOptimistic: (queryClient, context) => {
      if (context?.previousTenants) {
        restoreQuerySnapshot(queryClient, tenantsKeys.all, context.previousTenants)
      }
    },
    onMutationSuccess: (queryClient) => {
      queryClient.invalidateQueries({ queryKey: tenantsKeys.all })
    },
  })
}

// R33 P2 (#13): signup-invite client (SAAS parity) — PUB already ships the
// /api/admin/invites backend; the dialog previously called useAddTenantUser
// with the email AS userId and claimed an invite was sent.
type CreateSignupInviteInput = {
  email: string
  tenantSlug: string
  tenantRole: TenantUserRole
  customRoleId?: string | null
  expiresInHours?: number
}

type SignupInviteResult = {
  token: string
  signUpPath: string
  emailed: boolean
  invite: {
    id: string
    email: string
    tenantRole: string | null
    customRoleId: string | null
    expiresAt: string
    status: string
  }
}

export function useCreateSignupInvite() {
  const queryClient = useQueryClient()
  return useMutation({
    // R41 PE-96: call the tenant-scoped invite route (added in
    // tenants.controller.ts) — the global /admin/invites route is
    // super-admin-only. PUB invites carry no customRoleId.
    mutationFn: (input: CreateSignupInviteInput) =>
      edenPost<SignupInviteResult>(`/admin/tenants/${encodeURIComponent(input.tenantSlug)}/invites`, {
        email: input.email,
        role: parseTenantUserRole(input.tenantRole),
        expiresInHours: input.expiresInHours,
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['users'] })
    },
  })
}

export function useAddTenantUser() {
  return useOfflineMutation<
    TenantUser,
    { slug: string; input: AddTenantUserInput },
    { previousDetail: TenantDetail | null; slug: string }
  >({
    descriptor: addTenantUserDescriptor,
    runOnline: ({ slug, input }) =>
      edenPost<TenantUser>(`/admin/tenants/${encodeURIComponent(slug)}/users`, {
        ...input,
        role: parseTenantUserRole(input.role),
      }),
    buildOfflineResult: (_queryClient, { input }) => ({
      id: input.userId,
      email: '',
      name: '',
      role: parseTenantUserRole(input.role),
    }),
    onMutateOptimistic: async (queryClient, { slug, input }) => {
      const role = parseTenantUserRole(input.role)
      const previousDetail = await snapshotDetailQuery<TenantDetail>(
        queryClient,
        tenantsKeys.detail(slug)
      )
      patchDetail(queryClient, tenantsKeys.detail(slug), (detail: TenantDetail) => ({
        ...detail,
        users: [...detail.users, { id: input.userId, email: '', name: '', role }],
      }))
      return { previousDetail, slug }
    },
    onRollbackOptimistic: (queryClient, context) => {
      if (context?.slug && context.previousDetail) {
        restoreQuerySnapshot(queryClient, tenantsKeys.detail(context.slug), context.previousDetail)
      }
    },
    onMutationSuccess: (queryClient, _data, variables) => {
      queryClient.invalidateQueries({ queryKey: tenantsKeys.detail(variables.slug) })
    },
  })
}

export function useRemoveTenantUser() {
  return useOfflineMutation<
    void,
    { slug: string; userId: string },
    { previousDetail: TenantDetail | null; slug: string }
  >({
    descriptor: removeTenantUserDescriptor,
    runOnline: ({ slug, userId }) => edenDelete(`/admin/tenants/${encodeURIComponent(slug)}/users/${encodeURIComponent(userId)}`),
    buildOfflineResult: () => undefined,
    onMutateOptimistic: async (queryClient, { slug, userId }) => {
      const previousDetail = await snapshotDetailQuery<TenantDetail>(
        queryClient,
        tenantsKeys.detail(slug)
      )
      patchDetail(queryClient, tenantsKeys.detail(slug), (detail: TenantDetail) => ({
        ...detail,
        users: detail.users.filter((user) => user.id !== userId),
      }))
      return { previousDetail, slug }
    },
    onRollbackOptimistic: (queryClient, context) => {
      if (context?.slug && context.previousDetail) {
        restoreQuerySnapshot(queryClient, tenantsKeys.detail(context.slug), context.previousDetail)
      }
    },
    onMutationSuccess: (queryClient, _data, variables) => {
      queryClient.invalidateQueries({ queryKey: tenantsKeys.detail(variables.slug) })
    },
  })
}

export function useUpdateTenantUserRole() {
  return useOfflineMutation<
    TenantUser,
    { slug: string; userId: string; role: TenantUserRole },
    { previousDetail: TenantDetail | null; slug: string }
  >({
    descriptor: updateTenantUserRoleDescriptor,
    runOnline: ({ slug, userId, role }) =>
      edenPut<TenantUser>(`/admin/tenants/${encodeURIComponent(slug)}/users/${encodeURIComponent(userId)}`, { role }),
    buildOfflineResult: (_queryClient, { userId, role }) => ({
      id: userId,
      email: '',
      name: '',
      role,
    }),
    onMutateOptimistic: async (queryClient, { slug, userId, role }) => {
      const previousDetail = await snapshotDetailQuery<TenantDetail>(
        queryClient,
        tenantsKeys.detail(slug)
      )
      patchDetail(queryClient, tenantsKeys.detail(slug), (detail: TenantDetail) => ({
        ...detail,
        users: detail.users.map((u) => (u.id === userId ? { ...u, role } : u)),
      }))
      return { previousDetail, slug }
    },
    onRollbackOptimistic: (queryClient, context) => {
      if (context?.slug && context.previousDetail) {
        restoreQuerySnapshot(queryClient, tenantsKeys.detail(context.slug), context.previousDetail)
      }
    },
    onMutationSuccess: (queryClient, _data, variables) => {
      queryClient.invalidateQueries({ queryKey: tenantsKeys.detail(variables.slug) })
      queryClient.invalidateQueries({ queryKey: ['users'] })
    },
  })
}
