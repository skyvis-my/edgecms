import { queryOptions, useQuery, useQueryClient } from '@tanstack/react-query'
import { useSyncExternalStore } from 'react'
import type { RelationType } from '@/features/entries/api/relations-api'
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
import { edenDelete, edenGet, edenPostForTenant, edenPut } from '@/lib/eden-client'
import {
  TENANT_SWITCH_EVENT,
  getCurrentTenantSlug,
} from '@/lib/tenant-storage'
import { FIELD_TYPES, type AllFieldType } from '@edgecms/schemas/editor'

export const collectionsKeys = {
  root: ['collections'] as const,
  all: (tenantSlug: string | null) => ['collections', tenantSlug] as const,
  detail: (tenantSlug: string | null, id: string) => ['collections', tenantSlug, id] as const,
  byIdentifier: (tenantSlug: string | null, identifier: string) =>
    ['collections', tenantSlug, identifier, 'by-identifier'] as const,
}

function subscribeTenant(notify: () => void) {
  if (typeof window === 'undefined') return () => {}
  window.addEventListener(TENANT_SWITCH_EVENT, notify)
  window.addEventListener('storage', notify)
  return () => {
    window.removeEventListener(TENANT_SWITCH_EVENT, notify)
    window.removeEventListener('storage', notify)
  }
}

function useActiveTenantSlug() {
  return useSyncExternalStore(subscribeTenant, getCurrentTenantSlug, getCurrentTenantSlug)
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error('Aborted')
}

// Await a shared (cache-owned) fetch without letting this observer's
// cancellation kill the shared request: reject promptly on abort, but
// leave the underlying fetch running so other observers still get it.
function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortReason(signal))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}

export type FieldType = AllFieldType
export { FIELD_TYPES }

export type FieldComponentType = 'input' | 'textarea'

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
  renamedFrom?: string
  defaultValue?: unknown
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
}

export function collectionsListQueryOptions(tenantSlug: string | null) {
  return queryOptions({
    queryKey: collectionsKeys.all(tenantSlug),
    queryFn: async ({ signal }) =>
      edenGet<CollectionDefinition[]>('/admin/collections', { signal, tenantSlug }),
    staleTime: 5 * 60 * 1000,
  })
}

type CreateCollectionInput = {
  name: string
  slug?: string
  singleton?: boolean
  fields: FieldDefinition[]
  defaultLocale?: string
  supportedLocales?: string[]
}

