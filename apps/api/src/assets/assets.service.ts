import { eq } from 'drizzle-orm'
import { cdnPurgeService } from '@/cache/cdn-purge.service'
import { estimateDecodedSize, storedAssetBytes } from './storage-bytes'
import { parseImageDimensions } from './image-dimensions'
import { imagePipeline } from './image-pipeline'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import { logger } from '@/observability/logger'
import { assets } from '@/database/schema/assets.schema'
import { R2_GC_INTENT_MIN_AGE_MS, r2GcRepository, sweepR2GcOutbox } from './r2-gc.repository'
import { type AssetRow, type AssetWithVariants, assetsRepository } from './assets.repository'
import {
  DEFAULT_ASSET_ALLOWED_MIME_TYPES,
  imageContentMatchesMimeType,
  isAllowedAssetMimeType,
  isDangerousAssetFile,
  normalizeAllowedAssetMimeTypes,
  resolveAssetMimeType,
} from './file-policy'
import { buildOriginalKey, buildVariantKey } from './r2-keys'
import { indexAssetVector, removeAssetVectors, searchAssetVectorIds } from './vector-search'

export interface UploadAssetInput {
  filename: string
  mimeType: string
  contentBase64?: string
  contentBytes?: Uint8Array
  // Client-generated idempotency key (offline queue persists one per task).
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
    contentBytes?: Uint8Array
  }>
}

interface SemanticAssetSearchInput {
  query: string
  limit?: number
  folder?: string
  mimeTypePrefix?: string
}

type DeferAssetVectorWork = (promise: Promise<unknown>) => void

async function runInChunks<T>(items: T[], chunkSize: number, fn: (item: T) => Promise<unknown>) {
  const failures: unknown[] = []
  for (let i = 0; i < items.length; i += chunkSize) {
    const chunk = items.slice(i, i + chunkSize)
    const results = await Promise.allSettled(chunk.map((item) => fn(item)))
    for (const r of results) {
      if (r.status === 'rejected') failures.push(r.reason)
    }
  }
  if (failures.length > 0) {
    throw failures[0] instanceof Error ? failures[0] : new Error(String(failures[0] ?? 'chunk failed'))
  }
}

function bytesFromBase64(base64: string): Uint8Array {
  const buf = Buffer.from(base64, 'base64')
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}


export const DEFAULT_ASSET_UPLOAD_MAX_BYTES = 5 * 1024 * 1024
export const DEFAULT_ASSET_UPLOAD_MAX_DIMENSION = 2048
export { DEFAULT_ASSET_ALLOWED_MIME_TYPES, normalizeAllowedAssetMimeTypes }

function buildUploadTooLargeMessage(maxUploadBytes: number) {
  return `Asset upload exceeds maximum size of ${maxUploadBytes} bytes`
}

function buildUploadTypeBlockedMessage(mimeType: string) {
  return `Asset upload type is not allowed: ${mimeType || 'unknown'}`
}

function scheduleAssetVectorWork(
  promise: Promise<unknown>,
  defer: DeferAssetVectorWork | undefined
) {
  if (defer) {
    defer(promise)
    return
  }

  void promise
}

function resolveUploadContent(input: UploadAssetInput, maxUploadBytes: number): Uint8Array {
  const estimatedSize = input.contentBytes
    ? input.contentBytes.byteLength
    : estimateDecodedSize(input.contentBase64 ?? '')
  if (estimatedSize > maxUploadBytes) {
    throw new Error(buildUploadTooLargeMessage(maxUploadBytes))
  }

  const originalBytes =
    input.contentBytes ?? (input.contentBase64 ? bytesFromBase64(input.contentBase64) : new Uint8Array(0))
  if (originalBytes.byteLength === 0) { // PE-258: zero-byte uploads rejected
    throw new Error('Upload payload requires asset content')
  }
  if (originalBytes.byteLength > maxUploadBytes) {
    throw new Error(buildUploadTooLargeMessage(maxUploadBytes))
  }
  return originalBytes
}

type VariantUploadRow = {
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
}

