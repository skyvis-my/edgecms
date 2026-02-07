import type { Database } from '@/database/db'
import { assetsRepository } from './assets.repository'

export interface UploadAssetInput {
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

export const assetsService = {
  async upload(db: Database, r2: R2Bucket, input: UploadAssetInput) {
    const now = new Date().toISOString()
    const assetId = crypto.randomUUID()
    const originalKey = `assets/${assetId}/original`

    const originalBytes = Uint8Array.from(atob(input.contentBase64), (c) => c.charCodeAt(0))
    await r2.put(originalKey, originalBytes, {
      httpMetadata: { contentType: input.mimeType },
    })

    const asset = await assetsRepository.createAsset(db, {
      id: assetId,
      filename: input.filename,
      mimeType: input.mimeType,
      size: originalBytes.byteLength,
      originalKey,
      createdAt: now,
      updatedAt: now,
    })

    const variantRows = (input.variants ?? []).map((variant) => {
      const objectKey = `assets/${assetId}/${variant.variant}.${variant.format}`
      const variantBytes = variant.contentBase64
        ? Uint8Array.from(atob(variant.contentBase64), (c) => c.charCodeAt(0))
        : originalBytes
      return {
        id: crypto.randomUUID(),
        assetId,
        variant: variant.variant,
        format: variant.format,
        width: variant.width ?? null,
        height: variant.height ?? null,
        objectKey,
        createdAt: now,
        bytes: variantBytes,
      }
    })

    await Promise.all(
      variantRows.map((variant) =>
        r2.put(variant.objectKey, variant.bytes, {
          httpMetadata: { contentType: `image/${variant.format}` },
        })
      )
    )

    await assetsRepository.createVariants(
      db,
      variantRows.map(({ bytes: _bytes, ...row }) => row)
    )

    return assetsRepository.findById(db, asset.id)
  },

  async list(db: Database) {
    return assetsRepository.findAll(db)
  },

  async getById(db: Database, id: string) {
    return assetsRepository.findById(db, id)
  },

  async getPublicVariant(db: Database, r2: R2Bucket, id: string, variant: string, format: string) {
    const assetVariant = await assetsRepository.findVariant(db, id, variant, format)
    if (!assetVariant) {
      return null
    }

    const object = await r2.get(assetVariant.objectKey)
    if (!object) {
      return null
    }

    return {
      object,
      variant: assetVariant,
    }
  },
}