type UpdateCollectionInput = {
  name?: string
  singleton?: boolean
  fields?: FieldDefinition[]
  defaultLocale?: string
  supportedLocales?: string[]
  // R16 P22 (MAIN parity): optimistic concurrency pin.
  expectedUpdatedAt?: string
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

export function useCollections(options?: { enabled?: boolean; tenantSlug?: string | null }) {
  const ambient = useActiveTenantSlug()
  const tenantSlug = options?.tenantSlug === undefined ? ambient : options.tenantSlug
  return useQuery({
    ...collectionsListQueryOptions(tenantSlug),
    enabled: options?.enabled ?? true,
  })
}

export function useCollection(id: string) {
  const tenantSlug = useActiveTenantSlug()
  return useQuery({
    queryKey: collectionsKeys.detail(tenantSlug, id),
    queryFn: async ({ signal }) =>
      edenGet<CollectionDefinition>(`/admin/collections/${id}`, { signal, tenantSlug }),
    enabled: !!id,
    staleTime: 5 * 60 * 1000,
  })
}

export function useCollectionByIdentifier(identifier: string) {
  const queryClient = useQueryClient()
  const tenantSlug = useActiveTenantSlug()
  return useQuery({
    queryKey: collectionsKeys.byIdentifier(tenantSlug, identifier),
    queryFn: async ({ signal }) => {
      const cachedList = queryClient.getQueryData<CollectionDefinition[]>(
        collectionsKeys.all(tenantSlug)
      )
      const cachedMatch = cachedList?.find(
        (collection) => collection.id === identifier || collection.slug === identifier
      )
      if (cachedMatch) return cachedMatch
      try {
        return await edenGet<CollectionDefinition>(`/admin/collections/${identifier}`, {
          signal,
          tenantSlug,
        })
      } catch (error) {
        if (signal.aborted) throw abortReason(signal)
        const collections =
          cachedList ??
          (await awaitWithAbort(
            queryClient.fetchQuery(collectionsListQueryOptions(tenantSlug)),
            signal
          ))
        const matched = collections.find((collection) => collection.slug === identifier)
        if (matched) return matched
        throw error
      }
    },
    enabled: !!identifier,
    staleTime: 5 * 60 * 1000,
  })
}

export function useCreateCollection() {
  const tenantSlug = useActiveTenantSlug()
  return useOfflineMutation<
    CollectionDefinition,
    CreateCollectionInput,
    { previousCollections: CollectionDefinition[]; tenantSlug: string | null }
  >({
    descriptor: createCollectionMutationDescriptor,
    runOnline: (input) =>
      edenPostForTenant<CollectionDefinition>('/admin/collections', input, tenantSlug),
    buildOfflineResult: (_queryClient, input) => buildOptimisticCollection(input),
    onMutateOptimistic: async (queryClient, input) => {
      const previousCollections = await snapshotListQuery<CollectionDefinition>(
        queryClient,
        collectionsKeys.all(tenantSlug)
      )
      const optimistic = buildOptimisticCollection(input)
      appendListItem(queryClient, collectionsKeys.all(tenantSlug), optimistic)
      return { previousCollections, tenantSlug }
    },
    onRollbackOptimistic: (queryClient, context) => {
      if (context?.previousCollections) {
        restoreQuerySnapshot(
          queryClient,
          collectionsKeys.all(context.tenantSlug),
          context.previousCollections
        )
      }
    },
    onMutationSuccess: (queryClient) => {
      queryClient.invalidateQueries({ queryKey: collectionsKeys.all(tenantSlug) })
    },
  })
}

export function useUpdateCollection() {
  const tenantSlug = useActiveTenantSlug()
  return useOfflineMutation<
    CollectionDefinition,
    { id: string; input: UpdateCollectionInput },
    {
      previousCollections: CollectionDefinition[]
      previousDetail: CollectionDefinition | null
      id: string
      tenantSlug: string | null
    }
  >({
    descriptor: updateCollectionMutationDescriptor,
    runOnline: ({ id, input }) =>
      edenPut<CollectionDefinition>(`/admin/collections/${id}`, input, { tenantSlug }),
    buildOfflineResult: (queryClient, { id, input }) => {
      const cached = queryClient.getQueryData<CollectionDefinition>(
        collectionsKeys.detail(tenantSlug, id)
      )
      return {
        ...(cached ?? buildOptimisticCollection({ name: id, fields: [] })),
        ...input,
        id,
        updatedAt: new Date().toISOString(),
      } as CollectionDefinition
    },
    onMutateOptimistic: async (queryClient, { id, input }) => {
      const previousCollections = await snapshotListQuery<CollectionDefinition>(
        queryClient,
        collectionsKeys.all(tenantSlug)
      )
      const previousDetail = await snapshotDetailQuery<CollectionDefinition>(
        queryClient,
        collectionsKeys.detail(tenantSlug, id)
      )

      mapListItems(queryClient, collectionsKeys.all(tenantSlug), (collection: CollectionDefinition) =>
        collection.id === id
          ? { ...collection, ...input, updatedAt: new Date().toISOString() }
          : collection
      )
      patchDetail(
        queryClient,
        collectionsKeys.detail(tenantSlug, id),
        (detail: CollectionDefinition) => ({
          ...detail,
          ...input,
          updatedAt: new Date().toISOString(),
        })
      )

      return { previousCollections, previousDetail, id, tenantSlug }
    },
    onRollbackOptimistic: (queryClient, context) => {
      if (context?.previousCollections) {
        restoreQuerySnapshot(
          queryClient,
          collectionsKeys.all(context.tenantSlug),
          context.previousCollections
        )
      }
      if (context?.id && context.previousDetail) {
        restoreQuerySnapshot(
          queryClient,
          collectionsKeys.detail(context.tenantSlug, context.id),
          context.previousDetail
        )
      }
    },
    onMutationSuccess: (queryClient, data) => {
      queryClient.invalidateQueries({ queryKey: collectionsKeys.all(tenantSlug) })
      queryClient.invalidateQueries({ queryKey: collectionsKeys.detail(tenantSlug, data.id) })
    },
  })
}

export function useDeleteCollection() {
  const tenantSlug = useActiveTenantSlug()
  return useOfflineMutation<
    void,
    string,
    { previousCollections: CollectionDefinition[]; tenantSlug: string | null }
  >({
    descriptor: deleteCollectionMutationDescriptor,
    runOnline: (id) => edenDelete(`/admin/collections/${id}`, { tenantSlug }),
    buildOfflineResult: () => undefined,
    onMutateOptimistic: async (queryClient, id) => {
      const previousCollections = await snapshotListQuery<CollectionDefinition>(
        queryClient,
        collectionsKeys.all(tenantSlug)
      )
      filterListItems(
        queryClient,
        collectionsKeys.all(tenantSlug),
        (collection: CollectionDefinition) => collection.id !== id
      )
      return { previousCollections, tenantSlug }
    },
    onRollbackOptimistic: (queryClient, context) => {
      if (context?.previousCollections) {
        restoreQuerySnapshot(
          queryClient,
          collectionsKeys.all(context.tenantSlug),
          context.previousCollections
        )
      }
    },
    onMutationSuccess: (queryClient) => {
      queryClient.invalidateQueries({ queryKey: collectionsKeys.all(tenantSlug) })
    },
  })
}
