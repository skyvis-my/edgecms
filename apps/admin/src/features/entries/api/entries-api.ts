import { keepPreviousData, type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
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

/**
 * Query key factory for entries (tenant-scoped).
 * `all` is a getter so the active tenant is read at call time, not module load.
 */
export const entriesKeys = {
  get all() {
    return currentTenantQueryKey('entries')
  },
  lists: () => [...entriesKeys.all, 'list'],
  list: (params: {
    collectionId?: string
    collectionSlug?: string
    status?: string
    page?: number
    perPage?: number
  }) => [...entriesKeys.lists(), params],
  details: () => [...entriesKeys.all, 'detail'],
  detail: (id: string) => [...entriesKeys.details(), id],
  byIdentifier: (identifier: string, collectionId?: string) =>
    [...entriesKeys.detail(identifier), 'by-identifier', collectionId],
}

/**
 * Type definitions matching the API schemas
 */
export type EntryStatus = 'draft' | 'scheduled' | 'published' | 'archived'

export type Entry = {
  id: string
  collectionId: string
  slug: string
  status: EntryStatus
  data: Record<string, unknown>
  version: number
  serverDraftVersion?: number
  createdAt: string
  updatedAt: string
}

function invalidateSavedEntry(queryClient: QueryClient, id: string, entry: Entry | undefined) {
  if (!entry) return
  void queryClient.invalidateQueries({ queryKey: entriesKeys.lists() })
  void queryClient.invalidateQueries({ queryKey: entriesKeys.detail(id) })
  if (entry.slug && entry.slug !== id) {
    void queryClient.invalidateQueries({ queryKey: entriesKeys.byIdentifier(entry.slug, entry.collectionId) })
  }
}

export type CreateEntryInput = {
  collectionId: string
  slug?: string
  status?: EntryStatus
  data: Record<string, unknown>
}

export type UpdateEntryInput = {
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
  enabled?: boolean
}

export type PaginationMeta = {
  total: number
  page: number
  perPage: number
  hasMore: boolean
}

export type EntriesListResponse = {
  data: Entry[]
  meta: {
    pagination: PaginationMeta
  }
}

/**
 * Hook to fetch entries with optional filters
 */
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

      return edenGet<EntriesListResponse>(`/admin/entries?${queryParams.toString()}`, { signal })
    },
    enabled,
    staleTime: 30_000,
    // Keep the previous page visible while the next page loads instead of
    // flashing an empty table on every pagination/filter change.
    placeholderData: keepPreviousData,
  })
}

/**
 * Hook to fetch multiple entries by ID in a single batch request.
 * Eliminates N+1 queries when rendering lists of related entries.
 * IDs are fetched in chunks of 50 to keep URLs small; long cache keys
 * are hashed to avoid oversized query keys.
 */
const ENTRIES_BY_IDS_CHUNK_SIZE = 50

function hashIdsKey(joined: string): string {
  let hash = 0
  for (let i = 0; i < joined.length; i++) {
    hash = (Math.imul(hash, 31) + joined.charCodeAt(i)) | 0
  }
  return `hash:${hash.toString(16)}:${joined.length}`
}

/**
 * Canonical id set → sorted, deduplicated. Callers pass ids in render order, so
 * without this the same set produced one cache entry per permutation and every
 * permutation re-fetched the same rows.
 */
export function canonicalEntryIds(ids: readonly string[]): string[] {
  return Array.from(new Set(ids.filter((id) => id.length > 0))).sort()
}

export function useEntriesByIds(ids: string[]) {
  const sortedIds = canonicalEntryIds(ids)
  const joinedIds = sortedIds.join(',')
  // Keep the query key small: hash when the joined key would exceed ~200 chars.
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
        chunks.map((chunk) => edenGet<Entry[]>(`/admin/entries/batch?ids=${chunk.join(',')}`, { signal }))
      )
      return pages.flat()
    },
    enabled: sortedIds.length > 0,
    staleTime: 30_000,
    gcTime: 5 * 60 * 1000,
  })
}

/**
 * Hook to fetch a single entry by ID
 */
export function useEntry(id: string) {
  return useQuery({
    queryKey: entriesKeys.detail(id),
    queryFn: async ({ signal }) => {
      return edenGet<Entry>(`/admin/entries/${id}`, { signal })
    },
    enabled: !!id,
    staleTime: 30_000,
  })
}

/**
 * Hook to fetch a single entry by ID, with slug fallback within a collection
 */
export type EntryByIdentifierOptions = {
  collectionId?: string
  enabled?: boolean
  preferCollectionLookup?: boolean
}

