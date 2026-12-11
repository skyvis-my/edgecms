import { useQuery, type QueryClient } from '@tanstack/react-query'
import { entriesKeys } from '@/features/entries/api/entries-api'
import { type OfflineMutationDescriptor, useOfflineMutation } from '@/features/sync/use-offline-mutation'
import { edenGet, edenPost } from '@/lib/eden-client'
import { currentTenantQueryKey } from '@/lib/tenant-query-key'

/**
 * Query key factory for versions (tenant-scoped).
 * `all` is a getter so the active tenant is read at call time, not module load.
 */
export const versionsKeys = {
  get all() {
    return currentTenantQueryKey('versions')
  },
  lists: () => [...versionsKeys.all, 'list'],
  list: (entryId: string, page?: number) => [...versionsKeys.lists(), entryId, page],
  details: () => [...versionsKeys.all, 'detail'],
  detail: (entryId: string, versionId: string) => [...versionsKeys.details(), entryId, versionId],
  diff: (entryId: string, v1: string, v2: string) =>
    [...versionsKeys.all, 'diff', entryId, v1, v2],
}

/**
 * Type definitions for version history
 */
export type EntryVersion = {
  id: string
  entryId: string
  version: number
  data: Record<string, unknown>
  slug: string
  status: string
  createdAt: string
  createdBy: string | null
  changeSummary?: string
}

export type VersionDiff = {
  field: string
  before: unknown
  after: unknown
  action: 'add' | 'update' | 'remove'
}

export type VersionsListResponse = {
  data: EntryVersion[]
  meta: {
    pagination: {
      total: number
      page: number
      perPage: number
      hasMore: boolean
    }
  }
}

const rollbackDescriptor: OfflineMutationDescriptor<{ entryId: string; versionId: string }> = {
  method: 'POST',
  path: ({ entryId, versionId }) => `/admin/entries/${entryId}/versions/${versionId}/rollback`,
}

/**
 * Hook to fetch version history for an entry
 */
export function useVersions(entryId: string, page = 1) {
  return useQuery({
    queryKey: versionsKeys.list(entryId, page),
    queryFn: async ({ signal }) => {
      return edenGet<VersionsListResponse>(`/admin/entries/${entryId}/versions?page=${page}`, { signal })
    },
    enabled: !!entryId,
    staleTime: 5 * 60 * 1000,
  })
}

/**
 * Hook to fetch a single version
 */
export function useVersion(entryId: string, versionId: string) {
  return useQuery({
    queryKey: versionsKeys.detail(entryId, versionId),
    queryFn: async ({ signal }) => {
      return edenGet<EntryVersion>(`/admin/entries/${entryId}/versions/${versionId}`, { signal })
    },
    enabled: !!entryId && !!versionId,
    staleTime: 5 * 60 * 1000,
  })
}

/**
 * Hook to fetch diff between two versions
 */
export function useVersionDiff(entryId: string, v1: string, v2: string) {
  return useQuery({
    queryKey: versionsKeys.diff(entryId, v1, v2),
    queryFn: async ({ signal }) => {
      const response = await edenGet<{ diffs: VersionDiff[] }>(
        `/admin/entries/${entryId}/versions/${v1}/diff/${v2}`,
        { signal }
      )
      return response.diffs
    },
    enabled: !!entryId && !!v1 && !!v2,
    staleTime: 5 * 60 * 1000,
  })
}

/**
 * Prefetch a single version detail (call on row hover via `onMouseEnter` to
 * warm the cache before the user opens the diff/rollback dialog).
 */
export function prefetchVersion(queryClient: QueryClient, entryId: string, versionId: string) {
  if (!entryId || !versionId) return Promise.resolve()
  return queryClient.prefetchQuery({
    queryKey: versionsKeys.detail(entryId, versionId),
    queryFn: async () => {
      return edenGet<EntryVersion>(`/admin/entries/${entryId}/versions/${versionId}`)
    },
    staleTime: 5 * 60 * 1000,
  })
}

/**
 * Hook to rollback to a specific version
 */
export function useRollback() {
  return useOfflineMutation<EntryVersion, { entryId: string; versionId: string }>({
    descriptor: rollbackDescriptor,
    runOnline: ({ entryId, versionId }) =>
      edenPost<EntryVersion>(`/admin/entries/${entryId}/versions/${versionId}/rollback`),
    buildOfflineResult: (queryClient, { entryId, versionId }) => {
      const cachedVersions =
        queryClient.getQueryData<VersionsListResponse>(versionsKeys.list(entryId, 1))?.data ?? []
      const fallback = cachedVersions.find((version) => version.id === versionId)
      if (fallback) {
        return fallback
      }

      return {
        id: versionId,
        entryId,
        version: 0,
        data: {},
        slug: '',
        status: 'draft',
        createdAt: new Date().toISOString(),
        createdBy: null,
      } satisfies EntryVersion
    },
    onMutationSuccess: (queryClient, data) => {
      queryClient.invalidateQueries({ queryKey: versionsKeys.lists() })
      queryClient.invalidateQueries({ queryKey: entriesKeys.detail(data.entryId) })
    },
  })
}