function collectVariantRows(params: {
  variants: UploadAssetInput['variants']
  isImage: boolean
  mimeType: string
  tenantScope: string
  assetId: string
  createdAt: string
  // R9 P1-12 (MAIN parity): variant byte budgets enforced pre-write.
  maxVariantBytes?: number
  maxTotalVariantBytes?: number
  maxUploadDimension?: number
  // PE-253: original context for per-variant planned edge caps (MAIN parity).
  originalBytes?: Uint8Array
  width?: number
  height?: number
  tenantId?: string
}): VariantUploadRow[] {
  const plannedMaxEdgeByVariant = new Map<string, number>()
  if (params.isImage && params.originalBytes && params.assetId) {
    for (const planned of imagePipeline.planVariants({
      tenantId: params.tenantId,
      assetId: params.assetId,
      mimeType: params.mimeType,
      bytes: params.originalBytes,
      width: params.width,
      height: params.height,
      maxDimension: params.maxUploadDimension,
    })) {
      const longestEdge = Math.max(planned.width ?? 0, planned.height ?? 0)
      if (longestEdge > 0) plannedMaxEdgeByVariant.set(planned.variant, longestEdge)
    }
  }
  const variantRows: VariantUploadRow[] = []

  // R7 P1 (SAAS parity): bound client-supplied variant fan-out.
  if ((params.variants?.length ?? 0) > 10) {
    throw new Error('Too many asset variants (max 10)')
  }
  let totalVariantBytes = 0
  const seenVariantKeys = new Set<string>()
  for (const variant of params.variants ?? []) {
    const dupKey = `${variant.variant}:${variant.format.trim().toLowerCase()}`
    if (seenVariantKeys.has(dupKey)) {
      throw new Error(`Duplicate asset variant: ${dupKey}`)
    }
    seenVariantKeys.add(dupKey)
    const variantBytes =
      variant.contentBytes ?? (variant.contentBase64 ? bytesFromBase64(variant.contentBase64) : null)
    if (!params.isImage || !variantBytes) continue
    if (params.maxVariantBytes !== undefined && variantBytes.byteLength > params.maxVariantBytes) {
      throw new Error(buildUploadTooLargeMessage(params.maxVariantBytes))
    }
    totalVariantBytes += variantBytes.byteLength
    if (params.maxTotalVariantBytes !== undefined && totalVariantBytes > params.maxTotalVariantBytes) {
      throw new Error(buildUploadTooLargeMessage(params.maxTotalVariantBytes))
    }
    // R15 P3-16 (MAIN parity): normalize format once — storage, object
    // key, and sniffing all use the canonical lowercase form so later
    // findVariant('webp') lookups hit rows written as 'WEBP '.
    const format = variant.format.trim().toLowerCase()
    // R8 P1#7 (MAIN parity): variant bytes must match their declared format.
    const variantMimeType = format === 'original' ? params.mimeType : `image/${format}`
    if (!imageContentMatchesMimeType(variantBytes, variantMimeType)) {
      throw new Error(buildInvalidImageContentMessage(variantMimeType))
    }
    // R32 P2 (AST-A03): DETECTED variant dims first (MAIN parity) — purely
    // declared dims let a 12000px variant store as 100x100.
    const detectedVariantDims = parseImageDimensions(variantBytes)
    if (detectedVariantDims && params.maxUploadDimension !== undefined) {
      assertDimensionWithinLimit(
        detectedVariantDims.width,
        params.maxUploadDimension,
        `variant '${variant.variant}' width`
      )
      assertDimensionWithinLimit(
        detectedVariantDims.height,
        params.maxUploadDimension,
        `variant '${variant.variant}' height`
      )
    }
    const objectKey = buildVariantKey(params.tenantScope, params.assetId, variant.variant, format)
    // R25 A12: fractional variant dims normalize to whole pixels.
    const width =
      detectedVariantDims?.width ??
      (variant.width == null ? null : Math.max(1, Math.round(variant.width)))
    const height =
      detectedVariantDims?.height ??
      (variant.height == null ? null : Math.max(1, Math.round(variant.height)))
    // PE-253: per-variant planned edge cap (thumbnail <=150 scaled) —
    // the global maxUploadDimension cap alone accepted 2048px thumbnails.
    const plannedMaxEdge = plannedMaxEdgeByVariant.get(variant.variant)
    if (plannedMaxEdge !== undefined) {
      assertDimensionWithinLimit(
        Math.max(width ?? 0, height ?? 0),
        plannedMaxEdge,
        `variant '${variant.variant}' longest edge`
      )
    }

    variantRows.push({
      id: crypto.randomUUID(),
      assetId: params.assetId,
      variant: variant.variant,
      format,
      width,
      height,
      fileSize: variantBytes.byteLength,
      objectKey,
      createdAt: params.createdAt,
      bytes: variantBytes,
    })
  }
  return variantRows
}

async function storeVariantsOrRollback(params: {
  db: Database
  r2: R2Bucket
  variantRows: VariantUploadRow[]
  assetId: string
  originalKey: string
  mimeType: string
  tenantScope: string
}) {
  const uploadedVariantKeys = params.variantRows.map((v) => v.objectKey)
  try {
    await runInChunks(params.variantRows, 10, (variant) =>
      params.r2.put(variant.objectKey, variant.bytes, {
        httpMetadata: {
          contentType: variant.format === 'original' ? params.mimeType : `image/${variant.format}`,
        },
      })
    )
    const variants = params.variantRows.map(({ bytes: _bytes, ...row }) => row)
    await assetsRepository.createVariants(params.db, variants)
    return variants
  } catch (err) {
    // R5 P2 #31: NO winner re-read here. The caller created the asset row
    // before this phase, so findById(assetId) returns SELF — the R4 winner
    // check mistook its own row for a concurrent winner, classified its
    // own keys live, and skipped the rollback, leaving a dangling asset
    // row with no variant rows. A genuine concurrent winner cannot exist
    // at this phase: PK contention on the deterministic assetId already
    // resolved at createAsset (the loser returned early). Keys are
    // deterministic per (tenant, assetId), so rolling back our own keys
    // is correct compensation (MAIN parity).
    const orphanKeys = [...uploadedVariantKeys, params.originalKey]
    if (orphanKeys.length > 0) {
      const durable = await r2GcRepository
        .enqueueKeys(params.db, params.tenantScope, orphanKeys)
        .catch(() => false)
      const outcomes = await Promise.allSettled(orphanKeys.map((key) => params.r2.delete(key)))
      if (durable) {
        await Promise.allSettled(
          orphanKeys.map((key, i) =>
            outcomes[i]?.status === 'fulfilled'
              ? // R28 P3 (A44, MAIN parity): tenant-scoped marks.
                r2GcRepository.markSentByKey(params.db, key, params.tenantScope)
              : r2GcRepository.markFailedByKey(params.db, key, params.tenantScope)
          )
        ).catch(() => undefined)
      }
    }
    await params.db.delete(assets).where(eq(assets.id, params.assetId)).catch(() => undefined)
    logger.warn('asset_variant_orphan_cleanup', {
      assetId: params.assetId,
      variantCount: uploadedVariantKeys.length,
      error: err instanceof Error ? err.message : String(err),
    })
    throw err
  }
}

function parseAssetVectorId(id: unknown, expectedTenantScope: string): string | null {
  if (typeof id !== 'string' || id.length === 0) return null
  if (id.startsWith('content:')) return null
  const segments = id.split(':')
  if (segments.length !== 2) return null
  const tenantScope = segments[0]
  const assetId = segments[1]
  if (!tenantScope || !assetId) return null
  // A vector minted under a different tenant stamp must not hand this caller
  // another tenant's asset id even if the index filter was bypassed.
  if (tenantScope !== expectedTenantScope) return null
  return assetId
}

