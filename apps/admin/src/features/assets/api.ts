import { useQuery } from '@tanstack/react-query'
import { edenGet } from '@/lib/eden-client'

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
  variants: AssetVariant[]
}

export const assetsKeys = {
  all: ['assets'] as const,
}

export function useAssets() {
  return useQuery({
    queryKey: assetsKeys.all,
    queryFn: async () => edenGet<Asset[]>('/admin/assets'),
  })
}
