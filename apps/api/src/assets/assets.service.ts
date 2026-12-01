import { eq, inArray } from 'drizzle-orm'
import { cdnPurgeService } from '@/cache/cdn-purge.service'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import { ENTRY_BATCH_MAX_IDS } from '@/entries/entries.repository'
import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'
import { assets } from '@/database/schema/assets.schema'
import { cacheTags } from '@/database/schema/cache.schema'
import { buildAssetCacheTags } from '@/public/asset-cache-tags'
import { r2GcRepository, sweepR2GcOutbox } from './r2-gc.repository'
import { type AssetWithVariants, assetsRepository } from './assets.repository'
import {
  DEFAULT_ASSET_ALLOWED_MIME_TYPES,
  MEDIA_UPLOAD_MAX_BYTES_HARD_CEILING,
  imageContentMatchesMimeType,
  isAllowedAssetMimeType,
  isDangerousAssetFile,
  normalizeAllowedAssetMimeTypes,
  resolveAssetMimeType,
} from './file-policy'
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

/**
 * Same bounded-chunk shape as `runInChunks`, but per-item outcomes are kept and
 * index-aligned with the input so a caller can report which keys failed instead
 * of aborting on the first rejection.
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

/**
 * Bulk asset id lists share the entries batch convention, so one request can
 * never carry an unbounded destructive fan-out.
 */
export const ASSET_BATCH_MAX_IDS = ENTRY_BATCH_MAX_IDS
/** r2.delete + D1 UPDATE pairs issued concurrently. */
export const ASSET_GC_CHUNK_SIZE = 8
/**
 * R2 deletes attempted inside a single request. Workers cap subrequests per
 * invocation, so the remainder stays as pending outbox rows and the GC cron
 * drains them — durable, not lost.
 */
export const ASSET_GC_DIRECT_DELETE_BUDGET = 48

function assertAssetBatchWithinCap(uniqueIds: string[], operation: string) {
  if (uniqueIds.length > ASSET_BATCH_MAX_IDS) {
    throw new Error(`Maximum ${ASSET_BATCH_MAX_IDS} IDs per asset ${operation} request`)
  }
}

/**
 * Retire durable R2-delete intents whose asset rows survived a failed or
 * partially applied hard delete, then re-raise the caller's own error.
 *
 * Best-effort by construction: the compensation must never replace the original
 * failure (that is what tells the operator the commit did not happen), so every
 * path here swallows and logs. Loud, because a pending intent for a live object
 * is a latent data-loss trigger until the sweep's live-row guard retires it.
 */
async function compensateGcIntents(
  db: Database,
  tenantScope: string,
  keys: string[],
  reason: 'commit_failed' | 'partial_commit'
): Promise<void> {
  try {
    const cancelled = await r2GcRepository.cancelKeys(db, tenantScope, keys)
    logger.warn('r2_gc_intent_compensation', {
      tenantId: tenantScope,
      reason,
      keys: keys.length,
      cancelled,
      // Bounded sample, consistent with the sweep-side guard log.
      sampleKeys: keys.slice(0, 10),
      note:
        'hard delete intent retired because the asset rows are still live; the objects were left intact',
    })
    incrementMetric('asset_gc_intent_compensated_total', { reason })
  } catch (err) {
    logger.error('r2_gc_intent_compensation_failed', {
      tenantId: tenantScope,
      reason,
      keys: keys.length,
      error: err instanceof Error ? err.message : String(err),
      note: 'the sweep-side live-asset guard is the only remaining protection for these keys',
    })
  }
}

