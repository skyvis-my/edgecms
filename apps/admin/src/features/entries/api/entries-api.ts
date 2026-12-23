import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  buildCancelScheduleCommand,
  buildCreateEntryCommand,
  buildDeleteEntryCommand,
  buildPublishNowCommand,
  buildSchedulePublishCommand,
  buildScheduleUnpublishCommand,
  buildUnpublishNowCommand,
  buildUpdateEntryCommand,
} from '@/features/commands/command-builder'
import { useExecuteCommand } from '@/features/commands/use-execute-command'
import { edenGet, edenPost } from '@/lib/eden-client'
import { currentTenantQueryKey } from '@/lib/tenant-query-key'

export const entriesKeys = {
  // Getter: read the active tenant at call time so entry caches never
  // collide across tenants (MAIN parity).
  get all() {
    return currentTenantQueryKey('entries')
  },
  lists: () => [...entriesKeys.all, 'list'] as const,
  list: (params?: string | {
    collectionId?: string
    collectionSlug?: string
    status?: string
    page?: number
    perPage?: number
  }) => {
    const filter = typeof params === 'string' ? { collectionId: params } : (params ?? {})
    return [...entriesKeys.lists(), filter] as const
  },
  details: () => [...entriesKeys.all, 'detail'] as const,
  detail: (id: string) => [...entriesKeys.details(), id] as const,
  byIdentifier: (identifier: string, collectionId?: string) =>
    [...entriesKeys.detail(identifier), 'by-identifier', collectionId] as const,
}

export type EntryStatus = 'draft' | 'scheduled' | 'published' | 'archived'

export type Entry = {
  id: string
  collectionId: string
  slug: string
  status: EntryStatus
  data: Record<string, unknown>
  version: number
  serverDraftVersion?: number
  publishAt?: string | null
  unpublishAt?: string | null
  /**
   * Present on publish/unpublish/delete transition results when the API
   * could NOT confirm the Durable Object schedule cancel — the entry may
   * still fire its previously armed transition. Never entry state; UI must
   * warn instead of reporting a clean success (MAIN parity).
   */
  schedulerSyncRequired?: boolean
  createdAt: string
  updatedAt: string
}

type CreateEntryInput = {
  collectionId: string
  slug?: string
  status?: EntryStatus
  data: Record<string, unknown>
}

type UpdateEntryInput = {
  slug?: string
  status?: EntryStatus
  data?: Record<string, unknown>
}

export type EntriesListParams = {
  collectionId?: string
  collectionSlug?: string
  status?: EntryStatus
  page?: number
  perPage?: number
  q?: string
  sort?: string
  enabled?: boolean
}

type PaginationMeta = {
  total: number
  page: number
  perPage: number
  hasMore: boolean
}

type EntriesListResponse = {
  data: Entry[]
  meta: {
    pagination: PaginationMeta
  }
}

export function useEntries(params: EntriesListParams = {}) {
  const { enabled = true, ...queryParamsInput } = params
  return useQuery({
    queryKey: entriesKeys.list(queryParamsInput),
    queryFn: async ({ signal }) => {
      const queryParams = new URLSearchParams()
      if (queryParamsInput.collectionId)
        queryParams.set('collectionId', queryParamsInput.collectionId)
      if (queryParamsInput.collectionSlug)
        queryParams.set('collectionSlug', queryParamsInput.collectionSlug)
      if (queryParamsInput.status) queryParams.set('status', queryParamsInput.status)
      if (queryParamsInput.page) queryParams.set('page', String(queryParamsInput.page))
      if (queryParamsInput.perPage) queryParams.set('perPage', String(queryParamsInput.perPage))
      if (queryParamsInput.q) queryParams.set('q', queryParamsInput.q)
      if (queryParamsInput.sort) queryParams.set('sort', queryParamsInput.sort)

      return edenGet<EntriesListResponse>(`/admin/entries?${queryParams.toString()}`, { signal })
    },
    enabled,
    staleTime: 30_000,
  })
}

const ENTRIES_BY_IDS_CHUNK_SIZE = 50

function hashIdsKey(joined: string): string {
  let hash = 0
  for (let i = 0; i < joined.length; i++) {
    hash = (Math.imul(hash, 31) + joined.charCodeAt(i)) | 0
  }
  return `hash:${hash.toString(16)}:${joined.length}`
}

/**
 * Canonical id set → sorted, deduplicated, empties dropped (MAIN parity):
 * without this the same set produced one cache entry per permutation
 * and a [''] batch fired a doomed request.
 */
export function canonicalEntryIds(ids: readonly string[]): string[] {
  return Array.from(new Set(ids.filter((id) => id.length > 0))).sort()
}

