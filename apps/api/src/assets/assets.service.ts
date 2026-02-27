import type { Database } from '@/database/db'
import type { Env } from '@/env'
import { logger } from '@/observability/logger'
import { type AssetWithVariants, assetsRepository } from './assets.repository'
import { encodeBlurhash } from './blurhash'
import { imageCodec } from './image-codec'
import { imagePipeline } from './image-pipeline'
import { buildOriginalKey, buildVariantKey } from './r2-keys'
import { indexAssetVector, removeAssetVectors, searchAssetVectorIds } from './vector-search'

export interface UploadAssetInput {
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

export interface SemanticAssetSearchInput {
  query: string
  limit?: number
  folder?: string
  mimeTypePrefix?: string
}

async function runInChunks<T>(items: T[], chunkSize: number, fn: (item: T) => Promise<unknown>) {
  for (let i = 0; i < items.length; i += chunkSize) {
    const chunk = items.slice(i, i + chunkSize)
    await Promise.allSettled(chunk.map((item) => fn(item)))
  }
}

function bytesFromBase64(base64: string): Uint8Array {
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
}

function estimateDecodedSize(base64: string): number {
  const normalized = base64.trim()
  if (normalized.length === 0) return 0
  const padding = normalized.endsWith('==') ? 2 : normalized.endsWith('=') ? 1 : 0
  return Math.floor((normalized.length * 3) / 4) - padding
}

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024

const PRD_MAX_DIMENSION_BY_VARIANT = new Map<string, number>([
  ['thumbnail', 150],
  ['small', 480],
  ['medium', 1024],
  ['large', 2048],
])

export const assetsService = {
  async upload(
    db: Database,
    r2: R2Bucket,
    input: UploadAssetInput,
    tenantId?: string,
    workerEnv?: Env,
    createdBy?: string
  ) {
    const tenantScope = tenantId ?? 'global'
    const now = new Date().toISOString()
    const assetId = crypto.randomUUID()
    const originalKey = buildOriginalKey(tenantScope, assetId, input.filename)

    if (estimateDecodedSize(input.contentBase64) > MAX_UPLOAD_BYTES) {
      throw new Error('Asset upload exceeds maximum size of 10MB')
    }

    const originalBytes = bytesFromBase64(input.contentBase64)
    if (originalBytes.byteLength > MAX_UPLOAD_BYTES) {
      throw new Error('Asset upload exceeds maximum size of 10MB')
    }

    await r2.put(originalKey, originalBytes, {
      httpMetadata: { contentType: input.mimeType },
    })

    const isImage = input.mimeType.startsWith('image/')

    const inferredWidth =
      input.width ??
      input.variants?.reduce<number | undefined>(
        (max, variant) => (variant.width && (max === undefined || variant.width > max) ? variant.width : max),
        undefined
      )
    const inferredHeight =
      input.height ??
      input.variants?.reduce<number | undefined>(
        (max, variant) => (variant.height && (max === undefined || variant.height > max) ? variant.height : max),
        undefined
      )

    const requestedVariants = imagePipeline.planVariants({
      tenantId: tenantScope,
      assetId,
      mimeType: input.mimeType,
      bytes: originalBytes,
      width: inferredWidth,
      height: inferredHeight,
    })

    const providedVariantByKey = new Map(
      (input.variants ?? []).map((variant) => [`${variant.variant}:${variant.format}`, variant] as const)
    )

    const needsGeneratedVariants =
      isImage &&
      requestedVariants.some((variant) => {
        if (variant.variant === 'original') return false
        const provided = providedVariantByKey.get(`${variant.variant}:${variant.format}`)
        return !provided?.contentBase64
      })

    const needsDecodeForMetadata =
      isImage &&
      (inferredWidth === undefined || inferredHeight === undefined || input.blurhash === undefined)

    const decoded = needsGeneratedVariants || needsDecodeForMetadata ? await imageCodec.decode(originalBytes) : null

    const storedWidth = inferredWidth ?? decoded?.width ?? null
    const storedHeight = inferredHeight ?? decoded?.height ?? null
    const storedBlurhash =
      input.blurhash ??
      (decoded ? encodeBlurhash(decoded.rgba, decoded.width, decoded.height) : null)

    const asset = await assetsRepository.createAsset(db, {
      id: assetId,
      tenantId: tenantScope,
      filename: input.filename,
      mimeType: input.mimeType,
      size: originalBytes.byteLength,
      width: storedWidth,
      height: storedHeight,
      blurhash: storedBlurhash,
      createdBy: createdBy ?? null,
      originalKey,
      createdAt: now,
      updatedAt: now,
    })

    const variantRows: Array<{
      id: string
      assetId: string
      variant: string
      format: string
      width: number | null
      height: number | null
      fileSize: number
      objectKey: string
      createdAt: string
      bytes: Uint8Array
    }> = []

    for (const variant of requestedVariants) {
      if (variant.variant === 'original') continue

      const provided = providedVariantByKey.get(`${variant.variant}:${variant.format}`)
      const objectKey = buildVariantKey(tenantScope, assetId, variant.variant, variant.format)

      let variantBytes: Uint8Array | undefined = provided?.contentBase64
        ? bytesFromBase64(provided.contentBase64)
        : undefined
      let width = provided?.width ?? variant.width ?? null
      let height = provided?.height ?? variant.height ?? null

      if (!variantBytes) {
        if (isImage && (variant.format === 'webp' || variant.format === 'avif')) {
          if (!decoded) {
            throw new Error('Missing decoded image')
          }
          const maxDimension =
            PRD_MAX_DIMENSION_BY_VARIANT.get(variant.variant) ?? Math.max(decoded.width, decoded.height)
          const encoded = await imageCodec.encode(decoded, maxDimension, variant.format)
          variantBytes = encoded.bytes
          width = encoded.width
          height = encoded.height
        } else {
          variantBytes = originalBytes
        }
      }

      variantRows.push({
        id: crypto.randomUUID(),
        assetId,
        variant: variant.variant,
        format: variant.format,
        width,
        height,
        fileSize: variantBytes.byteLength,
        objectKey,
        createdAt: now,
        bytes: variantBytes,
      })
    }

    await runInChunks(variantRows, 10, (variant) =>
      r2.put(variant.objectKey, variant.bytes, {
        httpMetadata: {
          contentType: variant.format === 'original' ? input.mimeType : `image/${variant.format}`,
        },
      })
    )

    await assetsRepository.createVariants(
      db,
      variantRows.map(({ bytes: _bytes, ...row }) => row)
    )

    const createdAsset = await assetsRepository.findById(db, asset.id, tenantScope)

    if (createdAsset && workerEnv) {
      try {
        await indexAssetVector(workerEnv, createdAsset, tenantScope)
      } catch (error) {
        logger.warn('asset_vector_index_failed', {
          assetId,
          tenantId: tenantScope,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    return createdAsset
  },

  async list(db: Database, tenantId?: string) {
    return assetsRepository.findAll(db, tenantId)
  },

  async getById(db: Database, id: string, tenantId?: string) {
    return assetsRepository.findById(db, id, tenantId)
  },

  async updateFilename(
    db: Database,
    id: string,
    filename: string,
    tenantId?: string,
    workerEnv?: Env
  ) {
    const tenantScope = tenantId ?? 'global'
    const normalized = filename
      .replace(/\\/g, '/')
      .split('/')
      .map((segment) => segment.trim())
      .filter(Boolean)
      .join('/')

    if (!normalized) {
      return null
    }

    const updatedAsset = await assetsRepository.updateFilename(db, id, normalized, tenantScope)
    if (updatedAsset && workerEnv) {
      try {
        await indexAssetVector(workerEnv, updatedAsset, tenantScope)
      } catch (error) {
        logger.warn('asset_vector_reindex_failed', {
          id,
          tenantId: tenantScope,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    return updatedAsset
  },

  async softDelete(
    db: Database,
    r2: R2Bucket,
    id: string,
    tenantId?: string,
    workerEnv?: Env
  ) {
    return this.deleteMany(db, r2, [id], tenantId, workerEnv)
  },

  async deleteMany(db: Database, _r2: R2Bucket, ids: string[], tenantId?: string, workerEnv?: Env) {
    const tenantScope = tenantId ?? 'global'
    const uniqueIds = [...new Set(ids.map((id) => id.trim()).filter(Boolean))]
    if (uniqueIds.length === 0) {
      return { deletedIds: [] as string[] }
    }

    const existingAssets = await assetsRepository.findByIds(db, uniqueIds, tenantScope)
    const deletedIds = await assetsRepository.softDeleteByIds(
      db,
      existingAssets.map((asset) => asset.id),
      tenantScope
    )

    if (deletedIds.length > 0 && workerEnv) {
      try {
        await removeAssetVectors(workerEnv, deletedIds, tenantScope)
      } catch (error) {
        logger.warn('asset_vector_delete_failed', {
          tenantId: tenantScope,
          count: deletedIds.length,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    return { deletedIds }
  },

  async semanticSearch(
    db: Database,
    input: SemanticAssetSearchInput,
    tenantId?: string,
    workerEnv?: Env
  ): Promise<Array<AssetWithVariants & { semanticScore?: number }>> {
    const tenantScope = tenantId ?? 'global'
    const query = input.query.trim()
    if (!query) {
      return []
    }

    const limit = Math.min(Math.max(input.limit ?? 20, 1), 50)
    const vectorMatches =
      workerEnv && query.length > 1
        ? await searchAssetVectorIds(
            workerEnv,
            { query, topK: Math.max(limit * 2, 20) },
            tenantScope
          ).catch((error) => {
            logger.warn('vector_search_fallback_to_lexical', {
              tenantId: tenantScope,
              error: error instanceof Error ? error.message : String(error),
            })
            return []
          })
        : []

    const matchedIds = vectorMatches.map((match) => match.id.split(':').pop() ?? '').filter(Boolean)
    const scoreByAssetId = new Map(
      vectorMatches
        .map((match) => {
          const assetId = match.id.split(':').pop() ?? ''
          return assetId ? [assetId, match.score] : null
        })
        .filter((entry): entry is [string, number | undefined] => Boolean(entry))
    )

    const vectorAssets =
      matchedIds.length > 0 ? await assetsRepository.findByIds(db, matchedIds, tenantScope) : []

    const folderPrefix = input.folder ? `${input.folder}/` : undefined
    const vectorFiltered = vectorAssets.filter((asset) => {
      if (folderPrefix && !asset.filename.startsWith(folderPrefix)) {
        return false
      }
      if (input.mimeTypePrefix && !asset.mimeType.startsWith(input.mimeTypePrefix)) {
        return false
      }
      return true
    })

    if (vectorFiltered.length >= limit) {
      return vectorFiltered.slice(0, limit).map((asset) => ({
        ...asset,
        semanticScore: scoreByAssetId.get(asset.id),
      }))
    }

    const lexicalFallback = await assetsRepository.searchByTerm(db, {
      term: query,
      limit: limit * 2,
      folder: input.folder,
      mimeTypePrefix: input.mimeTypePrefix,
      tenantId: tenantScope,
    })

    const combined = [...vectorFiltered]
    const seenIds = new Set(combined.map((asset) => asset.id))
    for (const candidate of lexicalFallback) {
      if (!seenIds.has(candidate.id)) {
        combined.push(candidate)
        seenIds.add(candidate.id)
      }
      if (combined.length >= limit) {
        break
      }
    }

    return combined.slice(0, limit).map((asset) => ({
      ...asset,
      semanticScore: scoreByAssetId.get(asset.id),
    }))
  },

  async getPublicVariant(
    db: Database,
    r2: R2Bucket,
    id: string,
    variant: string,
    format: string,
    tenantId?: string
  ) {
    const tenantScope = tenantId ?? 'global'
    const assetVariant = await assetsRepository.findVariant(db, id, variant, format, tenantScope)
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
    tenantId?: string
  ): Promise<
    | { success: true; data: { key: string; contentType: string } }
    | { success: false; error: { message: string } }
  > {
    const asset = await assetsRepository.findById(db, id, tenantId)
    if (!asset) {
      return { success: false, error: { message: 'Asset not found' } }
    }

    const prefersAvif = (accept ?? '').includes('image/avif')
    const prefersWebp = (accept ?? '').includes('image/webp')
    const preferredFormats = prefersAvif
      ? (['avif', 'webp'] as const)
      : prefersWebp
        ? (['webp'] as const)
        : ([] as const)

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