/**
 * Durable rollback of orphaned R2 keys after a failed upload — mirrors the
 * three-phase shape of `hardDelete` in this same file, including its ordering
 * rationale: the outbox row is the only durable copy of an object key (nothing
 * in src/ ever calls r2.list), so the intent must be written before anything
 * that destroys a reference to the key.
 *
 * Phase order (the order IS the invariant):
 *   1. `enqueueKeys` FIRST, before every destructive step: an invocation that
 *      dies right after this await still leaves the keys named in the ledger.
 *      `afterIntent` (the variant path passes the half-created asset-row
 *      removal) runs immediately after the intent, so the row the sweep's
 *      live-reference guard could use to retire these intents is gone before
 *      the inline-delete loop stretches the window.
 *   2. The inline `r2.delete` calls are an optimization, never the guarantee:
 *      success finalises the row 'sent'; a rejection is counted into
 *      `r2Failures` and left 'pending' (via markFailedByKey) for
 *      sweepR2GcOutbox to retry with backoff. Key count is bounded by
 *      1 + MAX_ASSET_VARIANTS, well inside ASSET_GC_DIRECT_DELETE_BUDGET, so
 *      there is no deferred remainder to log here.
 *   3. Failures are logged BY KEY (bounded sample, the `sampleKeys` idiom in
 *      compensateGcIntents) and counted in metrics — never a count-only warn
 *      whose orphan set cannot be reconstructed.
 *
 * There is deliberately NO compensateGcIntents call here: compensateGcIntents
 * CANCELS intents to protect live rows, but this path removes the asset row
 * because the upload genuinely failed — the intent must outlive the row, and
 * there is no live row left to defend.
 *
 * HONEST LIMIT (same blind spot as the one documented in hardDelete): a Worker
 * invocation aborted BETWEEN the awaits runs no catch block at all, so this
 * compensation is best-effort. What contains that window is the phase order
 * above — the intent lands before anything destructive — NOT this code. And if
 * enqueueKeys itself fails (`durable === false`), these keys exist only in the
 * log lines below: anything whose inline delete then also fails is a permanent
 * leak, which is exactly why that branch is loud (event + metric).
 */
async function rollbackUploadedKeys(
  db: Database,
  r2: R2Bucket,
  tenantScope: string,
  keys: string[],
  opts: {
    event: string
    phase: 'upload_original' | 'upload_variants'
    assetId: string
    context?: Record<string, unknown>
    error: unknown
    /** Destructive DB step run immediately after the durable intent lands. */
    afterIntent?: () => Promise<unknown>
  }
): Promise<void> {
  const durable = await r2GcRepository.enqueueKeys(db, tenantScope, keys).catch(() => false)
  if (durable) incrementMetric('asset_gc_rollback_enqueued_total', { phase: opts.phase })

  // Row removal stays best-effort by design — the caller-facing error must
  // remain the upload failure, not the cleanup — but it is no longer silent:
  // the outcome rides along in the rollback event.
  let rowRetired: boolean | undefined
  if (opts.afterIntent) {
    rowRetired = true
    try {
      await opts.afterIntent()
    } catch {
      rowRetired = false
    }
  }

  const r2Failures: string[] = []
  const outcomes = await settleInChunks(keys, ASSET_GC_CHUNK_SIZE, async (key) => {
    try {
      await r2.delete(key)
      if (durable) await r2GcRepository.markSentByKey(db, key, tenantScope)
    } catch (err) {
      // Same finalisation idiom as hardDelete: the row keeps a retry budget
      // instead of silently swallowing the rejection the old allSettled ate.
      if (durable) await r2GcRepository.markFailedByKey(db, key, tenantScope)
      throw err
    }
  })
  keys.forEach((key, index) => {
    if (outcomes[index]?.status === 'rejected') r2Failures.push(key)
  })

  if (!durable) {
    logger.warn('asset_gc_outbox_unavailable', {
      tenantId: tenantScope,
      phase: opts.phase,
      assetId: opts.assetId,
      keys: keys.length,
      // Bounded sample, consistent with the compensation/guard logs.
      sampleKeys: keys.slice(0, 10),
      note: 'upload-rollback delete intents could not be persisted; any object whose inline delete also failed exists only in this log line',
    })
    incrementMetric('asset_gc_outbox_unavailable_total', { reason: 'upload_rollback' })
  }

  logger.warn(opts.event, {
    tenantId: tenantScope,
    phase: opts.phase,
    assetId: opts.assetId,
    ...opts.context,
    keysAttempted: keys.length,
    sampleKeys: keys.slice(0, 10),
    r2Failures: r2Failures.length,
    failedKeys: r2Failures.slice(0, 10),
    durable,
    ...(rowRetired === undefined ? {} : { rowRetired }),
    error: opts.error instanceof Error ? opts.error.message : String(opts.error),
  })

  // Keep the established alert name firing on every path where the cleanup
  // itself failed (it used to fire only on the original path), now with the
  // keys and the durability flag so the orphan set is reconstructable even
  // when the ledger write did not.
  if (r2Failures.length > 0 && opts.event !== 'asset_orphan_cleanup_failed') {
    logger.warn('asset_orphan_cleanup_failed', {
      tenantId: tenantScope,
      phase: opts.phase,
      assetId: opts.assetId,
      count: r2Failures.length,
      failedKeys: r2Failures.slice(0, 10),
      durable,
    })
  }
}

