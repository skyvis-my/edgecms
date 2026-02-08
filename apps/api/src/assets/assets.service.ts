import type { Database } from '@/database/db'
import type { Env } from '@/env'
import { type AssetWithVariants, assetsRepository } from './assets.repository'
import { buildOriginalKey, buildVariantKey } from './r2-keys'
import { indexAssetVector, removeAssetVectors, searchAssetVectorIds } from './vector-search'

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

export const assetsService = {
  async upload(
    db: Database,
    r2: R2Bucket,
    input: UploadAssetInput,
    tenantId?: string,
    workerEnv?: Env
  ) {
    const tenantScope = tenantId ?? 'global'
    const now = new Date().toISOString()
    const assetId = crypto.randomUUID()
    const originalKey = buildOriginalKey(tenantScope, assetId, input.filename)

    const originalBytes = Uint8Array.from(atob(input.contentBase64), (c) => c.charCodeAt(0))
    await r2.put(originalKey, originalBytes, {
      httpMetadata: { contentType: input.mimeType },
    })

    const asset = await assetsRepository.createAsset(db, {
      id: assetId,
      tenantId: tenantScope,
      filename: input.filename,
      mimeType: input.mimeType,
      size: originalBytes.byteLength,
      originalKey,
      createdAt: now,
      updatedAt: now,
    })

    const variantRows = (input.variants ?? []).map((variant) => {
      const objectKey = buildVariantKey(tenantScope, assetId, variant.variant, variant.format)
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

    await runInChunks(variantRows, 10, (variant) =>
      r2.put(variant.objectKey, variant.bytes, {
        httpMetadata: { contentType: `image/${variant.format}` },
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
        console.warn('Failed to index asset vector', {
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
        console.warn('Failed to reindex asset vector after rename', {
          id,
          tenantId: tenantScope,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    return updatedAsset
  },

  async deleteMany(db: Database, r2: R2Bucket, ids: string[], tenantId?: string, workerEnv?: Env) {
    const tenantScope = tenantId ?? 'global'
    const uniqueIds = [...new Set(ids.map((id) => id.trim()).filter(Boolean))]
    if (uniqueIds.length === 0) {
      return { deletedIds: [] as string[] }
    }

    const existingAssets = await assetsRepository.findByIds(db, uniqueIds, tenantScope)

    const objectKeys = existingAssets.flatMap((asset) => [
      asset.originalKey,
      ...asset.variants.map((variant) => variant.objectKey),
    ])
    await runInChunks(objectKeys, 20, (objectKey) => r2.delete(objectKey))

    const deletedIds = await assetsRepository.deleteByIds(
      db,
      existingAssets.map((asset) => asset.id),
      tenantScope
    )

    if (deletedIds.length > 0 && workerEnv) {
      try {
        await removeAssetVectors(workerEnv, deletedIds, tenantScope)
      } catch (error) {
        console.warn('Failed to delete asset vectors', {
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
            console.warn('Vector search failed, falling back to lexical search', {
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
