import { Elysia, t } from 'elysia'
import { env } from 'cloudflare:workers'
import { createDb } from '@/database/db'
import { tenantsRepository } from '@/tenants/tenants.repository'
import type { Env } from '@/env'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import { logger } from '@/observability/logger'
import { withTenantBindings } from '@/tenants/with-tenant-bindings'
import {
  DEFAULT_ASSET_UPLOAD_MAX_BYTES,
  DEFAULT_ASSET_UPLOAD_MAX_DIMENSION,
  DEFAULT_ASSET_ALLOWED_MIME_TYPES,
  assetsService,
  clearDirectUploadIntent,
  normalizeAllowedAssetMimeTypes,
  readDirectUploadIntent,
  type UploadAssetInput,
} from './assets.service'
import { estimateUploadBytes, storedAssetBytes } from './storage-bytes'
import {
  MEDIA_UPLOAD_MAX_BYTES_HARD_CEILING,
  imageContentMatchesMimeType,
  resolveAssetMimeType,
  isAllowedAssetMimeType,
  isDangerousAssetFile,
} from './file-policy'
import { parseImageDimensions } from './image-dimensions'
import { createErrorEnvelope } from '@/shared/utils/service-response'
import { getHostRuntime } from '@/host/host-context'
import { respondLimitExceeded, toLimitTenant } from '@/host/limits'
import type { TenantContext } from '@/tenants/tenant-context'

/** Boundary/part-header bytes a multipart body carries on top of the file. */
const UPLOAD_ENVELOPE_HEADROOM_BYTES = 8 * 1024

/**
 * Wire budget for a decoded-size cap: base64 inflates by 4/3 and multipart adds
 * envelope bytes, so a declared length must be compared against the ENCODED
 * budget or an upload sitting exactly at the cap gets refused.
 */
function encodedUploadBudget(maxBytes: number): number {
  return Math.ceil(maxBytes / 3) * 4 + UPLOAD_ENVELOPE_HEADROOM_BYTES
}

function declaredLengthExceeds(request: Request, budgetBytes: number): number | null {
  const raw = request.headers.get('content-length')
  if (raw === null) return null
  const declared = Number(raw)
  if (!Number.isFinite(declared) || declared < 0) return null
  return declared > budgetBytes ? declared : null
}

function buildDeclaredSizeMessage(declared: number, budgetBytes: number) {
  return `Upload body declares ${declared} bytes, over the ${budgetBytes} byte request budget`
}

function buildUploadTooLargeMessage(maxUploadBytes: number) {
  return `Asset upload exceeds maximum size of ${maxUploadBytes} bytes`
}

function isUploadTypeBlockedError(error: unknown): error is Error {
  return error instanceof Error && error.message.includes('Asset upload type is not allowed')
}

function normalizeErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function classifyUploadServiceError(error: unknown): {
  status: number
  code: string
  message: string
  details: { reason: string }
} {
  const reason = normalizeErrorMessage(error)
  const lowerReason = reason.toLowerCase()

  if (
    lowerReason.includes('unsupported image format') ||
    lowerReason.includes('invalid image') ||
    lowerReason.includes('decode') ||
    lowerReason.includes('corrupt')
  ) {
    return {
      status: 422,
      code: 'IMAGE_PROCESSING_FAILED',
      message: 'Asset upload failed while processing the image',
      details: { reason },
    }
  }

  // PE-255: client-caused variant defects are 400s, not generic 500s —
  // invalid names/formats (buildVariantKey allowlist) and duplicate
  // (variant, format) pairs (unique index / pre-checked in service).
  if (
    lowerReason.includes('invalid asset variant') ||
    lowerReason.includes('duplicate asset variant')
  ) {
    return {
      status: 400,
      code: 'VALIDATION_ERROR',
      message: 'Invalid asset variant',
      details: { reason },
    }
  }

  if (lowerReason.includes('r2') || lowerReason.includes('bucket') || lowerReason.includes('storage')) {
    return {
      status: 503,
      code: 'ASSET_STORAGE_FAILED',
      message: 'Asset upload failed while writing to media storage',
      details: { reason },
    }
  }

  return {
    status: 500,
    code: 'ASSET_UPLOAD_FAILED',
    message: 'Asset upload failed',
    details: { reason },
  }
}

function parseOptionalNumber(value: string | null | undefined): number | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) ? parsed : undefined
}

function parseOptionalString(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function optionalStringField(body: Record<string, unknown> | null, key: string): string | undefined {
  const value = body?.[key]
  return parseOptionalString(typeof value === 'string' ? value : undefined)
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' ? value : parseOptionalNumber(typeof value === 'string' ? value : undefined)
}

function parseMultipartVariants(raw: string | undefined): UploadAssetInput['variants'] {
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return undefined
    return parsed
      .filter((variant): variant is NonNullable<UploadAssetInput['variants']>[number] => {
        if (!variant || typeof variant !== 'object') return false
        const typed = variant as Record<string, unknown>
        return typeof typed.variant === 'string' && typeof typed.format === 'string'
      })
      .map((variant) => ({
        variant: variant.variant,
        format: variant.format,
        width: typeof variant.width === 'number' ? variant.width : undefined,
        height: typeof variant.height === 'number' ? variant.height : undefined,
        contentBase64: typeof variant.contentBase64 === 'string' ? variant.contentBase64 : undefined,
      }))
  } catch {
    return undefined
  }
}

