import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { edenGet, edenPost, edenPostMultipart, edenPut } from '@/lib/eden-client'
import { currentTenantQueryKey } from '@/lib/tenant-query-key'
import { type OfflineMutationDescriptor, useOfflineMutation } from '@/features/sync/use-offline-mutation'

export type AssetVariant = {
  id: string
  variant: string
  format: string
  width: number | null
  height: number | null
}

export type Asset = {
  id: string
  filename: string
  mimeType: string
  size: number
  createdAt?: string
  updatedAt?: string
  variants: AssetVariant[]
  semanticScore?: number
}

// Tenant-scoped key factory; getters read the active tenant at call time.
export const assetsKeys = {
  get all() {
    return currentTenantQueryKey('assets')
  },
  list: (params?: { page?: number; perPage?: number }) =>
    currentTenantQueryKey('assets', 'list', params ?? {}),
  detail: (id: string) => currentTenantQueryKey('assets', id),
  search: (query: string, folder: string, mimeTypePrefix: string) =>
    currentTenantQueryKey('assets', 'search', query, folder, mimeTypePrefix),
  get config() {
    return currentTenantQueryKey('assets', 'config')
  },
}

export type AssetsListParams = {
  page?: number
  perPage?: number
}

export function useAssets(params: AssetsListParams = {}) {
  const { page, perPage } = params
  return useQuery({
    queryKey: assetsKeys.list(params),
    queryFn: async ({ signal }) => {
      const queryParams = new URLSearchParams()
      if (page) queryParams.set('page', String(page))
      if (perPage) queryParams.set('perPage', String(perPage))
      const suffix = queryParams.size > 0 ? `?${queryParams.toString()}` : ''
      return edenGet<Asset[]>(`/admin/assets${suffix}`, { signal })
    },
    staleTime: 10 * 60 * 1000,
    gcTime: 5 * 60 * 1000,
  })
}

export type AssetUploadConfig = {
  maxUploadBytes: number
  maxUploadDimension: number
  allowedMimeTypes: string[]
}

export function useAssetUploadConfig() {
  return useQuery({
    queryKey: assetsKeys.config,
    queryFn: async ({ signal }) => edenGet<AssetUploadConfig>('/admin/assets/config', { signal }),
    staleTime: 10 * 60 * 1000,
  })
}

export type SearchAssetsInput = {
  query: string
  limit?: number
  folder?: string
  mimeTypePrefix?: string
}

export function useSemanticAssetSearch(input: SearchAssetsInput, enabled = true) {
  const normalizedQuery = input.query.trim()
  // Debounce keystrokes (300ms) so a query fires only after typing pauses.
  const [debouncedQuery, setDebouncedQuery] = useState(normalizedQuery)
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(normalizedQuery), 300)
    return () => clearTimeout(timer)
  }, [normalizedQuery])
  return useQuery({
    queryKey: assetsKeys.search(debouncedQuery, input.folder ?? '', input.mimeTypePrefix ?? ''),
    // The key is derived from `debouncedQuery`, so the body must be too. Posting
    // the live `input` let anything typed inside the 300ms window fire a request
    // for the newest text whose response was then cached under the OLD key — and
    // `staleTime: 15_000` served that mismatched payload straight from cache with
    // no network request to correct it.
    queryFn: async ({ signal }) =>
      edenPost<Asset[]>('/admin/assets/search', { ...input, query: debouncedQuery }, { signal }),
    enabled: enabled && debouncedQuery.length > 2,
    staleTime: 15_000,
  })
}

export type UploadAssetInput = {
  filename: string
  mimeType: string
  contentBase64: string
  width?: number
  height?: number
  blurhash?: string
  variants?: Array<{
    variant: string
    format: string
    width?: number
    height?: number
    contentBase64?: string
  }>
}

export type UploadAssetMultipartInput = {
  file: File
  filename?: string
  mimeType?: string
}

function isMultipartInput(input: UploadAssetInput | UploadAssetMultipartInput): input is UploadAssetMultipartInput {
  return (input as UploadAssetMultipartInput).file instanceof File
}

function buildUploadFormData(input: UploadAssetMultipartInput): FormData {
  const formData = new FormData()
  formData.set('file', input.file)
  if (input.filename) {
    formData.set('filename', input.filename)
  }
  if (input.mimeType) {
    formData.set('mimeType', input.mimeType)
  }
  return formData
}

export function useUploadAsset() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: UploadAssetInput | UploadAssetMultipartInput) => {
      if (isMultipartInput(input)) {
        return edenPostMultipart<Asset>('/admin/assets/upload', buildUploadFormData(input))
      }
      return edenPost<Asset>('/admin/assets/upload', input)
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: assetsKeys.all })
    },
  })
}

const updateAssetFilenameDescriptor: OfflineMutationDescriptor<{
  id: string
  filename: string
}> = {
  method: 'PUT',
  path: ({ id }) => `/admin/assets/${id}`,
  body: ({ filename }) => ({ filename }),
}

export function useUpdateAssetFilename() {
  return useOfflineMutation<Asset, { id: string; filename: string }>({
    descriptor: updateAssetFilenameDescriptor,
    runOnline: ({ id, filename }) => edenPut<Asset>(`/admin/assets/${id}`, { filename }),
    buildOfflineResult: (_queryClient, { id, filename }) => ({
      id,
      filename,
      mimeType: '',
      size: 0,
      variants: [],
    }),
    onMutationSuccess: (queryClient, updated) => {
      queryClient.invalidateQueries({ queryKey: assetsKeys.all })
      queryClient.invalidateQueries({ queryKey: assetsKeys.detail(updated.id) })
    },
  })
}

const deleteAssetsDescriptor: OfflineMutationDescriptor<string[]> = {
  method: 'POST',
  path: () => '/admin/assets/delete',
  body: (ids) => ({ ids }),
}

export function useDeleteAssets() {
  return useOfflineMutation<{ deletedIds: string[] }, string[]>({
    descriptor: deleteAssetsDescriptor,
    runOnline: (ids) => edenPost<{ deletedIds: string[] }>('/admin/assets/delete', { ids }),
    buildOfflineResult: (_queryClient, ids) => ({ deletedIds: ids }),
    onMutationSuccess: (queryClient) => {
      queryClient.invalidateQueries({ queryKey: assetsKeys.all })
    },
  })
}
