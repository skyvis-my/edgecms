import { Elysia, t } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import {
  hasSuperAdminRole,
  isSuperAdminEmail,
  parseSuperAdminEmails,
  superAdminEmailSubject,
} from '@/auth/super-admin'
import { ENTRY_BATCH_MAX_IDS } from '@/entries/entries.repository'
import type { Env } from '@/env'
import { logger } from '@/observability/logger'
import { getCachedMembership } from '@/tenants/tenant-cache'
import { withTenantBindings } from '@/tenants/with-tenant-bindings'
import { MEDIA_UPLOAD_MAX_BYTES_HARD_CEILING } from './file-policy'
import {
  DEFAULT_ASSET_UPLOAD_MAX_BYTES,
  DEFAULT_ASSET_UPLOAD_MAX_DIMENSION,
  DEFAULT_ASSET_ALLOWED_MIME_TYPES,
  assetsService,
  normalizeAllowedAssetMimeTypes,
  type UploadAssetInput,
} from './assets.service'
import { createErrorEnvelope } from '@/shared/utils/service-response'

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

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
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
    typeof payload.contentBase64 !== 'string'
  ) {
    throw new Error('Upload payload requires a non-empty filename, mimeType, and contentBase64')
  }
  return payload as UploadAssetInput
}

/** Bulk asset ids follow the entries batch convention. */
const ASSET_DELETE_MAX_IDS = ENTRY_BATCH_MAX_IDS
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

async function normalizeUploadInput(ctx: {
  body: unknown
  request: Request
  maxUploadBytes: number
}): Promise<UploadAssetInput> {
  const contentType = ctx.request.headers.get('content-type') ?? ''
  if (!contentType.includes('multipart/form-data')) {
    return parseUploadBody(ctx.body)
  }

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

  const filenameValue = multipartBody?.filename
  const mimeTypeValue = multipartBody?.mimeType
  const widthValue = multipartBody?.width
  const heightValue = multipartBody?.height
  const blurhashValue = multipartBody?.blurhash
  const variantsValue = multipartBody?.variants

  const filename =
    parseOptionalString(typeof filenameValue === 'string' ? filenameValue : undefined) ??
    parseOptionalString(fileName) ??
    'upload.bin'
  const mimeType =
    parseOptionalString(typeof mimeTypeValue === 'string' ? mimeTypeValue : undefined) ??
    parseOptionalString(payloadFile.type) ??
    'application/octet-stream'

  const bytes = new Uint8Array(await payloadFile.arrayBuffer())
  return {
    filename,
    mimeType,
    contentBase64: bytesToBase64(bytes),
    width:
      typeof widthValue === 'number'
        ? widthValue
        : parseOptionalNumber(typeof widthValue === 'string' ? widthValue : undefined),
    height:
      typeof heightValue === 'number'
        ? heightValue
        : parseOptionalNumber(typeof heightValue === 'string' ? heightValue : undefined),
    blurhash:
      typeof blurhashValue === 'string' ? blurhashValue : undefined,
    variants:
      typeof variantsValue === 'string'
        ? parseMultipartVariants(variantsValue)
        : parseMultipartVariants(undefined),
  }
}

function getDeferredWorkScheduler(ctx: unknown) {
  const waitUntil = (ctx as { waitUntil?: unknown }).waitUntil
  return typeof waitUntil === 'function'
    ? (promise: Promise<unknown>) => waitUntil.call(ctx, promise)
    : undefined
}

/** Global actor roles allowed to run destructive asset operations. */
const ASSET_DESTRUCTIVE_GLOBAL_ROLES = new Set(['editor', 'admin'])
/** Tenant membership roles allowed on tenant-scoped mounts (mirrors authorization.ts). */
const ASSET_DESTRUCTIVE_TENANT_ROLES = new Set(['owner', 'admin', 'editor'])

/**
 * Role gate for destructive asset routes (soft/bulk delete, GC, permanent
 * delete). `auth: true` only proves a session; this mirrors the
 * editor/admin mutation requirement from auth/authorization.ts at the route
 * level so the controller stays safe even when mounted without the global
 * api-security guard.
 *
 * A missing principal DENIES: this gate is the last check before an
 * irreversible delete, and "no principal" is exactly what a misconfigured or
 * unwired auth macro produces. Fail-closed here means such a deployment breaks
 * loudly instead of handing out unauthenticated bulk deletes.
 */
