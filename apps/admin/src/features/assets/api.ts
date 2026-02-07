import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { edenGet, edenPost, edenPut } from '@/lib/eden-client'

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
}

export const assetsKeys = {
  all: ['assets'] as const,
  detail: (id: string) => ['assets', id] as const,
}

export function useAssets() {
  return useQuery({
    queryKey: assetsKeys.all,
    queryFn: async () => edenGet<Asset[]>('/admin/assets'),
  })
}

export type UploadAssetInput = {
  filename: string
  mimeType: string
  contentBase64: string
  variants?: Array<{
    variant: string
    format: string
    width?: number
    height?: number
    contentBase64?: string
  }>
}

export function useUploadAsset() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: UploadAssetInput) => edenPost<Asset>('/admin/assets/upload', input),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: assetsKeys.all })
    },
  })
}

export function useUpdateAssetFilename() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async ({ id, filename }: { id: string; filename: string }) =>
      edenPut<Asset>(`/admin/assets/${id}`, { filename }),
    onSuccess: (updated) => {
      queryClient.invalidateQueries({ queryKey: assetsKeys.all })
      queryClient.invalidateQueries({ queryKey: assetsKeys.detail(updated.id) })
    },
  })
}

export function useDeleteAssets() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (ids: string[]) =>
      edenPost<{ deletedIds: string[] }>('/admin/assets/delete', { ids }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: assetsKeys.all })
    },
  })
}
