import { useQuery, useQueryClient } from '@tanstack/react-query'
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
import { currentTenantQueryKey } from '@/lib/tenant-query-key'
import { FIELD_TYPES, type AllFieldType } from '@edgecms/schemas/editor'

/**
 * Query key factory for collections (tenant-scoped).
 * `all` is a getter so the active tenant is read at call time, not module load.
 */
export const collectionsKeys = {
  get all() {
    return currentTenantQueryKey('collections')
  },
  detail: (id: string) => currentTenantQueryKey('collections', id),
}

/**
 * Type definitions matching the API schemas
 */
export type FieldType = AllFieldType
export { FIELD_TYPES }

export type FieldComponentType = 'input' | 'textarea'
export type RelationType = 'one-to-one' | 'one-to-many' | 'many-to-many'

export type FieldOptions = {
  component?: FieldComponentType
  relationType?: RelationType
  targetCollectionId?: string
  [key: string]: unknown
}

export type FieldDefinition = {
  name: string
  type: FieldType
  required: boolean
  localizable: boolean
  options?: FieldOptions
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
  /**
   * Set when the write was only accepted into the local offline queue (or an
   * optimistic row still waiting on the server). A result marked pendingSync
   * is NOT a confirmed server write and must never be announced as one.
   */
  pendingSync?: boolean
}

export type CreateCollectionInput = {
  name: string
  slug?: string
  singleton?: boolean
  fields: FieldDefinition[]
  defaultLocale?: string
  supportedLocales?: string[]
}

export type UpdateCollectionInput = {
  name?: string
  singleton?: boolean
  fields?: FieldDefinition[]
  defaultLocale?: string
  supportedLocales?: string[]
}

function buildOptimisticCollection(input: CreateCollectionInput): CollectionDefinition {
  const now = new Date().toISOString()

  return {
    id: `offline-${crypto.randomUUID()}`,
    name: input.name,
    slug: input.name.trim().toLowerCase().replace(/\s+/g, '-'),
    singleton: input.singleton ?? false,
    fields: input.fields,
    defaultLocale: input.defaultLocale ?? 'en',
    supportedLocales: input.supportedLocales ?? [input.defaultLocale ?? 'en'],
    createdAt: now,
    updatedAt: now,
    pendingSync: true,
  }
}

const createCollectionMutationDescriptor: OfflineMutationDescriptor<CreateCollectionInput> = {
  method: 'POST',
  path: () => '/admin/collections',
  body: (input) => input,
}

const updateCollectionMutationDescriptor: OfflineMutationDescriptor<{
  id: string
  input: UpdateCollectionInput
}> = {
  method: 'PUT',
  path: ({ id }) => `/admin/collections/${id}`,
  body: ({ input }) => input,
}

const deleteCollectionMutationDescriptor: OfflineMutationDescriptor<string> = {
  method: 'DELETE',
  path: (id) => `/admin/collections/${id}`,
}

/**
 * Hook to fetch all collections
 */
export function useCollections(enabled = true) {
  return useQuery({
    queryKey: collectionsKeys.all,
    queryFn: async ({ signal }) => edenGet<CollectionDefinition[]>('/admin/collections', { signal }),
    enabled,
    staleTime: 5 * 60 * 1000,
  })
}

/**
 * Hook to fetch a single collection by ID
 */
export function useCollection(id: string) {
  return useQuery({
    queryKey: collectionsKeys.detail(id),
    queryFn: async ({ signal }) => edenGet<CollectionDefinition>(`/admin/collections/${id}`, { signal }),
    enabled: !!id,
    staleTime: 5 * 60 * 1000,
  })
}

/**
 * Hook to fetch a collection by identifier (ID or slug)
 */
export function useCollectionByIdentifier(identifier: string) {
  const queryClient = useQueryClient()
  return useQuery({
    queryKey: [...collectionsKeys.detail(identifier), 'by-identifier'],
    queryFn: async ({ signal }) => {
      // Reuse the already-fetched collections list before hitting the network.
      const cachedList = queryClient.getQueryData<CollectionDefinition[]>(collectionsKeys.all)
      const cachedMatch = cachedList?.find(
        (collection) => collection.id === identifier || collection.slug === identifier
      )
      if (cachedMatch) return cachedMatch
      try {
        return await edenGet<CollectionDefinition>(`/admin/collections/${identifier}`, { signal })
      } catch (error) {
        const collections =
          cachedList ?? (await edenGet<CollectionDefinition[]>('/admin/collections', { signal }))
        const matched = collections.find((collection) => collection.slug === identifier)
        if (matched) return matched
        throw error
      }
    },
    enabled: !!identifier,
    staleTime: 5 * 60 * 1000,
  })
}