function parseUploadBody(body: unknown): UploadAssetInput {
  if (!body || typeof body !== 'object') {
    throw new Error('Invalid upload payload')
  }
  const payload = body as Partial<UploadAssetInput>
  if (
    typeof payload.filename !== 'string' ||
    payload.filename.trim().length === 0 ||
    typeof payload.mimeType !== 'string' ||
    (typeof payload.contentBase64 !== 'string' && !(payload.contentBytes instanceof Uint8Array))
  ) {
    throw new Error('Upload payload requires filename, mimeType, and contentBase64 or contentBytes')
  }
  return payload as UploadAssetInput
}

function isUploadSizeExceededError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('Asset upload exceeds maximum size')
}

function uploadInputErrorResponse(
  error: unknown,
  maxUploadBytes: number,
  set: { status?: number | string }
) {
  const isPayloadTooLarge = isUploadSizeExceededError(error)
  set.status = isPayloadTooLarge ? 413 : 400
  return createErrorEnvelope(
    isPayloadTooLarge ? 'PAYLOAD_TOO_LARGE' : 'BAD_REQUEST',
    isPayloadTooLarge
      ? buildUploadTooLargeMessage(maxUploadBytes)
      : error instanceof Error
        ? error.message
        : 'Invalid upload payload'
  )
}

function uploadFailureResponse(
  error: unknown,
  params: {
    set: { status?: number | string }
    maxUploadBytes: number
    tenantId: string | undefined
    uploadInput: UploadAssetInput
  }
) {
  if (isUploadSizeExceededError(error)) {
    params.set.status = 413
    return createErrorEnvelope(
      'PAYLOAD_TOO_LARGE',
      buildUploadTooLargeMessage(params.maxUploadBytes)
    )
  }
  if (isUploadTypeBlockedError(error)) {
    params.set.status = 415
    return createErrorEnvelope('UNSUPPORTED_MEDIA_TYPE', error.message)
  }

  const uploadError = classifyUploadServiceError(error)
  logger.error('asset_upload_failed', {
    code: uploadError.code,
    status: uploadError.status,
    reason: uploadError.details.reason,
    tenantId: params.tenantId ?? 'global',
    filename: params.uploadInput.filename,
    mimeType: params.uploadInput.mimeType,
    sizeBase64Length:
      params.uploadInput.contentBase64?.length ??
      params.uploadInput.contentBytes?.byteLength ??
      0,
  })
  params.set.status = uploadError.status
  return {
    success: false as const,
    error: {
      code: uploadError.code,
      message: uploadError.message,
      details: uploadError.details,
    },
  }
}

async function normalizeUploadInput(ctx: {
  body: unknown
  request: Request
  maxUploadBytes: number
}): Promise<UploadAssetInput> {
  const contentType = ctx.request.headers.get('content-type') ?? ''
  if (!contentType.includes('multipart/form-data')) {
    return parseUploadBody(ctx.body)
  }
  return normalizeMultipartUpload(ctx)
}

async function normalizeMultipartUpload(ctx: {
  body: unknown
  request: Request
  maxUploadBytes: number
}): Promise<UploadAssetInput> {
  const multipartBody =
    ctx.body && typeof ctx.body === 'object' ? (ctx.body as Record<string, unknown>) : null
  const bodyFile = multipartBody?.file
  const file = bodyFile instanceof Blob ? bodyFile : null
  const payloadFile = file ?? ((await ctx.request.formData()).get('file') as Blob | null)
  if (!(payloadFile instanceof Blob)) {
    throw new Error('Upload payload requires a multipart file field')
  }
  if (payloadFile.size > ctx.maxUploadBytes) {
    throw new Error(buildUploadTooLargeMessage(ctx.maxUploadBytes))
  }
  const fileName = (payloadFile as Blob & { name?: string }).name

  const filename =
    optionalStringField(multipartBody, 'filename') ??
    parseOptionalString(fileName) ??
    'upload.bin'
  const mimeType =
    optionalStringField(multipartBody, 'mimeType') ??
    parseOptionalString(payloadFile.type) ??
    'application/octet-stream'

  const bytes = new Uint8Array(await payloadFile.arrayBuffer())
  return {
    filename,
    mimeType,
    contentBytes: bytes,
    width: numberField(multipartBody?.width),
    height: numberField(multipartBody?.height),
    blurhash:
      typeof multipartBody?.blurhash === 'string' ? multipartBody.blurhash : undefined,
    clientRequestId:
      typeof multipartBody?.clientRequestId === 'string' ? multipartBody.clientRequestId : undefined,
    variants: parseMultipartVariants(
      typeof multipartBody?.variants === 'string' ? multipartBody.variants : undefined
    ),
  }
}

function getDeferredWorkScheduler(ctx: unknown) {
  const waitUntil = (ctx as { waitUntil?: unknown }).waitUntil
  return typeof waitUntil === 'function'
    ? (promise: Promise<unknown>) => waitUntil.call(ctx, promise)
    : undefined
}

