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

export function useAssets() {
  return useQuery({
    queryKey: assetsKeys.list(),
    queryFn: async ({ signal }) => {
      return edenGet<Asset[]>('/admin/assets', { signal })
    },
    staleTime: 10 * 60 * 1000,
    gcTime: 5 * 60 * 1000,
  })
}

type AssetUploadConfig = {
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
  const [debouncedQuery, setDebouncedQuery] = useState(normalizedQuery)
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(normalizedQuery), 300)
    return () => clearTimeout(timer)
  }, [normalizedQuery])
  return useQuery({
    queryKey: assetsKeys.search(debouncedQuery, input.folder ?? '', input.mimeTypePrefix ?? ''),
    // Key derives from debouncedQuery, so the body must too (MAIN parity):
    // posting live input cached the newest response under the old key.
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
  clientRequestId?: string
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

type UploadAssetMultipartInput = {
  file: File
  filename?: string
  mimeType?: string
  clientRequestId?: string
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
  if (input.clientRequestId) {
    formData.set('clientRequestId', input.clientRequestId)
  }
  return formData
}

async function uploadAssetDirect(input: {
  file: File
  filename?: string
  mimeType?: string
  altText?: string
  folderId?: string
}): Promise<Asset> {
  const file = input.file
  const filename = input.filename || file.name
  const mimeType = input.mimeType || file.type || 'application/octet-stream'

  // R15 P1-2 (SAAS R7 parity): speak the server contract — intent
  // returns {assetId, objectKey, uploadUrl, expiresAt, headers} and
  // complete requires objectKey. The previous key/uploadId/folderId
  // shape sent undefined ids (400) and unsupported fields (422), so
  // every >2MB direct upload failed. PUB assets have no altText column
  // yet (schema drift), so altText is not sent on this path.
  const intent = await edenPost<{
    uploadUrl: string
    objectKey: string
    assetId: string
    expiresAt: string
    headers: Record<string, string>
  }>('/admin/assets/direct-upload-intent', {
    filename,
    mimeType,
    size: file.size,
  })

  const uploadRes = await fetch(intent.uploadUrl, {
    method: 'PUT',
    headers: intent.headers ?? { 'Content-Type': mimeType },
    body: file,
  })

  if (!uploadRes.ok) {
    throw new Error(`Direct R2 upload failed with HTTP ${uploadRes.status}`)
  }

  return edenPost<Asset>('/admin/assets/direct-upload-complete', {
    assetId: intent.assetId,
    objectKey: intent.objectKey,
    filename,
    mimeType,
    size: file.size,
  })
}

export function useDirectUploadAsset() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: uploadAssetDirect,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: assetsKeys.all })
    },
  })
}

export function useUploadAsset() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: UploadAssetInput | UploadAssetMultipartInput) => {
      if (isMultipartInput(input)) {
        if (input.file.size > 2 * 1024 * 1024) {
          try {
            return await uploadAssetDirect({
              file: input.file,
              filename: input.filename,
              mimeType: input.mimeType,
            })
          } catch {
            return edenPostMultipart<Asset>('/admin/assets/upload', buildUploadFormData(input))
          }
        }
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

// R38 P2 #9: trash view — soft-deleted assets are retained server-side
// until hard delete; restore clears deletedAt via POST /admin/assets/restore.
export function useDeletedAssets(enabled = true) {
  return useQuery({
    queryKey: currentTenantQueryKey('assets', 'list', 'deleted'),
    queryFn: async ({ signal }) => edenGet<Asset[]>('/admin/assets?deleted=true', { signal }),
    enabled,
    staleTime: 10 * 1000,
  })
}

export function useRestoreAssets() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (ids: string[]) =>
      edenPost<{ restoredIds: string[] }>('/admin/assets/restore', { ids }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: assetsKeys.all })
    },
  })
}