const CLIENT_REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/

function sanitizeClientRequestId(value: unknown): string | undefined {
  return typeof value === 'string' && CLIENT_REQUEST_ID_PATTERN.test(value) ? value : undefined
}

/**
 * Deterministic UUIDv5-shaped id from (tenant, clientRequestId) so an
 * offline-queue replay after an ambiguous failure (server committed,
 * response lost) lands on the same asset instead of minting a duplicate
 * (MAIN parity).
 */
async function deriveIdempotentAssetId(tenantScope: string, clientRequestId: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(`${tenantScope}\u0000${clientRequestId}`)
    )
  )
  digest[6] = (digest[6]! & 0x0f) | 0x50
  digest[8] = (digest[8]! & 0x3f) | 0x80
  const hex = [...digest.slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function buildUploadDimensionExceededMessage(maxDimension: number, label: string) {
  return `Asset upload exceeds maximum dimension of ${maxDimension} pixels (${label})`
}

function buildInvalidImageContentMessage(mimeType: string) {
  return `Invalid image content: bytes do not match declared type ${mimeType}`
}

function assertDimensionWithinLimit(
  value: number | undefined | null,
  maxDimension: number,
  label: string
) {
  // R24 P2-18: non-finite dims (JSON 1e999 -> Infinity, service NaN) are
  // invalid too — they sailed past both checks below and stored verbatim.
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new Error(`Invalid ${label}: dimension must be positive`)
  }
  // R22 P3-08 / R23 P3-13: negative AND zero declared dims are invalid.
  if (typeof value === 'number' && Number.isFinite(value) && value <= 0) {
    throw new Error(`Invalid ${label}: dimension must be positive`)
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > maxDimension) {
    throw new Error(buildUploadDimensionExceededMessage(maxDimension, label))
  }
}

/** R14 P1-11: durable direct-upload intent record (KV). */
export const DIRECT_UPLOAD_INTENT_TTL_SECONDS = 3600

export type DirectUploadIntentRecord = {
  mimeType: string
  size: number
  expiresAt: string
}

export function directUploadIntentKey(tenantScope: string, assetId: string): string {
  return `direct-upload-intent:${tenantScope}:${assetId}`
}

export async function readDirectUploadIntent(
  kv: KVNamespace,
  tenantId: string | undefined,
  assetId: string
): Promise<DirectUploadIntentRecord | null> {
  try {
    const raw = await kv.get(directUploadIntentKey(tenantId ?? 'global', assetId))
    if (!raw) return null
    const parsed = JSON.parse(raw) as DirectUploadIntentRecord
    if (!parsed || typeof parsed.mimeType !== 'string' || typeof parsed.size !== 'number') return null
    if (typeof parsed.expiresAt === 'string' && Date.parse(parsed.expiresAt) <= Date.now()) return null
    return parsed
  } catch {
    return null
  }
}

export async function clearDirectUploadIntent(
  kv: KVNamespace,
  tenantId: string | undefined,
  assetId: string
): Promise<void> {
  await kv.delete(directUploadIntentKey(tenantId ?? 'global', assetId)).catch(() => undefined)
}

/**
 * Settle promises in bounded-concurrency chunks so a large key set cannot
 * exhaust the Worker subrequest budget in one fan-out (MAIN parity).
 */
async function settleInChunks<T>(
  items: T[],
  chunkSize: number,
  fn: (item: T) => Promise<unknown>
): Promise<Array<PromiseSettledResult<unknown>>> {
  const outcomes: Array<PromiseSettledResult<unknown>> = []
  for (let i = 0; i < items.length; i += chunkSize) {
    const chunk = items.slice(i, i + chunkSize)
    outcomes.push(...(await Promise.allSettled(chunk.map((item) => fn(item)))))
  }
  return outcomes
}

/** r2.delete + D1 UPDATE pairs issued concurrently (MAIN parity). */
export const ASSET_GC_CHUNK_SIZE = 8
/**
 * R2 deletes attempted inside a single hardDelete request (MAIN parity).
 * Workers cap subrequests per invocation, so the remainder stays as
 * pending outbox rows and the GC cron drains them — durable, not lost.
 */
export const ASSET_GC_DIRECT_DELETE_BUDGET = 48