/** Asset tag rows deleted per statement, matching the tag-read chunk convention. */
const ASSET_TAG_DELETE_CHUNK_SIZE = 50

/**
 * Purge tags for one asset, spelled by the same helper that writes the response
 * `Cache-Tag` header — a purge that guesses the grammar does not match the edge.
 */
function assetCacheTagsFor(asset: Pick<AssetWithVariants, 'id' | 'variants'>): string[] {
  const tags = new Set<string>()
  const variants = new Set(
    (asset.variants ?? []).map((variant) => variant.variant).filter((name) => typeof name === 'string')
  )
  tags.add(buildAssetCacheTags(asset.id))
  for (const variant of variants) {
    for (const tag of buildAssetCacheTags(asset.id, variant).split(',')) {
      if (tag) tags.add(tag)
    }
  }
  return [...tags].filter(Boolean)
}

/**
 * Purge the edge copies of assets that stopped being servable.
 *
 * Asset responses are served `immutable` with `asset:<id>` /
 * `asset-variant:<id>:<variant>` tags, so without a purge the bytes stay at the
 * edge for the full freshness lifetime after the row is gone — soft delete
 * included, because the public path stops serving the row the moment
 * `deletedAt` is set. Runs inline rather than deferred: a detached purge can be
 * cut off when the request ends, and there is no retry path for it.
 *
 * Never fails the delete it follows; a skipped or failed purge is logged and
 * counted.
 */