export function useEntryByIdentifier(identifier: string, options: EntryByIdentifierOptions = {}) {
  const { collectionId, enabled = true, preferCollectionLookup = false } = options
  // Retained for API compat; the direct GET below always runs first since it
  // is cheaper (1 row) than the scoped list fallback.
  void preferCollectionLookup

  return useQuery({
    queryKey: entriesKeys.byIdentifier(identifier, collectionId),
    queryFn: async ({ signal }) => {
      // Entry slugs are scoped to the collection, while the detail endpoint
      // accepts an entry ID.
      const findByCollectionScope = async (): Promise<Entry | null> => {
        if (!collectionId) return null

        const queryParams = new URLSearchParams()
        queryParams.set('collectionId', collectionId)
        queryParams.set('filter[slug][eq]', identifier)
        queryParams.set('perPage', '1')

        const response = await edenGet<EntriesListResponse>(`/admin/entries?${queryParams.toString()}`, { signal })
        return response.data.find((entry) => entry.slug === identifier || entry.id === identifier) ?? null
      }

      // Prefer the direct GET first (1 row) and only fall back to the
      // scoped list lookup on failure, regardless of preferCollectionLookup.
      try {
        return await edenGet<Entry>(`/admin/entries/${identifier}`, { signal })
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

/**
 * Hook to create a new entry via the command system
 */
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
      return result.data as Entry | undefined
    },
    onSuccess: (entry) => {
      if (entry) void queryClient.invalidateQueries({ queryKey: entriesKeys.lists() })
    },
  })
}

/**
 * Hook to update an existing entry via the command system
 */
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
      return result.data as Entry | undefined
    },
    onSuccess: (entry, { id }) => invalidateSavedEntry(queryClient, id, entry),
  })
}

/**
 * Hook to delete an entry via the command system
 */
export function useDeleteEntry() {
  const queryClient = useQueryClient()
  const executeCommand = useExecuteCommand()

  return useMutation({
    mutationFn: async (id: string) => {
      const command = buildDeleteEntryCommand(id)
      await executeCommand.mutateAsync(command)
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: entriesKeys.lists() })
    },
  })
}

/**
 * Hook to duplicate an entry
 */
export function useDuplicateEntry() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (entryId: string): Promise<Entry> => {
      return edenPost<Entry>(`/admin/entries/${entryId}/duplicate`)
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: entriesKeys.lists() })
    },
  })
}

/**
 * Result of a publish/unpublish command, split into the row the cache needs and
 * the degradation flag the UI needs.
 *
 * `schedulerSyncRequired` means the API could NOT confirm the Durable Object
 * cancel, i.e. the entry may still fire the transition it was armed for. The
 * server is explicit that this must never read as "nothing was armed"
 * (apps/api/src/commands/handlers/publishing-handlers.ts:94,178 and
 * apps/api/src/entries/entries.controller.ts:243-244,279-280), so the caller
 * must not be handed a bare success.
 *
 * It arrives as an untyped key: the command envelope types its payload as
 * `Record<string, unknown>` (packages/schemas/src/commands.ts:216), so nothing in
 * the generated client names it. Read it defensively and never default it to true.
 */
export type EntryTransitionResult = {
  entry: Entry | undefined
  schedulerSyncRequired: boolean
}

function readEntryTransitionResult(data: unknown): EntryTransitionResult {
  if (typeof data !== 'object' || data === null) {
    return { entry: undefined, schedulerSyncRequired: false }
  }
  const { schedulerSyncRequired, ...entry } = data as Record<string, unknown>
  return {
    entry: entry as Entry,
    schedulerSyncRequired: schedulerSyncRequired === true,
  }
}

/**
 * Hook to publish an entry now via the command system
 */
export function usePublishEntry() {
  const queryClient = useQueryClient()
  const executeCommand = useExecuteCommand()

  return useMutation({
    mutationFn: async (id: string) => {
      const command = buildPublishNowCommand(id)
      const result = await executeCommand.mutateAsync(command)
      return readEntryTransitionResult(result.data)
    },
    onSuccess: (data, id) => invalidateSavedEntry(queryClient, id, data.entry),
  })
}

/**
 * Hook to unpublish an entry now via the command system
 */
export function useUnpublishEntry() {
  const queryClient = useQueryClient()
  const executeCommand = useExecuteCommand()

  return useMutation({
    mutationFn: async (id: string) => {
      const command = buildUnpublishNowCommand(id)
      const result = await executeCommand.mutateAsync(command)
      return readEntryTransitionResult(result.data)
    },
    onSuccess: (data, id) => invalidateSavedEntry(queryClient, id, data.entry),
  })
}

/**
 * Hook to schedule publishing for an entry
 */
export function useSchedulePublish() {
  const queryClient = useQueryClient()
  const executeCommand = useExecuteCommand()

  return useMutation({
    mutationFn: async ({ id, publishAt }: { id: string; publishAt: string }) => {
      const command = buildSchedulePublishCommand(id, publishAt)
      const result = await executeCommand.mutateAsync(command)
      return result.data as Entry | undefined
    },
    onSuccess: (entry, { id }) => invalidateSavedEntry(queryClient, id, entry),
  })
}

/**
 * Hook to schedule unpublishing for an entry
 */
export function useScheduleUnpublish() {
  const queryClient = useQueryClient()
  const executeCommand = useExecuteCommand()

  return useMutation({
    mutationFn: async ({ id, unpublishAt }: { id: string; unpublishAt: string }) => {
      const command = buildScheduleUnpublishCommand(id, unpublishAt)
      const result = await executeCommand.mutateAsync(command)
      return result.data as Entry | undefined
    },
    onSuccess: (entry, { id }) => invalidateSavedEntry(queryClient, id, entry),
  })
}

/**
 * Hook to cancel scheduled publish/unpublish
 */
export function useCancelSchedule() {
  const queryClient = useQueryClient()
  const executeCommand = useExecuteCommand()

  return useMutation({
    mutationFn: async (id: string) => {
      const command = buildCancelScheduleCommand(id)
      const result = await executeCommand.mutateAsync(command)
      return result.data as Entry | undefined
    },
    onSuccess: (entry, id) => invalidateSavedEntry(queryClient, id, entry),
  })
}