export const assetsService = {
  async upload(
    db: Database,
    r2: R2Bucket,
    input: UploadAssetInput,
    tenantId?: string,
    workerEnv?: Env,
    createdBy?: string,
    defer?: DeferAssetVectorWork,
    maxUploadBytes = DEFAULT_ASSET_UPLOAD_MAX_BYTES,
    maxUploadDimension = DEFAULT_ASSET_UPLOAD_MAX_DIMENSION,
    allowedMimeTypes = [...DEFAULT_ASSET_ALLOWED_MIME_TYPES]
  ) {
    const tenantScope = tenantId ?? 'global'
    const now = new Date().toISOString()
    const clientRequestId = sanitizeClientRequestId(input.clientRequestId)
    const assetId = clientRequestId
      ? await deriveIdempotentAssetId(tenantScope, clientRequestId)
      : crypto.randomUUID()
    const originalKey = buildOriginalKey(tenantScope, assetId, input.filename)
    const mimeType = resolveAssetMimeType(input.filename, input.mimeType)
    const normalizedAllowedMimeTypes = normalizeAllowedAssetMimeTypes(allowedMimeTypes)

    if (
      isDangerousAssetFile(input.filename, mimeType) ||
      !isAllowedAssetMimeType(mimeType, normalizedAllowedMimeTypes)
    ) {
      throw new Error(buildUploadTypeBlockedMessage(mimeType))
    }

    // R8 P1#7 (MAIN parity): dimension caps were dead config (_maxUploadDimension
    // unused). Enforce on declared original + variant dimensions.
    assertDimensionWithinLimit(input.width, maxUploadDimension, 'original width')
    assertDimensionWithinLimit(input.height, maxUploadDimension, 'original height')
    for (const variant of input.variants ?? []) {
      assertDimensionWithinLimit(variant.width, maxUploadDimension, `variant '${variant.variant}' width`)
      assertDimensionWithinLimit(variant.height, maxUploadDimension, `variant '${variant.variant}' height`)
    }

    // Idempotent replay: this clientRequestId already committed (the first
    // response was lost). Return the existing asset — including soft-deleted
    // rows, so a replay never falls through to a duplicate put + PK conflict.
    if (clientRequestId) {
      const existing = await assetsRepository
        .findByIdsIncludingDeleted?.(db, [assetId], tenantScope)
        .then((rows) => rows?.[0])
        .catch(() => undefined)
      if (existing) return existing
    }

    const originalBytes = resolveUploadContent(input, maxUploadBytes)

    // R8 P1#7 (MAIN parity): magic-byte check before any R2 write.
    if (mimeType.startsWith('image/') && !imageContentMatchesMimeType(originalBytes, mimeType)) {
      throw new Error(buildInvalidImageContentMessage(mimeType))
    }
    // R31 P2 (S-01): cap + store DETECTED dimensions (MAIN parity below).
    const detectedDims = mimeType.startsWith('image/')
      ? parseImageDimensions(originalBytes)
      : null
    if (detectedDims) {
      assertDimensionWithinLimit(detectedDims.width, maxUploadDimension, 'original width')
      assertDimensionWithinLimit(detectedDims.height, maxUploadDimension, 'original height')
    }

    // R9 P1-12 (MAIN parity): decode + validate variants (sniff, byte
    // budgets) BEFORE the original put and asset-row commit, so a rejected
    // variant leaves nothing behind. Previously this ran post-commit and a
    // bad variant left a live variant-less asset that idempotent retries
    // then returned as-is.
    const isPreImage = mimeType.startsWith('image/')
    const variantRows = collectVariantRows({
      variants: input.variants,
      isImage: isPreImage,
      mimeType,
      tenantScope,
      assetId,
      createdAt: now,
      maxVariantBytes: maxUploadBytes,
      maxTotalVariantBytes: maxUploadBytes * 4 - originalBytes.byteLength,
      maxUploadDimension,
      originalBytes,
      width: detectedDims?.width,
      height: detectedDims?.height,
      tenantId: tenantScope,
    })

    // R6 P1 parity (MAIN): durable GC intent BEFORE the put — an eviction
    // between put and createAsset otherwise orphans the object (nothing
    // lists R2). Deferred claim; cancelled on commit below.
    const gcIntentKeys: string[] = [originalKey]
    let durableGcIntent = await r2GcRepository
      .enqueueKeys(db, tenantScope, gcIntentKeys, {
        notBefore: new Date(Date.now() + R2_GC_INTENT_MIN_AGE_MS).toISOString(),
      })
      .catch(() => false)
    if (!durableGcIntent) {
      logger.warn('asset_upload_gc_intent_failed', {
        assetId,
        detail: 'upload proceeding without durable GC intent; rollback path still enqueues on failure',
      })
    }

    await r2.put(originalKey, originalBytes, {
      httpMetadata: { contentType: mimeType },
    })

    const isImage = mimeType.startsWith('image/')
    const inferredWidth =
      detectedDims?.width ??
      input.width ??
      input.variants?.reduce<number | undefined>(
        (max, variant) => (variant.width && (max === undefined || variant.width > max) ? variant.width : max),
        undefined
      )
    const inferredHeight =
      detectedDims?.height ??
      input.height ??
      input.variants?.reduce<number | undefined>(
        (max, variant) => (variant.height && (max === undefined || variant.height > max) ? variant.height : max),
        undefined
      )

    // R24 P3-10: fractional dims normalize to whole pixels (INTEGER columns).
    const storedWidth = inferredWidth == null ? null : Math.max(1, Math.round(inferredWidth))
    const storedHeight = inferredHeight == null ? null : Math.max(1, Math.round(inferredHeight))
    const storedBlurhash = input.blurhash ?? null

    let asset
    try {
      asset = await assetsRepository.createAsset(db, {
        id: assetId,
        tenantId: tenantScope,
        filename: input.filename,
        mimeType,
        size: originalBytes.byteLength,
        width: storedWidth,
        height: storedHeight,
        blurhash: storedBlurhash,
        createdBy: createdBy ?? null,
        originalKey,
        createdAt: now,
        updatedAt: now,
      })
    } catch (err) {
      // Idempotent-retry race: a concurrent writer may have committed the
      // same deterministic assetId and be serving this very objectKey.
      // Deleting "our" object would destroy the winner's bytes (MAIN parity).
      const winner = await assetsRepository
        .findById(db, assetId, tenantScope)
        .catch(() => undefined)
      if (winner) return winner
      // R37 P3: durable intent BEFORE the inline delete (SAAS/MAIN parity).
      await r2GcRepository.enqueueKeys(db, tenantScope, [originalKey]).catch(() => false)
      await r2.delete(originalKey).catch((deleteErr) => {
        logger.warn('asset_orphan_cleanup_failed', {
          assetId,
          objectKey: originalKey,
          error: deleteErr instanceof Error ? deleteErr.message : String(deleteErr),
        })
      })
      throw err
    }

    // R6 P1: intent-cover the variant keys before their puts as well.
    if (variantRows.length > 0) {
      const variantKeys = variantRows.map((v) => v.objectKey)
      const variantIntent = await r2GcRepository
        .enqueueKeys(db, tenantScope, variantKeys, {
          notBefore: new Date(Date.now() + R2_GC_INTENT_MIN_AGE_MS).toISOString(),
        })
        .catch(() => false)
      durableGcIntent = durableGcIntent || variantIntent
      gcIntentKeys.push(...variantKeys)
    }

    const variants = await storeVariantsOrRollback({ db, r2, variantRows, assetId, originalKey, mimeType, tenantScope })

    // Upload committed: the pre-put GC intents now name LIVE keys — cancel
    // them so no sweep can race the commits above (MAIN parity).
    if (durableGcIntent) {
      await r2GcRepository.cancelKeys(db, tenantScope, gcIntentKeys).catch(() => 0)
    }

    // Recheck deletion and current metadata after storage, reusing the byte-free variant rows.
    const currentAsset = await assetsRepository.findCurrentById(db, asset.id, tenantScope)
    if (!currentAsset) return undefined
    const createdAsset: AssetWithVariants = { ...currentAsset, variants }

    if (workerEnv) {
      scheduleAssetVectorWork(
        indexAssetVector(workerEnv, createdAsset, tenantScope).catch((error) => {
          logger.warn('asset_vector_index_failed', {
            assetId,
            tenantId: tenantScope,
            error: error instanceof Error ? error.message : String(error),
          })
        }),
        defer
      )
    }

    return createdAsset
  },

  async createDirectUploadIntent(
    input: {
      filename: string
      mimeType: string
      size: number
    },
    tenantId?: string,
    // R14 P1-11: when KV is supplied the intent is recorded durably so
    // the PUT and complete routes can bind the upload to the declared
    // mime/size and expiry instead of trusting any bare assetId in the
    // URL. Callers without KV keep the legacy stateless mint (tests).
    kv?: KVNamespace,
    // R16 P14: when db is supplied, a deferred GC intent is enqueued for
    // the staged key (notBefore past intent expiry) so PUT-without-complete
    // bytes are reclaimed instead of leaking in R2 forever.
    db?: Database,
    // R21 P2-19: tenant slug for the canonical scoped uploadUrl prefix.
    tenantSlug?: string
  ): Promise<{
    assetId: string
    objectKey: string
    uploadUrl: string
    expiresAt: string
    headers: Record<string, string>
  }> {
    const tenantScope = tenantId ?? 'global'
    const assetId = crypto.randomUUID()
    // R5 P1 #9: the PUT route derives `${tenantScope}/${assetId}/original`
    // (no extension — it never sees the filename). Minting `original.${ext}`
    // here made complete register a key that was never written while the
    // real bytes orphaned at the no-extension key. One canonical key shape.
    const objectKey = `${tenantScope}/${assetId}/original`
    const expiresAt = new Date(Date.now() + DIRECT_UPLOAD_INTENT_TTL_SECONDS * 1000).toISOString()
    // R21 P2-19: the PUT resolves tenant scope from the path; a bare
    // /api/admin URL resolved 'global' and missed the tenant-minted
    // intent. Canonical scoped prefix when the slug is known.
    const uploadUrl = tenantSlug
      ? `/api/tenants/${tenantSlug}/api/admin/assets/direct-upload/${assetId}`
      : `/api/admin/assets/direct-upload/${assetId}`

    if (db) {
      await r2GcRepository.enqueueKeys(db, tenantScope, [objectKey], {
        notBefore: new Date(Date.parse(expiresAt) + 60_000).toISOString(),
      })
    }

    if (kv) {
      await kv.put(
        directUploadIntentKey(tenantScope, assetId),
        JSON.stringify({ mimeType: input.mimeType, size: input.size, expiresAt } satisfies DirectUploadIntentRecord),
        { expirationTtl: DIRECT_UPLOAD_INTENT_TTL_SECONDS }
      )
    }

    return {
      assetId,
      objectKey,
      uploadUrl,
      expiresAt,
      headers: {
        'Content-Type': input.mimeType,
        'x-amz-meta-tenant': tenantScope,
        'x-amz-meta-asset-id': assetId,
      },
    }
  },

  async confirmDirectUpload(
    db: Database,
    input: {
      assetId: string
      filename: string
      mimeType: string
      size: number
      objectKey: string
      width?: number | null
      height?: number | null
      createdBy?: string | null
    },
    tenantId?: string
  ): Promise<AssetRow> {
    const tenantScope = tenantId ?? 'global'
    const now = new Date().toISOString()
    const asset = await assetsRepository.createAsset(db, {
      id: input.assetId,
      tenantId: tenantScope,
      filename: input.filename,
      mimeType: input.mimeType,
      size: input.size,
      width: input.width ?? null,
      height: input.height ?? null,
      blurhash: null,
      // R37 P3: creator stamp parity with the classic upload path.
      createdBy: input.createdBy ?? null,
      originalKey: input.objectKey,
      createdAt: now,
      updatedAt: now,
    })
    // R8 P1#8 (MAIN parity): the row is live now — cancel any pending GC
    // intent for this key so a stale sweep holder's lease fence trips
    // instead of deleting the just-confirmed object.
    await r2GcRepository.cancelKeys(db, tenantScope, [input.objectKey]).catch(() => 0)
    return asset
  },

  async list(db: Database, tenantId?: string, options: { deletedOnly?: boolean } = {}) {
    return assetsRepository.findAll(db, tenantId, options)
  },

  async usage(db: Database, tenantId?: string) {
    if (tenantId) {
      return [await assetsRepository.summarizeUsage(db, tenantId)]
    }
    return assetsRepository.summarizeUsageByTenant(db)
  },

  async getById(db: Database, id: string, tenantId?: string) {
    return assetsRepository.findById(db, id, tenantId)
  },

  async updateFilename(
    db: Database,
    id: string,
    filename: string,
    tenantId?: string,
    workerEnv?: Env,
    defer?: DeferAssetVectorWork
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

    // No-op rename guard: skip the write AND the vector re-embed when the
    // normalized name equals the current filename.
    const current = await assetsRepository.findById(db, id, tenantScope)
    if (current && current.filename === normalized) {
      return current
    }

    const updatedAsset = await assetsRepository.updateFilename(db, id, normalized, tenantScope)
    if (updatedAsset && workerEnv) {
      scheduleAssetVectorWork(
        indexAssetVector(workerEnv, updatedAsset, tenantScope).catch((error) => {
          logger.warn('asset_vector_reindex_failed', {
            id,
            tenantId: tenantScope,
            error: error instanceof Error ? error.message : String(error),
          })
        }),
        defer
      )
    }

    return updatedAsset
  },

  async softDelete(
    db: Database,
    r2: R2Bucket,
    id: string,
    tenantId?: string,
    workerEnv?: Env,
    defer?: DeferAssetVectorWork
  ) {
    return this.deleteMany(db, r2, [id], tenantId, workerEnv, defer)
  },

  async deleteMany(
    db: Database,
    _r2: R2Bucket,
    ids: string[],
    tenantId?: string,
    workerEnv?: Env,
    defer?: DeferAssetVectorWork
  ) {
    const tenantScope = tenantId ?? 'global'
    const uniqueIds = [...new Set(ids.map((id) => id.trim()).filter(Boolean))]
    // Ticket 6b (MAIN parity): one request can never fan out an unbounded
    // destructive IN(...) — the controller caps at the edge, this asserts
    // for non-HTTP callers.
    if (uniqueIds.length > 100) {
      throw new Error('Maximum 100 IDs per asset delete request')
    }
    if (uniqueIds.length === 0) {
      return { deletedIds: [] as string[], deletedBytes: 0 }
    }

    const existingAssets = await assetsRepository.findByIds(db, uniqueIds, tenantScope)
    const deletedIds = await assetsRepository.softDeleteByIds(
      db,
      existingAssets.map((asset) => asset.id),
      tenantScope
    )
    const deletedSet = new Set(deletedIds)
    const deletedBytes = existingAssets
      .filter((asset) => deletedSet.has(asset.id))
      .reduce((sum, asset) => sum + storedAssetBytes(asset), 0)

    if (deletedIds.length > 0 && workerEnv) {
      // R6 P2 (MAIN parity): purge immutable asset edge copies on delete.
      // R7 P1: awaited inline — the deferred/void scheduling dropped the
      // purge silently whenever no defer hook was wired (isolate freeze),
      // leaving 1y edge copies of deleted assets servable.
      await cdnPurgeService
        .purgeCloudflareCacheTags(
          workerEnv,
          deletedIds.map((assetId) => `t:${tenantScope}:a:${assetId}`)
        )
        .catch((error) => {
          logger.warn('asset_cache_purge_failed', {
            tenantId: tenantScope,
            count: deletedIds.length,
            error: error instanceof Error ? error.message : String(error),
          })
          return null
        })
      scheduleAssetVectorWork(
        removeAssetVectors(workerEnv, deletedIds, tenantScope).catch((error) => {
          logger.warn('asset_vector_delete_failed', {
            tenantId: tenantScope,
            count: deletedIds.length,
            error: error instanceof Error ? error.message : String(error),
          })
        }),
        defer
      )
    }

    return { deletedIds, deletedBytes }
  },

  // R38 P2: restore soft-deleted assets (trash). Clears deletedAt,
  // cancels pending GC intents for the asset keys, and re-indexes
  // vectors removed at delete time.
  async restoreMany(
    db: Database,
    ids: string[],
    tenantId?: string,
    workerEnv?: Env,
    defer?: DeferAssetVectorWork
  ): Promise<{ restoredIds: string[]; restoredBytes: number }> {
    const tenantScope = tenantId ?? 'global'
    const uniqueIds = [...new Set(ids.map((id) => id.trim()).filter(Boolean))]
    if (uniqueIds.length > 100) {
      throw new Error('Maximum 100 IDs per asset restore request')
    }
    if (uniqueIds.length === 0) {
      return { restoredIds: [], restoredBytes: 0 }
    }
    const existingAssets = await assetsRepository.findByIdsIncludingDeleted(
      db,
      uniqueIds,
      tenantScope
    )
    const restorable = existingAssets.filter((asset) => asset.deletedAt != null)
    const restoredIds = await assetsRepository.restoreByIds(
      db,
      restorable.map((asset) => asset.id),
      tenantScope
    )
    // R43 PE-218: restore re-meters bytes credited at soft-delete.
    let restoredBytes = 0
    if (restoredIds.length > 0) {
      const restoredSet = new Set(restoredIds)
      const restoredAssets = restorable.filter((asset) => restoredSet.has(asset.id))
      restoredBytes = restoredAssets.reduce((sum, asset) => sum + storedAssetBytes(asset), 0)
      const keys = restoredAssets.flatMap((asset) => [
        asset.originalKey,
        ...(asset.variants ?? []).map((variant) => variant.objectKey),
      ]).filter((key): key is string => typeof key === 'string' && key.length > 0)
      if (keys.length > 0) {
        await r2GcRepository.cancelKeys(db, tenantScope, keys).catch(() => 0)
      }
      if (workerEnv) {
        await cdnPurgeService
          .purgeCloudflareCacheTags(
            workerEnv,
            restoredIds.map((assetId) => `t:${tenantScope}:a:${assetId}`)
          )
          .catch((error) => {
            logger.warn('asset_cache_purge_failed', {
              tenantId: tenantScope,
              count: restoredIds.length,
              error: error instanceof Error ? error.message : String(error),
            })
            return null
          })
        scheduleAssetVectorWork(
          Promise.allSettled(
            restoredAssets.map((asset) => indexAssetVector(workerEnv, asset, tenantScope))
          ).then((results) => {
            for (const result of results) {
              if (result.status === 'rejected') {
                logger.warn('asset_vector_restore_index_failed', {
                  tenantId: tenantScope,
                  error: result.reason instanceof Error ? result.reason.message : String(result.reason),
                })
              }
            }
          }),
          defer
        )
      }
    }
    return { restoredIds, restoredBytes }
  },

  async hardDelete(
    db: Database,
    r2: R2Bucket,
    ids: string[],
    tenantId?: string,
    workerEnv?: Env,
    defer?: DeferAssetVectorWork
  ): Promise<{ deletedIds: string[]; r2Failures: string[]; deletedBytes: number }> {
    const tenantScope = tenantId ?? 'global'
    const uniqueIds = [...new Set(ids.map((id) => id.trim()).filter(Boolean))]
    // R10 P2-28 (MAIN parity): cap before the GC-intent enqueue fan-out; the
    // repository backstop alone still let an unbounded id list enqueue first.
    if (uniqueIds.length > 100) {
      throw new Error('Maximum 100 IDs per asset hard-delete request')
    }
    if (uniqueIds.length === 0) {
      return { deletedIds: [], r2Failures: [], deletedBytes: 0 }
    }

    const existingAssets = await assetsRepository.findByIdsIncludingDeleted(
      db,
      uniqueIds,
      tenantScope
    )
    if (existingAssets.length === 0) {
      return { deletedIds: [], r2Failures: [], deletedBytes: 0 }
    }

    const keysById = new Map(
      existingAssets.map((asset) => [
        asset.id,
        [
          asset.originalKey,
          ...(asset.variants ?? []).map((variant) => variant.objectKey),
        ].filter((key): key is string => typeof key === 'string' && key.length > 0),
      ])
    )
    // Intent BEFORE commit (MAIN parity): a crash between the row commit
    // and the enqueue would strand unreachable R2 objects forever.
    const allKeys = existingAssets.flatMap((asset) => keysById.get(asset.id) ?? [])
    const durable = await r2GcRepository
      .enqueueKeys(db, tenantScope, allKeys)
      .catch(() => false)

    let deletedIds: string[]
    try {
      deletedIds = await assetsRepository.deleteByIds(
        db,
        existingAssets.map((asset) => asset.id),
        tenantScope
      )
    } catch (deleteErr) {
      if (durable) {
        await r2GcRepository.cancelKeys(db, tenantScope, allKeys).catch(() => 0)
      }
      throw deleteErr
    }
    const keysToDelete = deletedIds.flatMap((id) => keysById.get(id) ?? [])
    if (durable && deletedIds.length < existingAssets.length) {
      // Partial commit: retire intents for rows that survived.
      const survivingKeys = existingAssets
        .filter((asset) => !deletedIds.includes(asset.id))
        .flatMap((asset) => keysById.get(asset.id) ?? [])
      await r2GcRepository.cancelKeys(db, tenantScope, survivingKeys).catch(() => 0)
    }
    const deletedSet = new Set(deletedIds)
    const deletedBytes = existingAssets
      .filter((asset) => deletedSet.has(asset.id) && !asset.deletedAt)
      .reduce((sum, asset) => sum + storedAssetBytes(asset), 0)

    const r2Failures: string[] = []
    if (durable) {
      // Bounded by design (MAIN parity): one r2.delete plus one D1 UPDATE
      // per key, in chunks of ASSET_GC_CHUNK_SIZE, up to
      // ASSET_GC_DIRECT_DELETE_BUDGET keys per invocation. Keys past the
      // budget stay pending in the outbox for the GC cron — deferring is
      // not data loss, whereas an unbounded fan-out aborts the Worker
      // invocation mid-loop and strands the rest unreported.
      const attemptedKeys = keysToDelete.slice(0, ASSET_GC_DIRECT_DELETE_BUDGET)
      const deferredKeys = keysToDelete.slice(ASSET_GC_DIRECT_DELETE_BUDGET)
      const outcomes = await settleInChunks(
        attemptedKeys,
        ASSET_GC_CHUNK_SIZE,
        async (key) => {
          try {
            await r2.delete(key)
            await r2GcRepository.markSentByKey(db, key, tenantScope)
          } catch (err) {
            await r2GcRepository.markFailedByKey(db, key, tenantScope)
            throw err
          }
        }
      )
      outcomes.forEach((outcome, index) => {
        if (outcome.status === 'rejected') r2Failures.push(attemptedKeys[index] as string)
      })
      if (deferredKeys.length > 0) {
        logger.warn('asset_gc_deferred_to_outbox', {
          tenantId: tenantScope,
          deferred: deferredKeys.length,
          attempted: attemptedKeys.length,
          budget: ASSET_GC_DIRECT_DELETE_BUDGET,
        })
      }
    } else {
      // No ledger: keys cannot be deferred, so every one is attempted now
      // (bounded concurrency) and reported rather than thrown — the DB
      // rows are already committed. Loud, because failures leak objects.
      const outcomes = await settleInChunks(keysToDelete, ASSET_GC_CHUNK_SIZE, (key) =>
        r2.delete(key)
      )
      keysToDelete.forEach((key, index) => {
        if (outcomes[index]?.status === 'rejected') r2Failures.push(key)
      })
      logger.warn('asset_gc_outbox_unavailable', {
        tenantId: tenantScope,
        keys: keysToDelete.length,
      })
    }
    if (r2Failures.length > 0) {
      logger.warn('asset_r2_cleanup_failed', {
        tenantId: tenantScope,
        count: r2Failures.length,
        objectKeys: r2Failures,
      })
    }

    if (deletedIds.length > 0 && workerEnv) {
      // R7 P1 (MAIN parity): hardDelete is the last-chance path — purge
      // the immutable edge copies inline (previously vector-only, so a
      // hard-deleted asset stayed servable from edge for its full TTL).
      await cdnPurgeService
        .purgeCloudflareCacheTags(
          workerEnv,
          deletedIds.map((assetId) => `t:${tenantScope}:a:${assetId}`)
        )
        .catch((error) => {
          logger.warn('asset_cache_purge_failed', {
            tenantId: tenantScope,
            count: deletedIds.length,
            error: error instanceof Error ? error.message : String(error),
          })
          return null
        })
      scheduleAssetVectorWork(
        removeAssetVectors(workerEnv, deletedIds, tenantScope).catch((error) => {
          logger.warn('asset_vector_delete_failed', {
            tenantId: tenantScope,
            count: deletedIds.length,
            error: error instanceof Error ? error.message : String(error),
          })
        }),
        defer
      )
    }

    return { deletedIds, r2Failures, deletedBytes }
  },

  async gcSoftDeleted(
    db: Database,
    r2: R2Bucket,
    input: { olderThanDays?: number; limit?: number; tenantId?: string } = {},
    workerEnv?: Env,
    defer?: DeferAssetVectorWork
  ): Promise<{
    deletedIds: string[]
    r2Failures: string[]
    r2Gc?: { deleted: number; failed: number; inconclusive?: true; reason?: string }
  }> {
    // R15 P3-14: negative/invalid retention must not collapse to 1 day
    // (premature GC of just-soft-deleted assets); fall back to the 30d default.
    const requestedDays = Math.floor(input.olderThanDays ?? 30)
    const olderThanDays = Math.min(365, requestedDays >= 1 ? requestedDays : 30)
    const limit = Math.min(100, Math.max(1, Math.floor(input.limit ?? 50) || 50))
    const cutoffIso = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000).toISOString()

    const stale = await assetsRepository.findSoftDeletedBefore(db, {
      cutoffIso,
      limit,
      tenantId: input.tenantId,
    })
    if (stale.length === 0) {
      // Still sweep: previously enqueued intents must not wait for newly
      // stale rows to exist before being retried (MAIN parity).
      const swept = await sweepR2GcOutbox(db, r2, { limit: 50, tenantId: input.tenantId })
      if (swept.inconclusive === true) {
        logger.error('asset_gc_sweep_inconclusive', {
          tenantId: input.tenantId ?? 'all',
          reason: swept.reason ?? 'outbox sweep could not determine whether R2 objects are still owed',
        })
      } else if (swept.deleted > 0 || swept.failed > 0) {
        logger.warn('asset_gc_sweep_summary', {
          tenantId: input.tenantId ?? 'all',
          sweptDeleted: swept.deleted,
          sweptFailed: swept.failed,
        })
      }
      return {
        deletedIds: [],
        r2Failures: [],
        r2Gc: {
          deleted: swept.deleted,
          failed: swept.failed,
          ...(swept.inconclusive === true ? { inconclusive: true as const, reason: swept.reason } : {}),
        },
      }
    }

    const idsByTenant = new Map<string, string[]>()
    for (const row of stale) {
      const scope = row.tenantId ?? input.tenantId ?? 'global'
      const current = idsByTenant.get(scope)
      if (current) current.push(row.id)
      else idsByTenant.set(scope, [row.id])
    }

    const deletedIds: string[] = []
    const r2Failures: string[] = []
    for (const [scope, scopeIds] of idsByTenant) {
      const result = await this.hardDelete(db, r2, scopeIds, scope, workerEnv, defer)
      deletedIds.push(...result.deletedIds)
      r2Failures.push(...result.r2Failures)
    }
    const swept = await sweepR2GcOutbox(db, r2, { limit: 50, tenantId: input.tenantId })
    if (swept.inconclusive === true) {
      logger.error('asset_gc_sweep_inconclusive', {
        tenantId: input.tenantId ?? 'all',
        reason: swept.reason ?? 'outbox sweep could not determine whether R2 objects are still owed',
      })
    } else if (swept.deleted > 0 || swept.failed > 0) {
      logger.warn('asset_gc_sweep_summary', {
        tenantId: input.tenantId ?? 'all',
        sweptDeleted: swept.deleted,
        sweptFailed: swept.failed,
      })
    }
    return {
      deletedIds,
      r2Failures,
      r2Gc: {
        deleted: swept.deleted,
        failed: swept.failed,
        ...(swept.inconclusive === true ? { inconclusive: true as const, reason: swept.reason } : {}),
      },
    }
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

    const matchedIds: string[] = []
    const scoreByAssetId = new Map<string, number | undefined>()
    for (const match of vectorMatches) {
      const assetId = parseAssetVectorId(match.id, tenantScope)
      if (assetId === null) continue
      if (!scoreByAssetId.has(assetId)) matchedIds.push(assetId)
      scoreByAssetId.set(assetId, match.score)
    }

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
    const asset = await assetsRepository.findById(db, id, tenantScope)
    if (!asset) {
      return null
    }
    // Published-reference gate: draft-only media must not resolve
    // anonymously just because slug+UUID are known. (MAIN parity.)
    const referenced = await assetsRepository.hasPublishedReference(db, {
      assetId: asset.id,
      filename: asset.filename,
      tenantId: tenantScope,
    })
    if (!referenced) {
      return null
    }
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
    | { success: true; data: { key: string; contentType: string; fallbackKey: string; fallbackContentType: string } }
    | { success: false; error: { message: string } }
  > {
    // R29 P2 (A10, MAIN parity): absent scope defaults to 'global' instead
    // of throwing before the hasPublishedReference default below.
    const asset = await assetsRepository.findById(db, id, tenantId?.trim() || 'global')
    if (!asset) {
      return { success: false, error: { message: 'Asset not found' } }
    }

    const referenced = await assetsRepository.hasPublishedReference(db, {
      assetId: asset.id,
      filename: asset.filename,
      tenantId: tenantId ?? 'global',
    })
    if (!referenced) {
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
            fallbackKey: asset.originalKey,
            fallbackContentType: asset.mimeType,
          },
        }
      }
    }

    return {
      success: true,
      data: {
        key: asset.originalKey,
        contentType: asset.mimeType,
        fallbackKey: asset.originalKey,
        fallbackContentType: asset.mimeType,
      },
    }
  },
}