export function useEntriesByIds(ids: string[]) {
  const sortedIds = canonicalEntryIds(ids)
  const joinedIds = sortedIds.join(',')
  const batchKey = joinedIds.length > 200 ? hashIdsKey(joinedIds) : joinedIds
  return useQuery({
    queryKey: [...entriesKeys.all, 'batch', batchKey],
    queryFn: async ({ signal }) => {
      if (sortedIds.length === 0) return []
      const chunks: string[][] = []
      for (let i = 0; i < sortedIds.length; i += ENTRIES_BY_IDS_CHUNK_SIZE) {
        chunks.push(sortedIds.slice(i, i + ENTRIES_BY_IDS_CHUNK_SIZE))
      }
      const pages = await Promise.all(
        chunks.map((chunk) => edenGet<Entry[]>(`/admin/entries/batch?ids=${chunk.map((id) => encodeURIComponent(id)).join(',')}`, { signal }))
      )
      return pages.flat()
    },
    enabled: sortedIds.length > 0,
    staleTime: 30_000,
    gcTime: 5 * 60 * 1000,
  })
}

// fallow-ignore-next-line unused-export
export function useEntry(id: string) {
  return useQuery({
    queryKey: entriesKeys.detail(id),
    queryFn: async ({ signal }) => {
      return edenGet<Entry>(`/admin/entries/${encodeURIComponent(id)}`, { signal })
    },
    enabled: !!id,
    staleTime: 30_000,
  })
}

export type EntryByIdentifierOptions = {
  collectionId?: string
  enabled?: boolean
  preferCollectionLookup?: boolean
}

export function useEntryByIdentifier(identifier: string, options: EntryByIdentifierOptions = {}) {
  const { collectionId, enabled = true, preferCollectionLookup = false } = options
  void preferCollectionLookup

  return useQuery({
    queryKey: entriesKeys.byIdentifier(identifier, collectionId),
    queryFn: async ({ signal }) => {
      const findByCollectionScope = async (): Promise<Entry | null> => {
        if (!collectionId) return null

        const queryParams = new URLSearchParams()
        queryParams.set('collectionId', collectionId)
        queryParams.set('page', '1')
        queryParams.set('perPage', '50')

        const response = await edenGet<EntriesListResponse>(`/admin/entries?${queryParams.toString()}`, { signal })
        return response.data.find((entry) => entry.slug === identifier || entry.id === identifier) ?? null
      }

      try {
        return await edenGet<Entry>(`/admin/entries/${encodeURIComponent(identifier)}`, { signal })
      } catch (error) {
        const matched = await findByCollectionScope()
        if (matched) return matched
        throw error
      }
    },
    enabled: enabled && !!identifier,
    staleTime: 30_000,
  })
}

export function useCreateEntry() {
  const queryClient = useQueryClient()
  const executeCommand = useExecuteCommand()

  return useMutation({
    mutationFn: async (input: CreateEntryInput) => {
      const command = buildCreateEntryCommand(
        input.collectionId,
        input.data,
        input.slug,
        input.status
      )

      const result = await executeCommand.mutateAsync(command)
      return result.data as Entry
    },
    onSuccess: (_data, variables) => {
      if (variables?.collectionId) {
        queryClient.invalidateQueries({ queryKey: entriesKeys.list(variables.collectionId) })
      } else {
        queryClient.invalidateQueries({ queryKey: entriesKeys.lists() })
      }
    },
  })
}

export function useUpdateEntry() {
  const queryClient = useQueryClient()
  const executeCommand = useExecuteCommand()

  return useMutation({
    mutationFn: async ({
      id,
      input,
      optimisticVersion,
    }: {
      id: string
      input: UpdateEntryInput
      optimisticVersion?: number
    }) => {
      const command = buildUpdateEntryCommand(
        id,
        input.data,
        input.slug,
        input.status,
        optimisticVersion
      )

      const result = await executeCommand.mutateAsync(command)
      return result.data as Entry
    },
    onSuccess: (data, variables) => {
      const collectionId = (variables as { collectionId?: string })?.collectionId ?? data?.collectionId
      if (collectionId) {
        queryClient.invalidateQueries({ queryKey: entriesKeys.list(collectionId) })
      } else {
        queryClient.invalidateQueries({ queryKey: entriesKeys.lists() })
      }
      queryClient.invalidateQueries({ queryKey: entriesKeys.detail(variables.id) })
    },
  })
}

export function useDeleteEntry() {
  const queryClient = useQueryClient()
  const executeCommand = useExecuteCommand()

  return useMutation({
    mutationFn: async (input: string | { id: string; collectionId?: string }) => {
      const id = typeof input === 'string' ? input : input.id
      const command = buildDeleteEntryCommand(id)
      const result = await executeCommand.mutateAsync(command)
      return result.data as Entry | undefined
    },
    onSuccess: (_data, variables) => {
      const collectionId = typeof variables === 'object' ? variables?.collectionId : undefined
      if (collectionId) {
        queryClient.invalidateQueries({ queryKey: entriesKeys.list(collectionId) })
      } else {
        queryClient.invalidateQueries({ queryKey: entriesKeys.lists() })
      }
    },
  })
}