async function requireAssetDestructiveRole(ctx: {
  user?: { id?: unknown; email?: unknown; role?: unknown }
  request: Request
  tenantCtx?: { tenant: { id: string; slug?: string } }
  workerEnv?: Env
  set: { status?: number | string | unknown }
}) {
  const { user, set } = ctx
  if (!user) {
    set.status = 403
    logger.warn('asset_destructive_missing_principal', {
      method: ctx.request.method,
      path: new URL(ctx.request.url).pathname,
    })
    return createErrorEnvelope(
      'FORBIDDEN',
      'Authenticated principal required for destructive asset operations'
    )
  }

  const role = typeof user.role === 'string' ? user.role : ''
  if (ASSET_DESTRUCTIVE_GLOBAL_ROLES.has(role) || hasSuperAdminRole(role)) return

  const workerEnv = ctx.workerEnv
  if (
    workerEnv &&
    isSuperAdminEmail(superAdminEmailSubject(user), parseSuperAdminEmails(workerEnv.SUPER_ADMIN_EMAILS))
  ) {
    return
  }

  // Tenant-scoped mounts: fall back to the membership role already verified
  // and cached by tenant middleware for this request (zero extra D1 reads).
  const tenant = ctx.tenantCtx?.tenant
  const userId = typeof user.id === 'string' ? user.id : undefined
  if (tenant && userId) {
    const cachedRole =
      getCachedMembership(ctx.request, userId, tenant.id) ??
      (tenant.slug ? getCachedMembership(ctx.request, userId, tenant.slug) : undefined)
    if (cachedRole) {
      const tenantRole = await cachedRole
      if (tenantRole && ASSET_DESTRUCTIVE_TENANT_ROLES.has(tenantRole)) return
    }
  }

  set.status = 403
  return createErrorEnvelope(
    'FORBIDDEN',
    'Editor or admin role required for destructive asset operations'
  )
}

/**
 * Pre-parse size gate for /upload. Elysia's parse stage buffers the whole body
 * (and for multipart hands it to `formData()`), so the request lifecycle is the
 * only place an oversized upload can be refused before it is read. The tenant
 * cap is not resolved yet at this point, so this gate uses the server hard
 * ceiling and the exact per-tenant check stays in the handler.
 * A request with no (or an invalid) declared length is refused outright
 * (411): failing open lets chunked bodies bypass this pre-parse gate and
 * buffer unbounded before any handler-side size check runs.
 */
const UPLOAD_PATH_SUFFIX = '/assets/upload'
const HARD_UPLOAD_REQUEST_BUDGET = encodedUploadBudget(MEDIA_UPLOAD_MAX_BYTES_HARD_CEILING)

