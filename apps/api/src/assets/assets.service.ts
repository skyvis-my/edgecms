import type { Database } from '@/database/db'
import { assetsRepository } from './assets.repository'
import { buildOriginalKey, buildVariantKey } from './r2-keys'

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
  async upload(db: Database, r2: R2Bucket, input: UploadAssetInput, tenantId?: string) {
    const now = new Date().toISOString()
    const assetId = crypto.randomUUID()
    const originalKey = buildOriginalKey(tenantId, assetId, input.filename)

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
      const objectKey = buildVariantKey(tenantId, assetId, variant.variant, variant.format)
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

  async updateFilename(db: Database, id: string, filename: string) {
    const normalized = filename
      .replace(/\\/g, '/')
      .split('/')
      .map((segment) => segment.trim())
      .filter(Boolean)
      .join('/')

    if (!normalized) {
      return null
    }

    return assetsRepository.updateFilename(db, id, normalized)
  },

  async deleteMany(db: Database, r2: R2Bucket, ids: string[]) {
    const uniqueIds = [...new Set(ids.map((id) => id.trim()).filter(Boolean))]
    if (uniqueIds.length === 0) {
      return { deletedIds: [] as string[] }
    }

    const existingAssets = (
      await Promise.all(uniqueIds.map((id) => assetsRepository.findById(db, id)))
    ).filter((asset): asset is NonNullable<typeof asset> => Boolean(asset))

    await Promise.allSettled(
      existingAssets.flatMap((asset) => [
        r2.delete(asset.originalKey),
        ...asset.variants.map((variant) => r2.delete(variant.objectKey)),
      ])
    )

    const deletedIds = await assetsRepository.deleteByIds(
      db,
      existingAssets.map((asset) => asset.id)
    )
    return { deletedIds }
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

  async resolvePublicVariant(
    db: Database,
    id: string,
    variant: string,
    accept: string | null,
    _tenantId?: string
  ): Promise<
    | { success: true; data: { key: string; contentType: string } }
    | { success: false; error: { message: string } }
  > {
    const asset = await assetsRepository.findById(db, id)
    if (!asset) {
      return { success: false, error: { message: 'Asset not found' } }
    }

    const prefersAvif = (accept ?? '').includes('image/avif')
    const prefersWebp = (accept ?? '').includes('image/webp')
    const preferredFormats = [
      ...(prefersAvif ? ['avif'] : []),
      ...(prefersWebp ? ['webp'] : []),
      'avif',
      'webp',
    ]

    for (const format of preferredFormats) {
      const matched = asset.variants.find((row) => row.variant === variant && row.format === format)
      if (matched) {
        return {
          success: true,
          data: {
            key: matched.objectKey,
            contentType: `image/${matched.format}`,
          },
        }
      }
    }

    return {
      success: true,
      data: {
        key: asset.originalKey,
        contentType: asset.mimeType,
      },
    }
  },
}
