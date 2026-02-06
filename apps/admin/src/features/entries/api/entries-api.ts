import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  buildCreateEntryCommand,
  buildDeleteEntryCommand,
  buildUpdateEntryCommand,
} from '@/features/commands/command-builder'
import { useExecuteCommand } from '@/features/commands/use-execute-command'
import { apiClient } from '@/lib/api-client'

/**
 * Query key factory for entries
 */
export const entriesKeys = {
  all: ['entries'] as const,
  lists: () => [...entriesKeys.all, 'list'] as const,
  list: (params: { collectionId?: string; status?: string; page?: number; perPage?: number }) =>
    [...entriesKeys.lists(), params] as const,
  details: () => [...entriesKeys.all, 'detail'] as const,
  detail: (id: string) => [...entriesKeys.details(), id] as const,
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
  createdAt: string
  updatedAt: string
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
  status?: EntryStatus
  page?: number
  perPage?: number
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
  return useQuery({
    queryKey: entriesKeys.list(params),
    queryFn: async () => {
      const queryParams = new URLSearchParams()
      if (params.collectionId) queryParams.set('collectionId', params.collectionId)
      if (params.status) queryParams.set('status', params.status)
      if (params.page) queryParams.set('page', String(params.page))
      if (params.perPage) queryParams.set('perPage', String(params.perPage))

      const response = await apiClient.get<EntriesListResponse>(
        `/admin/entries?${queryParams.toString()}`
      )
      return response.data as EntriesListResponse
    },
  })
}

/**
 * Hook to fetch a single entry by ID
 */
export function useEntry(id: string) {
  return useQuery({
    queryKey: entriesKeys.detail(id),
    queryFn: async () => {
      const response = await apiClient.get<Entry>(`/admin/entries/${id}`)
      return response.data as Entry
    },
    enabled: !!id,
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
      return result.data as Entry
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: entriesKeys.lists() })
      queryClient.invalidateQueries({
        queryKey: entriesKeys.list({ collectionId: data.collectionId }),
      })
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
      return result.data as Entry
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: entriesKeys.lists() })
      queryClient.invalidateQueries({
        queryKey: entriesKeys.list({ collectionId: data.collectionId }),
      })
      queryClient.invalidateQueries({ queryKey: entriesKeys.detail(data.id) })
    },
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