function rejectOversizedUploadRequest(ctx: { request: Request; set: { status?: unknown } }) {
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
  const declared = declaredLengthExceeds(ctx.request, HARD_UPLOAD_REQUEST_BUDGET)
  if (declared === null) return
  logger.warn('asset_upload_declared_size_rejected', {
    declaredBytes: declared,
    budgetBytes: HARD_UPLOAD_REQUEST_BUDGET,
    stage: 'on_request',
  })
  ctx.set.status = 413
  return createErrorEnvelope('PAYLOAD_TOO_LARGE', buildDeclaredSizeMessage(declared, HARD_UPLOAD_REQUEST_BUDGET))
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
    const maxUploadDimension =
      tenantCtx?.tenant.mediaUploadMaxDimension ?? DEFAULT_ASSET_UPLOAD_MAX_DIMENSION
    const allowedMimeTypes = normalizeAllowedAssetMimeTypes(
      tenantCtx?.tenant.mediaAllowedMimeTypes ?? [...DEFAULT_ASSET_ALLOWED_MIME_TYPES]
    )
  
    let uploadInput: UploadAssetInput
    try {
      // Tenant cap, from the declared length, BEFORE formData()/arrayBuffer()/
      // base64 handling: an oversized body is refused without being decoded.
      const tenantBudget = encodedUploadBudget(maxUploadBytes)
      const declared = declaredLengthExceeds(ctx.request, tenantBudget)
      if (declared !== null) {
        logger.warn('asset_upload_declared_size_rejected', {
          declaredBytes: declared,
          budgetBytes: tenantBudget,
          tenantId: tenantCtx?.tenant.id ?? 'global',
          stage: 'before_parse',
        })
        ctx.set.status = 413
        return createErrorEnvelope(
          'PAYLOAD_TOO_LARGE',
          buildDeclaredSizeMessage(declared, tenantBudget)
        )
      }
      uploadInput = await normalizeUploadInput({ ...ctx, maxUploadBytes })
    } catch (error) {
      const isPayloadTooLarge =
        error instanceof Error && error.message.includes('Asset upload exceeds maximum size')
      ctx.set.status = isPayloadTooLarge ? 413 : 400
      return createErrorEnvelope(
        isPayloadTooLarge ? 'PAYLOAD_TOO_LARGE' : 'BAD_REQUEST',
        isPayloadTooLarge
          ? buildUploadTooLargeMessage(maxUploadBytes)
          : error instanceof Error
            ? error.message
            : 'Invalid upload payload'
      )
    }
      
        try {
          const actorId =
            typeof (ctx as { user?: { id?: unknown } }).user?.id === 'string'
              ? ((ctx as { user?: { id?: string } }).user?.id ?? undefined)
              : undefined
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
          ctx.set.status = 201
          return { success: true as const, data: asset }
        } catch (error) {
          if (
            error instanceof Error &&
            error.message.includes('Asset upload exceeds maximum')
          ) {
            ctx.set.status = 413
            return createErrorEnvelope('PAYLOAD_TOO_LARGE', error.message)
          }
          if (isUploadTypeBlockedError(error)) {
            ctx.set.status = 415
            return createErrorEnvelope('UNSUPPORTED_MEDIA_TYPE', error.message)
          }
      
          const uploadError = classifyUploadServiceError(error)
          logger.error('asset_upload_failed', {
            code: uploadError.code,
            status: uploadError.status,
            reason: uploadError.details.reason,
            tenantId: tenantCtx?.tenant.id ?? 'global',
            filename: uploadInput.filename,
            mimeType: uploadInput.mimeType,
            sizeBase64Length: uploadInput.contentBase64.length,
          })
          ctx.set.status = uploadError.status
          return {
            success: false as const,
            error: {
              code: uploadError.code,
              message: uploadError.message,
              details: uploadError.details,
            },
          }
        }
      })
      .get('/', { auth: true }, async ({ db, set, tenantCtx }) => {
        if (!tenantCtx?.tenant) {
          set.status = 400
          return createErrorEnvelope('TENANT_REQUIRED', 'Tenant context is required')
        }
        const assets = await assetsService.list(db, tenantCtx?.tenant.id)
        return { success: true as const, data: assets }
      })
      .get('/config', { auth: true }, async ({ tenantCtx }) => {
        return {
          success: true as const,
          data: {
            maxUploadBytes: Math.min(
              tenantCtx?.tenant.mediaUploadMaxBytes ?? DEFAULT_ASSET_UPLOAD_MAX_BYTES,
              MEDIA_UPLOAD_MAX_BYTES_HARD_CEILING
            ),
            maxUploadDimension:
              tenantCtx?.tenant.mediaUploadMaxDimension ?? DEFAULT_ASSET_UPLOAD_MAX_DIMENSION,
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
      .delete('/:assetId', { auth: true, beforeHandle: requireAssetDestructiveRole }, async (ctx) => {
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

        return { success: true as const, data: result }
      })
      .post('/delete', {
        auth: true,
        beforeHandle: requireAssetDestructiveRole,
        body: t.Object({
          ids: t.Array(t.String({ minLength: 1 }), {
            maxItems: ASSET_DELETE_MAX_IDS,
            error: () => `Maximum ${ASSET_DELETE_MAX_IDS} IDs per delete request`,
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
        return { success: true as const, data: result }
      })
      .post('/search', {
        auth: true,
        body: t.Object({
          // The query is embedded (billed) and fed to lexical LIKE patterns;
          // cap it at the edge — the service slices again before embedding.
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
        beforeHandle: requireAssetDestructiveRole,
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
      .delete('/:assetId/permanent', { auth: true, beforeHandle: requireAssetDestructiveRole }, async (ctx) => {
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

        return { success: true as const, data: result }
      })