async function purgeAssetCaches(
  db: Database,
  env: Partial<Env> | undefined,
  deletedAssets: Array<Pick<AssetWithVariants, 'id' | 'variants'>>,
  path: 'asset_delete' | 'asset_hard_delete'
): Promise<void> {
  const tags = [...new Set(deletedAssets.flatMap(assetCacheTagsFor))]
  if (tags.length === 0) return

  try {
    for (let i = 0; i < tags.length; i += ASSET_TAG_DELETE_CHUNK_SIZE) {
      await db
        .delete(cacheTags)
        .where(inArray(cacheTags.tag, tags.slice(i, i + ASSET_TAG_DELETE_CHUNK_SIZE)))
    }
  } catch (err) {
    logger.error('asset_cache_tag_teardown_failed', {
      path,
      tags: tags.length,
      error: err instanceof Error ? err.message : String(err),
    })
  }

  try {
    const result = await cdnPurgeService.purgeCloudflareCacheTags(env, tags)
    if (result.skipped && result.reason !== 'no_tags') {
      incrementMetric('cdn_purge_skipped_total', {
        reason: result.reason ?? 'unconfigured',
        path,
      })
      logger.warn('cdn_purge_skipped', {
        path,
        reason: result.reason ?? 'unconfigured',
        tags: tags.length,
        detail: 'asset responses are served immutable: edge copies stay until TTL',
      })
    }
  } catch (err) {
    logger.error('cdn_purge_error', {
      path,
      tags: tags.length,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

function bytesFromBase64(base64: string): Uint8Array {
  const buf = Buffer.from(base64, 'base64')
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

function estimateDecodedSize(base64: string): number {
  const normalized = base64.trim()
  if (normalized.length === 0) return 0
  const padding = normalized.endsWith('==') ? 2 : normalized.endsWith('=') ? 1 : 0
  return Math.floor((normalized.length * 3) / 4) - padding
}

export const DEFAULT_ASSET_UPLOAD_MAX_BYTES = 5 * 1024 * 1024
export const DEFAULT_ASSET_UPLOAD_MAX_DIMENSION = 2048
/** Maximum number of client-supplied variants per upload request. */
export const MAX_ASSET_VARIANTS = 10
/**
 * Total decoded request budget = maxUploadBytes * multiplier (original +
 * all variants combined), so many small variants cannot exhaust storage.
 */
export const ASSET_UPLOAD_TOTAL_BUDGET_MULTIPLIER = 4
export { DEFAULT_ASSET_ALLOWED_MIME_TYPES, normalizeAllowedAssetMimeTypes }

function buildUploadTooLargeMessage(maxUploadBytes: number) {
  return `Asset upload exceeds maximum size of ${maxUploadBytes} bytes`
}

function buildUploadTypeBlockedMessage(mimeType: string) {
  return `Asset upload type is not allowed: ${mimeType || 'unknown'}`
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
  if (typeof value === 'number' && Number.isFinite(value) && value > maxDimension) {
    throw new Error(buildUploadDimensionExceededMessage(maxDimension, label))
  }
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
    const assetId = crypto.randomUUID()
    const originalKey = buildOriginalKey(tenantScope, assetId, input.filename)
    const mimeType = resolveAssetMimeType(input.filename, input.mimeType)
    const normalizedAllowedMimeTypes = normalizeAllowedAssetMimeTypes(allowedMimeTypes)

    if (
      isDangerousAssetFile(input.filename, mimeType) ||
      !isAllowedAssetMimeType(mimeType, normalizedAllowedMimeTypes)
    ) {
      throw new Error(buildUploadTypeBlockedMessage(mimeType))
    }

    // Server-side hard ceiling: tenant settings may only lower the cap.
    const effectiveMaxUploadBytes = Math.min(maxUploadBytes, MEDIA_UPLOAD_MAX_BYTES_HARD_CEILING)
    const totalRequestBudget = effectiveMaxUploadBytes * ASSET_UPLOAD_TOTAL_BUDGET_MULTIPLIER

    if (estimateDecodedSize(input.contentBase64) > effectiveMaxUploadBytes) {
      throw new Error(buildUploadTooLargeMessage(effectiveMaxUploadBytes))
    }

    const variants = input.variants ?? []
    if (variants.length > MAX_ASSET_VARIANTS) {
      throw new Error(`Asset upload exceeds maximum variant count of ${MAX_ASSET_VARIANTS}`)
    }

    assertDimensionWithinLimit(input.width, maxUploadDimension, 'original width')
    assertDimensionWithinLimit(input.height, maxUploadDimension, 'original height')

    let estimatedTotalBytes = estimateDecodedSize(input.contentBase64)
    for (const variant of variants) {
      assertDimensionWithinLimit(
        variant.width,
        maxUploadDimension,
        `variant '${variant.variant}' width`
      )
      assertDimensionWithinLimit(
        variant.height,
        maxUploadDimension,
        `variant '${variant.variant}' height`
      )
      if (!variant.contentBase64) continue
      // Allowlist variant/format BEFORE any key construction or R2 write.
      buildVariantKey(tenantScope, assetId, variant.variant, variant.format)
      const estimatedVariantBytes = estimateDecodedSize(variant.contentBase64)
      if (estimatedVariantBytes > effectiveMaxUploadBytes) {
        throw new Error(buildUploadTooLargeMessage(effectiveMaxUploadBytes))
      }
      estimatedTotalBytes += estimatedVariantBytes
    }
    if (estimatedTotalBytes > totalRequestBudget) {
      throw new Error(buildUploadTooLargeMessage(totalRequestBudget))
    }

    const originalBytes = bytesFromBase64(input.contentBase64)
    if (originalBytes.byteLength > effectiveMaxUploadBytes) {
      throw new Error(buildUploadTooLargeMessage(effectiveMaxUploadBytes))
    }

    const isImage = mimeType.startsWith('image/')
    if (isImage && !imageContentMatchesMimeType(originalBytes, mimeType)) {
      throw new Error(buildInvalidImageContentMessage(mimeType))
    }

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

    const storedWidth = inferredWidth ?? null
    const storedHeight = inferredHeight ?? null
    const storedBlurhash = input.blurhash ?? null

    // Image-pipeline planning path: canonical per-variant dimension caps
    // (PRD names scale with maxUploadDimension) used to validate client variants.
    const plannedVariants = isImage
      ? imagePipeline.planVariants({
          tenantId,
          assetId,
          mimeType,
          bytes: originalBytes,
          width: storedWidth ?? undefined,
          height: storedHeight ?? undefined,
          maxDimension: maxUploadDimension,
        })
      : []
    const plannedMaxEdgeByVariant = new Map<string, number>()
    for (const planned of plannedVariants) {
      const longestEdge = Math.max(planned.width ?? 0, planned.height ?? 0)
      if (longestEdge > 0) plannedMaxEdgeByVariant.set(planned.variant, longestEdge)
    }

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

    // Decode + fully validate variants BEFORE any R2 write so a rejected
    // variant never leaves an orphaned original object or DB row.
    let actualTotalBytes = originalBytes.byteLength
    for (const variant of variants) {
      if (!isImage || !variant.contentBase64) continue
      const format = variant.format.trim().toLowerCase()
      const objectKey = buildVariantKey(tenantScope, assetId, variant.variant, format)
      const variantBytes = bytesFromBase64(variant.contentBase64)
      if (variantBytes.byteLength > effectiveMaxUploadBytes) {
        throw new Error(buildUploadTooLargeMessage(effectiveMaxUploadBytes))
      }
      actualTotalBytes += variantBytes.byteLength
      if (actualTotalBytes > totalRequestBudget) {
        throw new Error(buildUploadTooLargeMessage(totalRequestBudget))
      }
      const variantMimeType = format === 'original' ? mimeType : `image/${format}`
      if (!imageContentMatchesMimeType(variantBytes, variantMimeType)) {
        throw new Error(buildInvalidImageContentMessage(variantMimeType))
      }
      const width = variant.width ?? null
      const height = variant.height ?? null
      const plannedMaxEdge = plannedMaxEdgeByVariant.get(variant.variant)
      if (plannedMaxEdge !== undefined && Math.max(width ?? 0, height ?? 0) > plannedMaxEdge) {
        throw new Error(
          buildUploadDimensionExceededMessage(plannedMaxEdge, `variant '${variant.variant}'`)
        )
      }

      variantRows.push({
        id: crypto.randomUUID(),
        assetId,
        variant: variant.variant,
        format,
        width,
        height,
        fileSize: variantBytes.byteLength,
        objectKey,
        createdAt: now,
        bytes: variantBytes,
      })
    }

    await r2.put(originalKey, originalBytes, {
      httpMetadata: { contentType: mimeType },
    })

    // ATM: compensating R2 rollback — if the D1 insert fails after the R2
    // put, delete the orphaned object instead of leaking storage.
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
      // The asset row never committed, so the ledger is the ONLY durable copy
      // of originalKey: enqueue the intent before attempting cleanup (same
      // ordering rationale as hardDelete). The inline delete stays as the
      // optimization it always was; a failure now keeps the key 'pending' for
      // sweepR2GcOutbox instead of leaking it behind a swallowed rejection.
      await rollbackUploadedKeys(db, r2, tenantScope, [originalKey], {
        event: 'asset_orphan_cleanup',
        phase: 'upload_original',
        assetId,
        error: err,
      })
      throw err
    }

    const uploadedVariantKeys = variantRows.map((v) => v.objectKey)
    try {
      await runInChunks(variantRows, 10, (variant) =>
        r2.put(variant.objectKey, variant.bytes, {
          httpMetadata: {
            contentType: variant.format === 'original' ? mimeType : `image/${variant.format}`,
          },
        })
      )
      await assetsRepository.createVariants(
        db,
        variantRows.map(({ bytes: _bytes, ...row }) => row)
      )
    } catch (err) {
      // Compensate: remove variant objects (and the original) uploaded above,
      // plus the D1 asset row (otherwise it dangles at a deleted originalKey).
      // The previous shape was leak-only: Promise.allSettled can never reject,
      // so the trailing .catch was dead code and every individual r2.delete
      // rejection was discarded uncounted; the warn logged a COUNT instead of
      // the keys; and the unconditional row delete destroyed the last durable
      // copy of each key — making any object whose delete failed unreachable
      // AND billed forever (nothing in src/ ever calls r2.list). Now the keys
      // go into the GC outbox FIRST (see rollbackUploadedKeys), the inline
      // deletes stay an optimization, failures are counted and named, and a
      // delete that failed is retried by sweepR2GcOutbox instead of lost.
      await rollbackUploadedKeys(db, r2, tenantScope, [...uploadedVariantKeys, originalKey], {
        event: 'asset_variant_orphan_cleanup',
        phase: 'upload_variants',
        assetId,
        context: { variantCount: uploadedVariantKeys.length },
        error: err,
        afterIntent: () => db.delete(assets).where(eq(assets.id, assetId)),
      })
      throw err
    }

    const createdAsset = await assetsRepository.findById(db, asset.id, tenantScope)

    if (createdAsset && workerEnv) {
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

  async list(db: Database, tenantId?: string) {
    return assetsRepository.findAll(db, tenantId)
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
    assertAssetBatchWithinCap(uniqueIds, 'delete')
    if (uniqueIds.length === 0) {
      return { deletedIds: [] as string[] }
    }

    const existingAssets = await assetsRepository.findByIds(db, uniqueIds, tenantScope)
    // Soft-delete only marks rows (deletedAt); R2 objects are intentionally
    // retained so deletes stay reversible. Hard-delete paths enqueue R2 object
    // keys to the durable r2_gc_outbox table (see hardDelete / gcSoftDeleted).
    // DB delete below is tenant-scoped (tenantScope) so cross-tenant deletes are blocked.
    const deletedIds = await assetsRepository.softDeleteByIds(
      db,
      existingAssets.map((asset) => asset.id),
      tenantScope
    )

    if (deletedIds.length > 0) {
      const deletedSet = new Set(deletedIds)
      await purgeAssetCaches(
        db,
        workerEnv,
        existingAssets.filter((asset) => deletedSet.has(asset.id)),
        'asset_delete'
      )
    }

    if (deletedIds.length > 0 && workerEnv) {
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

    return { deletedIds }
  },

  async hardDelete(
    db: Database,
    r2: R2Bucket,
    ids: string[],
    tenantId?: string,
    workerEnv?: Env,
    defer?: DeferAssetVectorWork
  ): Promise<{ deletedIds: string[]; r2Failures: string[] }> {
    const tenantScope = tenantId ?? 'global'
    const uniqueIds = [...new Set(ids.map((id) => id.trim()).filter(Boolean))]
    assertAssetBatchWithinCap(uniqueIds, 'hard-delete')
    if (uniqueIds.length === 0) {
      return { deletedIds: [], r2Failures: [] }
    }

    // Inclusion-aware fetch: soft-deleted rows (deletedAt set) are the
    // primary hard-delete targets, so findByIds (live-only) cannot be used.
    const existingAssets = await assetsRepository.findByIdsIncludingDeleted(
      db,
      uniqueIds,
      tenantScope
    )
    if (existingAssets.length === 0) {
      return { deletedIds: [], r2Failures: [] }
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
    const enqueuedKeys = existingAssets.flatMap((asset) => keysById.get(asset.id) ?? [])

    // Durable intent FIRST. The outbox row is the only durable copy of an
    // object key: enqueueing after `deleteByIds` meant a crash between the
    // commit and the enqueue left the asset rows gone, the outbox empty, and
    // the keys held only in `keysById` — objects referenced by nothing, forever
    // (nothing in src/ ever calls r2.list). Enqueueing first makes the
    // comment below true: a crash between the commit and r2.delete leaves a
    // pending row for sweepR2GcOutbox to replay (see gcSoftDeleted / POST /gc).
    const durable = await r2GcRepository
      .enqueueKeys(db, tenantScope, enqueuedKeys)
      .catch(() => false)

    // The intent above is durable but CONDITIONAL on this commit succeeding. If
    // it throws, or commits fewer ids than the keys queued, the ledger keeps
    // pending deletes for assets whose rows are still live — reachable content
    // that the next sweep would otherwise destroy. Retire exactly those intents.
    //
    // HONEST LIMIT: this try/catch only covers the failure it can observe. A
    // Worker invocation aborted *between* the two awaits (subrequest/CPU cap,
    // request cancellation) runs no catch block at all, so the producer cannot
    // compensate for it. That window is why sweepR2GcOutbox re-checks live
    // asset rows before every r2.delete — the reclaim-side guard is the real
    // protection and this is defence in depth. Do not remove the guard if this
    // compensation is ever made unconditional.
    let deletedIds: string[]
    try {
      deletedIds = await assetsRepository.deleteByIds(
        db,
        existingAssets.map((asset) => asset.id),
        tenantScope
      )
    } catch (err) {
      if (durable) {
        await compensateGcIntents(db, tenantScope, enqueuedKeys, 'commit_failed')
      }
      throw err
    }
    if (durable && deletedIds.length !== enqueuedKeys.length) {
      // Partial commit: rows for ids that did NOT come back are still live.
      const survivingKeys = existingAssets
        .filter((asset) => !deletedIds.includes(asset.id))
        .flatMap((asset) => keysById.get(asset.id) ?? [])
      if (survivingKeys.length > 0) {
        await compensateGcIntents(db, tenantScope, survivingKeys, 'partial_commit')
      }
    }
    const keysToDelete = deletedIds.flatMap((id) => keysById.get(id) ?? [])

    const r2Failures: string[] = []
    if (durable) {
      // Bounded by design: one r2.delete plus one D1 UPDATE per key, issued in
      // chunks of ASSET_GC_CHUNK_SIZE, up to ASSET_GC_DIRECT_DELETE_BUDGET keys
      // per invocation. A few hundred ids used to exceed the Worker subrequest
      // budget and get the request aborted mid-loop, leaving a partial state.
      // Everything past the budget is already durable in the ledger and stays
      // pending for the GC cron — deferring it is not data loss.
      const attempted = keysToDelete.slice(0, ASSET_GC_DIRECT_DELETE_BUDGET)
      const deferred = keysToDelete.slice(ASSET_GC_DIRECT_DELETE_BUDGET)
      const outcomes = await settleInChunks(
        attempted,
        ASSET_GC_CHUNK_SIZE,
        async (key) => {
          try {
            await r2.delete(key)
            // Tenant-predicate-scoped mark: this path just enqueued under
            // tenantScope, so the finalisation must not match other tenants'
            // rows on a shared key (0036 made (tenant, key) the dedup unit).
            await r2GcRepository.markSentByKey(db, key, tenantScope)
          } catch (err) {
            await r2GcRepository.markFailedByKey(db, key, tenantScope)
            throw err
          }
        }
      )
      outcomes.forEach((outcome, index) => {
        if (outcome.status === 'rejected') r2Failures.push(attempted[index] as string)
      })
      if (deferred.length > 0) {
        logger.warn('asset_gc_deferred_to_outbox', {
          tenantId: tenantScope,
          deferred: deferred.length,
          attempted: attempted.length,
          budget: ASSET_GC_DIRECT_DELETE_BUDGET,
        })
        incrementMetric('asset_gc_deferred_keys_total', { reason: 'in_request_budget' })
      }
    } else {
      // No ledger: keys cannot be deferred, so every one is attempted now (with
      // bounded concurrency) and reported rather than thrown — the DB rows are
      // already committed. Loud, because anything that fails here is leaked.
      const outcomes = await settleInChunks(
        keysToDelete,
        ASSET_GC_CHUNK_SIZE,
        (key) => r2.delete(key)
      )
      keysToDelete.forEach((key, index) => {
        if (outcomes[index]?.status === 'rejected') r2Failures.push(key)
      })
      logger.warn('asset_gc_outbox_unavailable', {
        tenantId: tenantScope,
        keys: keysToDelete.length,
      })
      incrementMetric('asset_gc_outbox_unavailable_total', { reason: 'enqueue_failed' })
    }
    if (r2Failures.length > 0) {
      logger.warn('asset_r2_cleanup_failed', {
        tenantId: tenantScope,
        count: r2Failures.length,
        objectKeys: r2Failures,
      })
    }

    if (deletedIds.length > 0) {
      const deletedSet = new Set(deletedIds)
      await purgeAssetCaches(
        db,
        workerEnv,
        existingAssets.filter((asset) => deletedSet.has(asset.id)),
        'asset_hard_delete'
      )
    }

    if (deletedIds.length > 0 && workerEnv) {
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

    return { deletedIds, r2Failures }
  },

  async gcSoftDeleted(
    db: Database,
    r2: R2Bucket,
    input: { olderThanDays?: number; limit?: number; tenantId?: string } = {},
    workerEnv?: Env,
    defer?: DeferAssetVectorWork
  ): Promise<{ deletedIds: string[]; r2Failures: string[] }> {
    const olderThanDays = Math.min(365, Math.max(1, Math.floor(input.olderThanDays ?? 30) || 30))
    const limit = Math.min(100, Math.max(1, Math.floor(input.limit ?? 50) || 50))
    const cutoffIso = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000).toISOString()

    const stale = await assetsRepository.findSoftDeletedBefore(db, {
      cutoffIso,
      limit,
      tenantId: input.tenantId,
    })
    if (stale.length === 0) {
      return { deletedIds: [], r2Failures: [] }
    }

    // Group by tenant so each hardDelete stays tenant-scoped (no cross-tenant deletes).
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
    // Drain any backlog of pending R2 deletes (crash-replayed or previously
    // failed keys). Tenant-scoped when invoked for a specific tenant so one
    // tenant's GC never claims another tenant's queued keys. Result shape is
    // unchanged; swept counts are logged.
    const swept = await sweepR2GcOutbox(db, r2, { limit: 50, tenantId: input.tenantId })
    if (swept.deleted > 0 || swept.failed > 0) {
      logger.warn('asset_gc_sweep_summary', {
        tenantId: input.tenantId ?? 'all',
        sweptDeleted: swept.deleted,
        sweptFailed: swept.failed,
      })
    }
    return { deletedIds, r2Failures }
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
    // Vector matches carry no folder/mime metadata, so folder/mimeTypePrefix
    // predicates cannot be pushed into the Vectorize query — they are applied
    // here in memory after the tenant-scoped findByIds. The lexical fallback
    // below pushes both predicates into the DB WHERE clause (searchByTerm).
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
    | { success: true; data: { key: string; contentType: string; fallbackKey: string; fallbackContentType: string } }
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

/**
 * Standalone soft-delete GC entry point for scheduled/cron wiring.
 *
 * Omit `input.tenantId` for a global sweep across all tenants (cron use);
 * pass it to scope the sweep (and the R2 outbox drain) to one tenant.
 * Delegates to `assetsService.gcSoftDeleted`; never throws for per-key R2
 * failures (reported in `r2Failures`).
 */
export async function gcSoftDeletedAssets(
  db: Database,
  r2: R2Bucket,
  input: { olderThanDays?: number; limit?: number; tenantId?: string } = {},
  workerEnv?: Env,
  defer?: DeferAssetVectorWork
): Promise<{ deletedIds: string[]; r2Failures: string[] }> {
  return assetsService.gcSoftDeleted(db, r2, input, workerEnv, defer)
}