function recordRestoredBytes(
  ctx: { request: Request },
  tenantCtx: TenantContext | undefined,
  restoredBytes: number
): void {
  if (!tenantCtx?.tenant || restoredBytes <= 0) return
  getHostRuntime(ctx.request).usage.record(ctx, {
    tenantId: tenantCtx.tenant.id,
    tenantSlug: tenantCtx.tenant.slug,
    metric: 'media_bytes',
    quantity: restoredBytes,
  })
}

function recordDeletedBytes(
  ctx: { request: Request },
  tenantCtx: TenantContext | undefined,
  deletedBytes: number
): void {
  if (!tenantCtx?.tenant || deletedBytes <= 0) return
  getHostRuntime(ctx.request).usage.record(ctx, {
    tenantId: tenantCtx.tenant.id,
    tenantSlug: tenantCtx.tenant.slug,
    metric: 'media_bytes',
    quantity: -deletedBytes,
  })
}

/**
 * Pre-parse size gate for /upload. Elysia's parse stage buffers the whole body
 * (and for multipart hands it to `formData()`), so the request lifecycle is the
 * only place an oversized upload can be refused before it is read. PE-257:
 * tenant-mounted uploads resolve the tenant cap here (slug in path) so the
 * pre-parse budget is the tenant cap, not just the hard ceiling.
 * A request with no (or an invalid) declared length is refused outright
 * (411): failing open lets chunked bodies bypass this pre-parse gate and
 * buffer unbounded before any handler-side size check runs.
 */
const UPLOAD_PATH_SUFFIX = '/assets/upload'
const HARD_UPLOAD_REQUEST_BUDGET = encodedUploadBudget(MEDIA_UPLOAD_MAX_BYTES_HARD_CEILING)