export function useDuplicateEntry() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (entryId: string): Promise<Entry> => {
      return edenPost<Entry>(`/admin/entries/${encodeURIComponent(entryId)}/duplicate`)
    },
    onSuccess: (data) => {
      if (data?.collectionId) {
        queryClient.invalidateQueries({ queryKey: entriesKeys.list(data.collectionId) })
      } else {
        queryClient.invalidateQueries({ queryKey: entriesKeys.lists() })
      }
    },
  })
}

// R15 P1-4 (SAAS/MAIN parity): lifecycle commands pin the seen version.
type LifecycleTarget = { id: string; optimisticVersion: number }

export function usePublishEntry() {
  const queryClient = useQueryClient()
  const executeCommand = useExecuteCommand()

  return useMutation({
    mutationFn: async (target: string | LifecycleTarget) => {
      const command = buildPublishNowCommand(typeof target === 'string' ? target : target.id)
      if (typeof target !== 'string') command.optimisticVersion = target.optimisticVersion
      const result = await executeCommand.mutateAsync(command)
      return result.data as Entry
    },
    onSuccess: (data, target) => {
      if (data?.collectionId) {
        queryClient.invalidateQueries({ queryKey: entriesKeys.list(data.collectionId) })
      } else {
        queryClient.invalidateQueries({ queryKey: entriesKeys.lists() })
      }
      queryClient.invalidateQueries({ queryKey: entriesKeys.detail(typeof target === 'string' ? target : target.id) })
    },
  })
}

export function useUnpublishEntry() {
  const queryClient = useQueryClient()
  const executeCommand = useExecuteCommand()

  return useMutation({
    mutationFn: async (target: string | LifecycleTarget) => {
      const command = buildUnpublishNowCommand(typeof target === 'string' ? target : target.id)
      if (typeof target !== 'string') command.optimisticVersion = target.optimisticVersion
      const result = await executeCommand.mutateAsync(command)
      return result.data as Entry
    },
    onSuccess: (data, target) => {
      if (data?.collectionId) {
        queryClient.invalidateQueries({ queryKey: entriesKeys.list(data.collectionId) })
      } else {
        queryClient.invalidateQueries({ queryKey: entriesKeys.lists() })
      }
      queryClient.invalidateQueries({ queryKey: entriesKeys.detail(typeof target === 'string' ? target : target.id) })
    },
  })
}

export function useSchedulePublish() {
  const queryClient = useQueryClient()
  const executeCommand = useExecuteCommand()

  return useMutation({
    mutationFn: async ({ id, publishAt, optimisticVersion }: { id: string; publishAt: string; optimisticVersion?: number }) => {
      const command = buildSchedulePublishCommand(id, publishAt)
      if (optimisticVersion !== undefined) command.optimisticVersion = optimisticVersion
      const result = await executeCommand.mutateAsync(command)
      return result.data as Entry
    },
    onSuccess: (data, variables) => {
      if (data?.collectionId) {
        queryClient.invalidateQueries({ queryKey: entriesKeys.list(data.collectionId) })
      } else {
        queryClient.invalidateQueries({ queryKey: entriesKeys.lists() })
      }
      queryClient.invalidateQueries({ queryKey: entriesKeys.detail(variables.id) })
    },
  })
}

export function useScheduleUnpublish() {
  const queryClient = useQueryClient()
  const executeCommand = useExecuteCommand()

  return useMutation({
    mutationFn: async ({ id, unpublishAt, optimisticVersion }: { id: string; unpublishAt: string; optimisticVersion?: number }) => {
      const command = buildScheduleUnpublishCommand(id, unpublishAt)
      if (optimisticVersion !== undefined) command.optimisticVersion = optimisticVersion
      const result = await executeCommand.mutateAsync(command)
      return result.data as Entry
    },
    onSuccess: (data, variables) => {
      if (data?.collectionId) {
        queryClient.invalidateQueries({ queryKey: entriesKeys.list(data.collectionId) })
      } else {
        queryClient.invalidateQueries({ queryKey: entriesKeys.lists() })
      }
      queryClient.invalidateQueries({ queryKey: entriesKeys.detail(variables.id) })
    },
  })
}

export function useCancelSchedule() {
  const queryClient = useQueryClient()
  const executeCommand = useExecuteCommand()

  return useMutation({
    mutationFn: async (target: string | LifecycleTarget) => {
      const command = buildCancelScheduleCommand(typeof target === 'string' ? target : target.id)
      if (typeof target !== 'string') command.optimisticVersion = target.optimisticVersion
      const result = await executeCommand.mutateAsync(command)
      return result.data as Entry
    },
    onSuccess: (_data, target) => {
      queryClient.invalidateQueries({ queryKey: entriesKeys.lists() })
      queryClient.invalidateQueries({ queryKey: entriesKeys.detail(typeof target === 'string' ? target : target.id) })
    },
  })
}
