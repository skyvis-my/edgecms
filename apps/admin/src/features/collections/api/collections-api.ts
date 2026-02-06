import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { apiClient } from '@/lib/api-client'

/**
 * Query key factory for collections
 */
export const collectionsKeys = {
  all: ['collections'] as const,
  detail: (id: string) => ['collections', id] as const,
}

/**
 * Type definitions matching the API schemas
 */
export type FieldType =
  | 'text'
  | 'richtext'
  | 'number'
  | 'boolean'
  | 'date'
  | 'media'
  | 'relation'
  | 'json'

export type FieldDefinition = {
  name: string
  type: FieldType
  required: boolean
  localizable: boolean
  options?: Record<string, unknown>
}

export type CollectionDefinition = {
  id: string
  name: string
  slug: string
  singleton: boolean
  fields: FieldDefinition[]
  defaultLocale: string
  supportedLocales: string[]
  createdAt: string
  updatedAt: string
}

export type CreateCollectionInput = {
  name: string
  singleton?: boolean
  fields: FieldDefinition[]
  defaultLocale?: string
  supportedLocales?: string[]
}

export type UpdateCollectionInput = Partial<CreateCollectionInput>

/**
 * Hook to fetch all collections
 */
export function useCollections() {
  return useQuery({
    queryKey: collectionsKeys.all,
    queryFn: async () => {
      const data = await apiClient.get<CollectionDefinition[]>('/admin/collections')
      return data.data as CollectionDefinition[]
    },
  })
}

/**
 * Hook to fetch a single collection by ID
 */
export function useCollection(id: string) {
  return useQuery({
    queryKey: collectionsKeys.detail(id),
    queryFn: async () => {
      const data = await apiClient.get<CollectionDefinition>(`/admin/collections/${id}`)
      return data.data as CollectionDefinition
    },
    enabled: !!id,
  })
}

/**
 * Hook to create a new collection
 */
export function useCreateCollection() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (input: CreateCollectionInput) => {
      const data = await apiClient.post<CollectionDefinition>('/admin/collections', input)
      return data.data as CollectionDefinition
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: collectionsKeys.all })
    },
  })
}

/**
 * Hook to update an existing collection
 */
export function useUpdateCollection() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({ id, input }: { id: string; input: UpdateCollectionInput }) => {
      const data = await apiClient.put<CollectionDefinition>(`/admin/collections/${id}`, input)
      return data.data as CollectionDefinition
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: collectionsKeys.all })
      queryClient.invalidateQueries({ queryKey: collectionsKeys.detail(data.id) })
    },
  })
}

/**
 * Hook to delete a collection
 */
export function useDeleteCollection() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (id: string) => {
      await apiClient.delete(`/admin/collections/${id}`)
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: collectionsKeys.all })
    },
  })
}
