import type { VariantName } from './r2-keys'
import { buildVariantKey } from './r2-keys'

export interface PlannedVariant {
  variant: VariantName
  format: 'avif' | 'webp' | 'original'
  key: string
  width?: number
  height?: number
  size?: number
}

export interface ImagePipelineInput {
  tenantId?: string
  assetId: string
  mimeType: string
  bytes: Uint8Array
  width?: number
  height?: number
}

export interface ImagePipeline {
  planVariants(input: ImagePipelineInput): PlannedVariant[]
}

export const imagePipeline: ImagePipeline = {
  planVariants(input) {
    const isImage = input.mimeType.startsWith('image/')
    if (!isImage) {
      return [
        {
          variant: 'original',
          format: 'original',
          key: buildVariantKey(input.tenantId, input.assetId, 'original', 'bin'),
          size: input.bytes.byteLength,
          width: input.width,
          height: input.height,
        },
      ]
    }

    const variants: PlannedVariant[] = [
      {
        variant: 'original',
        format: 'original',
        key: buildVariantKey(input.tenantId, input.assetId, 'original', 'orig'),
        size: input.bytes.byteLength,
        width: input.width,
        height: input.height,
      },
      {
        variant: 'md',
        format: 'avif',
        key: buildVariantKey(input.tenantId, input.assetId, 'md', 'avif'),
        width: input.width,
        height: input.height,
      },
      {
        variant: 'md',
        format: 'webp',
        key: buildVariantKey(input.tenantId, input.assetId, 'md', 'webp'),
        width: input.width,
        height: input.height,
      },
    ]

    return variants
  },
}