// PE-257: resolve the tenant cap pre-parse when the tenant slug is in
// the path, so a body between the tenant cap and the hard ceiling is
// refused before Elysia buffers it (previously only the handler could
// reject it, after the full buffer). Any resolution failure falls back
// to the hard ceiling — the handler still enforces the exact cap.
async function resolveUploadBudget(request: Request): Promise<number> {
  try {
    const match = new URL(request.url).pathname.match(/^\/api\/tenants\/([^/]+)\//)
    if (!match) return HARD_UPLOAD_REQUEST_BUDGET
    const slug = decodeURIComponent(match[1] ?? '')
    const db = createDb((env as unknown as Env).DB)
    const tenant = await tenantsRepository.findBySlug(db, slug).catch(() => undefined)
    const cap = tenant?.mediaUploadMaxBytes
    if (typeof cap !== 'number' || !Number.isFinite(cap) || cap <= 0) {
      return HARD_UPLOAD_REQUEST_BUDGET
    }
    return Math.min(encodedUploadBudget(cap), HARD_UPLOAD_REQUEST_BUDGET)
  } catch {
    return HARD_UPLOAD_REQUEST_BUDGET
  }
}


export async function rejectOversizedUploadRequest(ctx: { request: Request; set: { status?: unknown } }) {
  const url = new URL(ctx.request.url)
  if (ctx.request.method !== 'POST' || !url.pathname.endsWith(UPLOAD_PATH_SUFFIX)) return
  const rawDeclared = ctx.request.headers.get('content-length')
  const declaredValue = rawDeclared === null ? Number.NaN : Number(rawDeclared)
  if (!Number.isFinite(declaredValue) || declaredValue < 0) {
    logger.warn('asset_upload_length_required', { stage: 'on_request' })
    ctx.set.status = 411
    return createErrorEnvelope(
      'LENGTH_REQUIRED',
      'Upload requests must declare a Content-Length'
    )
  }
  const uploadBudget = await resolveUploadBudget(ctx.request)
  const declared = declaredLengthExceeds(ctx.request, uploadBudget)
  if (declared === null) return
  logger.warn('asset_upload_declared_size_rejected', {
    declaredBytes: declared,
    budgetBytes: uploadBudget,
    stage: 'on_request',
  })
  ctx.set.status = 413
  return createErrorEnvelope('PAYLOAD_TOO_LARGE', buildDeclaredSizeMessage(declared, uploadBudget))
}

export const assetsController = new Elysia({ prefix: '/api/admin/assets' })
  .use(betterAuthPlugin)
  .use(withTenantBindings)
  .onRequest(rejectOversizedUploadRequest)
  .post('/upload', {
    auth: true,
    body: t.Any(),
  }, async (ctx) => {
    const { db, r2, tenantCtx, workerEnv } = ctx
    // Tenant settings may only lower the cap; the server hard ceiling always applies.
    const maxUploadBytes = Math.min(
      tenantCtx?.tenant.mediaUploadMaxBytes ?? DEFAULT_ASSET_UPLOAD_MAX_BYTES,
      MEDIA_UPLOAD_MAX_BYTES_HARD_CEILING
    )
    // PE-252: clamp to the server ceiling like the direct-complete and
    // /config paths — a tenant value above the ceiling previously let
    // oversized multipart images through (3000px accepted, 413 direct).
    const maxUploadDimension = Math.min(
      tenantCtx?.tenant.mediaUploadMaxDimension ?? DEFAULT_ASSET_UPLOAD_MAX_DIMENSION,
      DEFAULT_ASSET_UPLOAD_MAX_DIMENSION
    )
    const allowedMimeTypes = normalizeAllowedAssetMimeTypes(
      tenantCtx?.tenant.mediaAllowedMimeTypes ?? [...DEFAULT_ASSET_ALLOWED_MIME_TYPES]
    )
  
    let uploadInput: UploadAssetInput
    try {
      uploadInput = await normalizeUploadInput({ ...ctx, maxUploadBytes })
    } catch (error) {
      return uploadInputErrorResponse(error, maxUploadBytes, ctx.set)
    }

    const actorId =
      typeof (ctx as { user?: { id?: unknown } }).user?.id === 'string'
        ? ((ctx as { user?: { id?: string } }).user?.id ?? undefined)
        : undefined
    const hostRuntime = getHostRuntime(ctx.request)
    if (tenantCtx?.tenant) {
      const exceeded = await hostRuntime.limits.check(ctx, {
        dimension: 'media_bytes',
        amount: estimateUploadBytes(uploadInput),
        tenant: toLimitTenant(tenantCtx.tenant),
        ...(actorId && { actor: { userId: actorId } }),
      })
      if (exceeded) return respondLimitExceeded(ctx.set, exceeded)
    }

    try {
      const asset = await assetsService.upload(
        db,
        r2,
        uploadInput,
        tenantCtx?.tenant.id,
        workerEnv,
        actorId,
        getDeferredWorkScheduler(ctx),
        maxUploadBytes,
        maxUploadDimension,
        allowedMimeTypes
      )
      if (tenantCtx?.tenant && asset) {
        hostRuntime.usage.record(ctx, {
          tenantId: tenantCtx.tenant.id,
          tenantSlug: tenantCtx.tenant.slug,
          metric: 'media_bytes',
          quantity: storedAssetBytes(asset),
        })
      }
      ctx.set.status = 201
      return { success: true as const, data: asset }
    } catch (error) {
      return uploadFailureResponse(error, {
        set: ctx.set,
        maxUploadBytes,
        tenantId: tenantCtx?.tenant.id,
        uploadInput,
      })
    }
  })
      .post('/direct-upload-intent', {
        auth: true,
        body: t.Object({
          filename: t.String(),
          mimeType: t.String(),
          size: t.Number(),
        }, { additionalProperties: false } ),
      }, async (ctx) => {
        const { body, db, tenantCtx, workerEnv } = ctx
        // R16 P15 (multipart parity): declared size counts against the
        // tenant media quota at intent time, not only on confirm.
        const actorId =
          typeof (ctx as { user?: { id?: unknown } }).user?.id === 'string'
            ? ((ctx as { user?: { id?: string } }).user?.id ?? undefined)
            : undefined
        if (tenantCtx?.tenant) {
          const exceeded = await getHostRuntime(ctx.request).limits.check(ctx, {
            dimension: 'media_bytes',
            amount: body.size,
            tenant: toLimitTenant(tenantCtx.tenant),
            ...(actorId && { actor: { userId: actorId } }),
          })
          if (exceeded) return respondLimitExceeded(ctx.set, exceeded)
        }
        const intent = await assetsService.createDirectUploadIntent(
          body,
          tenantCtx?.tenant.id,
          workerEnv?.CACHE,
          db,
          tenantCtx?.tenant.slug
        )
        return { success: true as const, data: intent }
      })
      .put('/direct-upload/:assetId', {
        auth: true,
      }, async (ctx) => {
        const { db, r2, params, request, set, tenantCtx, workerEnv } = ctx
        // R8 P1#5 (SAAS parity): tenant config may only LOWER the server
        // hard ceiling; a chunked PUT without Content-Length previously
        // bypassed the cap entirely (unbounded R2 writes).
        const maxUploadBytes = Math.min(
          tenantCtx?.tenant.mediaUploadMaxBytes ?? DEFAULT_ASSET_UPLOAD_MAX_BYTES,
          MEDIA_UPLOAD_MAX_BYTES_HARD_CEILING
        )

        const contentLengthHeader = request.headers.get('content-length')
        if (contentLengthHeader) {
          const contentLength = Number(contentLengthHeader)
          if (Number.isFinite(contentLength) && contentLength > maxUploadBytes) {
            set.status = 413
            return createErrorEnvelope(
              'PAYLOAD_TOO_LARGE',
              buildUploadTooLargeMessage(maxUploadBytes)
            )
          }
        }

        // Server-derived key ONLY (SAAS parity): a client-supplied key would
        // let any editor overwrite arbitrary objects in the shared bucket.
        const tenantScope = tenantCtx?.tenant.id ?? 'global'
        const objectKey = `${tenantScope}/${params.assetId}/original`

        const contentType = request.headers.get('content-type') || 'application/octet-stream'
        const allowedMimeTypes = normalizeAllowedAssetMimeTypes(
          tenantCtx?.tenant.mediaAllowedMimeTypes ?? [...DEFAULT_ASSET_ALLOWED_MIME_TYPES]
        )
        if (
          isDangerousAssetFile(objectKey, contentType) ||
          !isAllowedAssetMimeType(contentType, allowedMimeTypes)
        ) {
          set.status = 415
          return createErrorEnvelope('UNSUPPORTED_MEDIA_TYPE', `Asset upload type is not allowed: ${contentType}`)
        }

        if (!request.body) {
          set.status = 400
          return createErrorEnvelope('BAD_REQUEST', 'Upload body is required')
        }

        // R8 P1#6: the direct PUT must never overwrite bytes of an asset
        // that already has a live row — the key derives solely from the
        // URL assetId, so any editor could replace any known asset's
        // original. Intents mint fresh ids; a live row means replace flow,
        // which does not go through this route.
        const existingRow = await assetsService
          .getById(db, params.assetId, tenantCtx?.tenant.id)
          .catch(() => undefined)
        if (existingRow) {
          set.status = 409
          return createErrorEnvelope(
            'ASSET_EXISTS',
            'Asset already exists; direct upload cannot overwrite existing assets'
          )
        }

        // R14 P1-11: the PUT is bound to a durable intent minted by
        // POST /direct-upload-intent for this tenant — a bare assetId in
        // the URL is not authority to write objects. The intent's
        // declared mime/size fence the stream alongside the tenant cap.
        const intentKv = workerEnv?.CACHE
        if (!intentKv) {
          set.status = 503
          return createErrorEnvelope('CONFIG_ERROR', 'Direct upload is not configured')
        }
        const intent = await readDirectUploadIntent(intentKv, tenantCtx?.tenant.id, params.assetId)
        if (!intent) {
          set.status = 404
          return createErrorEnvelope(
            'UPLOAD_INTENT_NOT_FOUND',
            'Direct upload intent not found or expired; create a new upload intent'
          )
        }
        if (contentType !== intent.mimeType) {
          set.status = 415
          return createErrorEnvelope(
            'UNSUPPORTED_MEDIA_TYPE',
            `Asset upload type does not match the declared intent type: ${contentType}`
          )
        }
        const intentMaxBytes = intent.size > 0 ? Math.min(maxUploadBytes, intent.size) : maxUploadBytes

                // R8 P1#5: byte-count the stream (chunked PUTs omit Content-Length);
        // on exceed delete the partial object and answer 413.
        let countedBytes = 0
        let streamExceeded = false
        const countingBody = request.body.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
              countedBytes += chunk.byteLength
              if (countedBytes > intentMaxBytes) {
                // R18 P2-18: error the stream so the put aborts
                // mid-flight instead of landing the whole oversized
                // body in R2 for a post-hoc delete. The catch below maps
                // this abort to 413; the post-put count stays a backstop.
                if (!streamExceeded) {
                  streamExceeded = true
                  controller.error(new Error('Direct upload exceeds declared size'))
                }
                return
              }
              controller.enqueue(chunk)
            },
          })
        )
        // R10 P1-06: fence re-PUTs on the object version seen at start.
        const priorHead = await r2.head(objectKey).catch(() => null)
        const priorEtag = (priorHead as unknown as { etag?: string } | null)?.etag
        let r2Object: Awaited<ReturnType<R2Bucket['put']>>
        try {
          r2Object = await r2.put(objectKey, countingBody, {
            httpMetadata: { contentType },
            ...(priorEtag ? { onlyIf: { etagMatches: priorEtag } } : {}),
          })
        } catch (putErr) {
          if (streamExceeded || countedBytes > intentMaxBytes) {
            await r2.delete(objectKey).catch(() => undefined)
            set.status = 413
            return createErrorEnvelope(
              'PAYLOAD_TOO_LARGE',
              buildUploadTooLargeMessage(intentMaxBytes)
            )
          }
          if (priorEtag) {
            set.status = 409
            return createErrorEnvelope(
              'UPLOAD_CONFLICT',
              'Object changed during upload; retry the PUT'
            )
          }
          throw putErr
        }
        if (countedBytes > intentMaxBytes) {
          await r2.delete(objectKey).catch(() => undefined)
          set.status = 413
          return createErrorEnvelope(
            'PAYLOAD_TOO_LARGE',
            buildUploadTooLargeMessage(intentMaxBytes)
          )
        }
        const etag =
          (r2Object as unknown as { httpEtag?: string; etag?: string })?.httpEtag ||
          (r2Object as unknown as { etag?: string })?.etag

        set.status = 200
        return {
          success: true as const,
          data: { assetId: params.assetId, objectKey, size: r2Object?.size, etag },
        }
      })
      .post('/direct-upload-complete', {
        auth: true,
        body: t.Object({
          assetId: t.String(),
          filename: t.String(),
          mimeType: t.String(),
          size: t.Number(),
          objectKey: t.String(),
        }, { additionalProperties: false } ),
      }, async ({ db, body, set, tenantCtx, r2, workerEnv, request, user }) => {
        // R5 P1 #9: derive the confirmed key server-side (the PUT route
        // wrote exactly this key). Trusting a client-supplied suffix let
        // complete register the intent's `original.${ext}` key that was
        // never written, orphaning the real bytes.
        const tenantScope = tenantCtx?.tenant.id ?? 'global'
        if (!/^[A-Za-z0-9_-]+$/.test(body.assetId)) {
          set.status = 400
          return createErrorEnvelope('BAD_REQUEST', 'assetId is invalid')
        }
        const objectKey = `${tenantScope}/${body.assetId}/original`
        if (body.objectKey !== objectKey) {
          set.status = 400
          return createErrorEnvelope(
            'BAD_REQUEST',
            'objectKey does not belong to this asset'
          )
        }
        // R8 P1#6: confirm must not register over a live row (the PUT
        // guard is the primary fence; this closes direct-confirm calls).
        const existingRow = await assetsService
          .getById(db, body.assetId, tenantCtx?.tenant.id)
          .catch(() => undefined)
        if (existingRow) {
          set.status = 409
          return createErrorEnvelope(
            'ASSET_EXISTS',
            'Asset already exists; direct upload cannot overwrite existing assets'
          )
        }
        // R14 P1-11: confirmation consumes the durable intent — without
        // one the bytes were never declared through the intent flow.
        const intentKv = workerEnv?.CACHE
        if (!intentKv) {
          set.status = 503
          return createErrorEnvelope('CONFIG_ERROR', 'Direct upload is not configured')
        }
        const intent = await readDirectUploadIntent(intentKv, tenantCtx?.tenant.id, body.assetId)
        if (!intent) {
          set.status = 404
          return createErrorEnvelope(
            'UPLOAD_INTENT_NOT_FOUND',
            'Direct upload intent not found or expired; create a new upload intent'
          )
        }
        // R8 P1#5 (SAAS parity + sniff): confirm against the stored object,
        // not client claims — HEAD for existence/size/mime, then magic-byte
        // check the leading bytes for image types.
        let head: Awaited<ReturnType<R2Bucket['head']>> | null = null
        try {
          head = await r2.head(objectKey)
        } catch {
          head = null
        }
        if (!head) {
          set.status = 404
          return createErrorEnvelope(
            'ASSET_OBJECT_NOT_FOUND',
            'Uploaded object not found; PUT the file before confirming'
          )
        }
        // R35 P2-17: normalize once — raw 'IMAGE/PNG' previously skipped
        // the sniff/dims/422 gates below (allowlist normalized, confirm didn't).
        const storedMimeType = resolveAssetMimeType(
          objectKey,
          head.httpMetadata?.contentType ?? body.mimeType
        )
        let detectedDims: { width: number; height: number } | null = null
        if (storedMimeType.startsWith('image/')) {
          let sniffBytes: Uint8Array | null = null
          try {
            // R33 P2 (#2): 64KB head — 32B cannot reach JPEG SOF / AVIF ispe.
            const obj = await r2.get(objectKey, { range: { offset: 0, length: 65536 } })
            if (obj) sniffBytes = new Uint8Array(await obj.arrayBuffer())
          } catch {
            sniffBytes = null
          }
          if (!sniffBytes || !imageContentMatchesMimeType(sniffBytes, storedMimeType)) {
            set.status = 415
            return createErrorEnvelope(
              'UNSUPPORTED_MEDIA_TYPE',
              `Asset upload type is not allowed: ${storedMimeType}`
            )
          }
          detectedDims = parseImageDimensions(sniffBytes)
          if (!detectedDims) {
            // R34 P2-7: SOF/ispe can sit past a 64KB head (large EXIF/XMP) —
            // widen once to 1MB before giving up on the dimension cap.
            try {
              const wide = await r2.get(objectKey, { range: { offset: 0, length: 1048576 } })
              if (wide) {
                detectedDims = parseImageDimensions(new Uint8Array(await wide.arrayBuffer()))
              }
            } catch {
              detectedDims = null
            }
          }
          // Parser-supported mimes must yield dims — registering null dims
          // silently skipped the cap for oversized images.
          if (
            !detectedDims &&
            ['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp', 'image/avif'].includes(
              storedMimeType
            )
          ) {
            set.status = 422
            return createErrorEnvelope(
              'UPLOAD_DIMENSIONS_UNDETECTABLE',
              'Image dimensions could not be read; upload rejected'
            )
          }
          // R38 P3: enforce the same clamp /config advertises (it previously
          // advertised the clamped value while enforcement used the raw one).
          const maxDimension = Math.min(
            tenantCtx?.tenant.mediaUploadMaxDimension ?? DEFAULT_ASSET_UPLOAD_MAX_DIMENSION,
            DEFAULT_ASSET_UPLOAD_MAX_DIMENSION
          )
          if (
            detectedDims &&
            (detectedDims.width > maxDimension || detectedDims.height > maxDimension)
          ) {
            set.status = 413
            return createErrorEnvelope(
              'UPLOAD_DIMENSION_TOO_LARGE',
              `Image dimensions exceed the ${maxDimension}px limit`
            )
          }
        }
        // R10 P1-06: object must not change between sniff and registration.
        const head2 = await r2.head(objectKey).catch(() => null)
        const etagOf = (h: { etag?: string } | null) => h?.etag
        if (!head2 || etagOf(head2 as { etag?: string }) !== etagOf(head as { etag?: string })) {
          set.status = 409
          return createErrorEnvelope(
            'UPLOAD_CONFLICT',
            'Object changed during confirmation; retry'
          )
        }
        const asset = await assetsService.confirmDirectUpload(
          db,
          {
            ...body,
            objectKey,
            size: head.size,
            mimeType: storedMimeType,
            width: detectedDims?.width ?? null,
            height: detectedDims?.height ?? null,
            createdBy: user?.id ?? null,
          },
          tenantCtx?.tenant.id
        )
        await clearDirectUploadIntent(intentKv, tenantCtx?.tenant.id, body.assetId)
        // R16 P15 (multipart parity): meter confirmed bytes so deletes'
        // negative records reconcile instead of driving usage negative.
        if (tenantCtx?.tenant) {
          getHostRuntime(request).usage.record({ request } as never, {
            tenantId: tenantCtx.tenant.id,
            tenantSlug: tenantCtx.tenant.slug,
            metric: 'media_bytes',
            quantity: asset.size,
          })
        }
        set.status = 201
        return { success: true as const, data: asset }
      })
      .delete('/direct-upload/:assetId', {
        auth: true,
      }, async ({ db, r2, params, set, tenantCtx, workerEnv }) => {
        // R14 P1-11: abort an abandoned direct upload — delete the
        // staged object and its intent so unconfirmed bytes cannot pile
        // up invisibly. Refuses when a live asset row owns the key.
        const tenantScope = tenantCtx?.tenant.id ?? 'global'
        if (!/^[A-Za-z0-9_-]+$/.test(params.assetId)) {
          set.status = 400
          return createErrorEnvelope('BAD_REQUEST', 'assetId is invalid')
        }
        const existingRow = await assetsService
          .getById(db, params.assetId, tenantCtx?.tenant.id)
          .catch(() => undefined)
        if (existingRow) {
          set.status = 409
          return createErrorEnvelope(
            'ASSET_EXISTS',
            'Asset already exists; abort cannot delete a live asset object'
          )
        }
        const objectKey = `${tenantScope}/${params.assetId}/original`
        await r2.delete(objectKey).catch(() => undefined)
        const intentKv = workerEnv?.CACHE
        if (intentKv) {
          await clearDirectUploadIntent(intentKv, tenantCtx?.tenant.id, params.assetId)
        }
        return { success: true as const, data: { assetId: params.assetId, objectKey, aborted: true } }
      })
      .get('/', { auth: true }, async ({ db, set, tenantCtx, query }) => {
        if (!tenantCtx?.tenant) {
          set.status = 400
          return createErrorEnvelope('TENANT_REQUIRED', 'Tenant context is required')
        }
        const deletedOnly = (query as { deleted?: string } | undefined)?.deleted === 'true'
        const assets = await assetsService.list(db, tenantCtx?.tenant.id, { deletedOnly })
        return { success: true as const, data: assets }
      })
      .get('/config', { auth: true }, async ({ tenantCtx }) => {
        return {
          success: true as const,
          data: {
            // R37 P3: advertise the same clamped caps upload enforces.
            maxUploadBytes: Math.min(
              tenantCtx?.tenant.mediaUploadMaxBytes ?? DEFAULT_ASSET_UPLOAD_MAX_BYTES,
              MEDIA_UPLOAD_MAX_BYTES_HARD_CEILING
            ),
            maxUploadDimension: Math.min(
              tenantCtx?.tenant.mediaUploadMaxDimension ?? DEFAULT_ASSET_UPLOAD_MAX_DIMENSION,
              DEFAULT_ASSET_UPLOAD_MAX_DIMENSION
            ),
            allowedMimeTypes: normalizeAllowedAssetMimeTypes(
              tenantCtx?.tenant.mediaAllowedMimeTypes ?? [...DEFAULT_ASSET_ALLOWED_MIME_TYPES]
            ),
          },
        }
      })
      .get('/usage', { auth: true }, async ({ db, set, tenantCtx }) => {
        if (!tenantCtx?.tenant) {
          set.status = 400
          return createErrorEnvelope('TENANT_REQUIRED', 'Tenant context is required')
        }
        const usage = await assetsService.usage(db, tenantCtx?.tenant.id)
        return { success: true as const, data: usage }
      })
      .get('/:assetId', { auth: true }, async ({ db, params, set, tenantCtx }) => {
        if (!tenantCtx?.tenant) {
          set.status = 400
          return createErrorEnvelope('TENANT_REQUIRED', 'Tenant context is required')
        }
        const asset = await assetsService.getById(db, params.assetId, tenantCtx?.tenant.id)
        if (!asset) {
          set.status = 404
          return createErrorEnvelope('NOT_FOUND', 'Asset not found')
        }
        return { success: true as const, data: asset }
      })
      .put('/:assetId', {
        auth: true,
        body: t.Object({
          filename: t.String(),
        }, { additionalProperties: false } ),
      }, async (ctx) => {
        const { db, params, body, set, tenantCtx, workerEnv } = ctx
        const updated = await assetsService.updateFilename(
          db,
          params.assetId,
          body.filename,
          tenantCtx?.tenant.id,
          workerEnv,
          getDeferredWorkScheduler(ctx)
        )

        if (!updated) {
          set.status = 400
          return createErrorEnvelope('BAD_REQUEST', 'Invalid filename')
        }

        return { success: true as const, data: updated }
      })
      .delete('/:assetId', { auth: true }, async (ctx) => {
        const { db, r2, params, set, tenantCtx, workerEnv } = ctx
        const result = await assetsService.softDelete(
          db,
          r2,
          params.assetId,
          tenantCtx?.tenant.id,
          workerEnv,
          getDeferredWorkScheduler(ctx)
        )

        if (result.deletedIds.length === 0) {
          set.status = 404
          return createErrorEnvelope('NOT_FOUND', 'Asset not found')
        }
        recordDeletedBytes(ctx, tenantCtx, result.deletedBytes)

        return { success: true as const, data: result }
      })
      .post('/delete', {
        auth: true,
        body: t.Object({
          ids: t.Array(t.String({ minLength: 1 }), {
            maxItems: 100,
            error: () => 'Maximum 100 IDs per delete request',
          }),
        }, { additionalProperties: false } ),
      }, async (ctx) => {
        const { db, r2, body, set, tenantCtx, workerEnv } = ctx
        if (!tenantCtx?.tenant) {
          set.status = 400
          return createErrorEnvelope('TENANT_REQUIRED', 'Tenant context is required')
        }
        const result = await assetsService.deleteMany(
          db,
          r2,
          body.ids,
          tenantCtx?.tenant.id,
          workerEnv,
          getDeferredWorkScheduler(ctx)
        )
        recordDeletedBytes(ctx, tenantCtx, result.deletedBytes)
        return { success: true as const, data: result }
      })
      // R38 P2: trash restore — clears deletedAt for soft-deleted assets
      // (objects retained by soft-delete; GC intents cancelled in service).
      .post('/restore', {
        auth: true,
        body: t.Object({
          ids: t.Array(t.String({ minLength: 1 }), {
            maxItems: 100,
            error: () => 'Maximum 100 IDs per restore request',
          }),
        }, { additionalProperties: false } ),
      }, async (ctx) => {
        const { db, body, set, tenantCtx, workerEnv } = ctx
        if (!tenantCtx?.tenant) {
          set.status = 400
          return createErrorEnvelope('TENANT_REQUIRED', 'Tenant context is required')
        }
        const result = await assetsService.restoreMany(
          db,
          body.ids,
          tenantCtx?.tenant.id,
          workerEnv,
          getDeferredWorkScheduler(ctx)
        )
        // R43 PE-218: re-meter bytes credited at soft-delete.
        recordRestoredBytes(ctx, tenantCtx, result.restoredBytes)
        return { success: true as const, data: result }
      })
      .post('/search', {
        auth: true,
        body: t.Object({
          // Bounded at the edge: the query is embedded (billed).
          query: t.String({ maxLength: 512 }),
          limit: t.Optional(t.Number()),
          folder: t.Optional(t.String()),
          mimeTypePrefix: t.Optional(t.String()),
        }, { additionalProperties: false } ),
      }, async ({ db, body, set, tenantCtx, workerEnv }) => {
        if (!tenantCtx?.tenant) {
          set.status = 400
          return createErrorEnvelope('TENANT_REQUIRED', 'Tenant context is required')
        }
        const assets = await assetsService.semanticSearch(
          db,
          body,
          tenantCtx?.tenant.id,
          workerEnv
        )
        return { success: true as const, data: assets }
      })
      .post('/gc', {
        auth: true,
        body: t.Object({
          olderThanDays: t.Optional(t.Number()),
          limit: t.Optional(t.Number()),
          tenantId: t.Optional(t.String()),
        }, { additionalProperties: false } ),
      }, async (ctx) => {
        const { db, r2, body, set, tenantCtx, workerEnv } = ctx
        if (!tenantCtx?.tenant) {
          set.status = 400
          return createErrorEnvelope('TENANT_REQUIRED', 'Tenant context is required')
        }
        const result = await assetsService.gcSoftDeleted(
          db,
          r2,
          {
            olderThanDays: body.olderThanDays,
            limit: body.limit,
            tenantId: tenantCtx.tenant.id,
          },
          workerEnv,
          getDeferredWorkScheduler(ctx)
        )
        return { success: true as const, data: result }
      })
      .delete('/:assetId/permanent', { auth: true }, async (ctx) => {
        const { db, r2, params, set, tenantCtx, workerEnv } = ctx
        const result = await assetsService.hardDelete(
          db,
          r2,
          [params.assetId],
          tenantCtx?.tenant.id,
          workerEnv,
          getDeferredWorkScheduler(ctx)
        )

        if (result.deletedIds.length === 0) {
          set.status = 404
          return createErrorEnvelope('NOT_FOUND', 'Asset not found')
        }
        recordDeletedBytes(ctx, tenantCtx, result.deletedBytes)

        return { success: true as const, data: result }
      })