/**
 * Hook to create a new collection
 */
export function useCreateCollection() {
  return useOfflineMutation<
    CollectionDefinition,
    CreateCollectionInput,
    { previousCollections: CollectionDefinition[] }
  >({
    descriptor: createCollectionMutationDescriptor,
    runOnline: (input) => edenPost<CollectionDefinition>('/admin/collections', input),
    buildOfflineResult: (_queryClient, input) => buildOptimisticCollection(input),
    onMutateOptimistic: async (queryClient, input) => {
      const previousCollections = await snapshotListQuery<CollectionDefinition>(
        queryClient,
        collectionsKeys.all
      )
      const optimistic = buildOptimisticCollection(input)
      appendListItem(queryClient, collectionsKeys.all, optimistic)
      return { previousCollections }
    },
    onRollbackOptimistic: (queryClient, context) => {
      if (context?.previousCollections) {
        restoreQuerySnapshot(queryClient, collectionsKeys.all, context.previousCollections)
      }
    },
    onMutationSuccess: (queryClient, data) => {
      // Queued (unconfirmed) writes must keep the pending row visible instead
      // of refetching the server list, which would silently drop it.
      if (data.pendingSync) return
      queryClient.invalidateQueries({ queryKey: collectionsKeys.all })
    },
  })
}

/**
 * Hook to update an existing collection
 */
export function useUpdateCollection() {
  return useOfflineMutation<
    CollectionDefinition,
    { id: string; input: UpdateCollectionInput },
    {
      previousCollections: CollectionDefinition[]
      previousDetail: CollectionDefinition | null
      id: string
    }
  >({
    descriptor: updateCollectionMutationDescriptor,
    runOnline: ({ id, input }) => edenPut<CollectionDefinition>(`/admin/collections/${id}`, input),
    buildOfflineResult: (queryClient, { id, input }) => {
      const cached = queryClient.getQueryData<CollectionDefinition>(collectionsKeys.detail(id))
      return {
        ...(cached ?? buildOptimisticCollection({ name: id, fields: [] })),
        ...input,
        id,
        updatedAt: new Date().toISOString(),
        pendingSync: true,
      } as CollectionDefinition
    },
    onMutateOptimistic: async (queryClient, { id, input }) => {
      const previousCollections = await snapshotListQuery<CollectionDefinition>(
        queryClient,
        collectionsKeys.all
      )
      const previousDetail = await snapshotDetailQuery<CollectionDefinition>(
        queryClient,
        collectionsKeys.detail(id)
      )

      mapListItems(queryClient, collectionsKeys.all, (collection: CollectionDefinition) =>
        collection.id === id
          ? { ...collection, ...input, updatedAt: new Date().toISOString(), pendingSync: true }
          : collection
      )
      patchDetail(queryClient, collectionsKeys.detail(id), (detail: CollectionDefinition) => ({
        ...detail,
        ...input,
        updatedAt: new Date().toISOString(),
        pendingSync: true,
      }))

      return { previousCollections, previousDetail, id }
    },
    onRollbackOptimistic: (queryClient, context) => {
      if (context?.previousCollections) {
        restoreQuerySnapshot(queryClient, collectionsKeys.all, context.previousCollections)
      }
      if (context?.id && context.previousDetail) {
        restoreQuerySnapshot(
          queryClient,
          collectionsKeys.detail(context.id),
          context.previousDetail
        )
      }
    },
    onMutationSuccess: (queryClient, data) => {
      if (data.pendingSync) return
      queryClient.invalidateQueries({ queryKey: collectionsKeys.all })
      queryClient.invalidateQueries({ queryKey: collectionsKeys.detail(data.id) })
    },
  })
}

/**
 * Hook to delete a collection
 */
export function useDeleteCollection() {
  return useOfflineMutation<void, string, { previousCollections: CollectionDefinition[] }>({
    descriptor: deleteCollectionMutationDescriptor,
    runOnline: (id) => edenDelete(`/admin/collections/${id}`),
    buildOfflineResult: () => undefined,
    onMutateOptimistic: async (queryClient, id) => {
      const previousCollections = await snapshotListQuery<CollectionDefinition>(
        queryClient,
        collectionsKeys.all
      )
      filterListItems(
        queryClient,
        collectionsKeys.all,
        (collection: CollectionDefinition) => collection.id !== id
      )
      return { previousCollections }
    },
    onRollbackOptimistic: (queryClient, context) => {
      if (context?.previousCollections) {
        restoreQuerySnapshot(queryClient, collectionsKeys.all, context.previousCollections)
      }
    },
    onMutationSuccess: (queryClient) => {
      queryClient.invalidateQueries({ queryKey: collectionsKeys.all })
    },
  })
}
