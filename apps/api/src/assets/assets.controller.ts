import { env } from 'cloudflare:workers'
import { Elysia, t } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import type { Env } from '@/env'
import { hasTenantContext, resolveTenantBindings } from '@/tenants/tenant-context'
import { assetsService, type UploadAssetInput } from './assets.service'

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary)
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
    typeof payload.mimeType !== 'string' ||
    typeof payload.contentBase64 !== 'string'
  ) {
    throw new Error('Upload payload requires filename, mimeType, and contentBase64')
  }
  return payload as UploadAssetInput
}

async function normalizeUploadInput(ctx: {
  body: unknown
  request: Request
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
  if (payloadFile.size > MAX_UPLOAD_BYTES) {
    throw new Error('Asset upload exceeds maximum size of 10MB')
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

export const assetsController = new Elysia()
  .use(betterAuthPlugin)
  .group('/api/admin/assets', (app) =>
    app
      .post(
        '/upload',
        async (ctx) => {
          const workerEnv = env as unknown as Env
          const tenantCtx = hasTenantContext(ctx) ? ctx.tenant : undefined
          const { db, r2 } = resolveTenantBindings(tenantCtx, workerEnv)

          let uploadInput: UploadAssetInput
          try {
            uploadInput = await normalizeUploadInput(ctx)
          } catch (error) {
            ctx.set.status = 400
            return {
              success: false as const,
              error: {
                code: 'BAD_REQUEST',
                message: error instanceof Error ? error.message : 'Invalid upload payload',
              },
            }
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
              actorId
            )
            ctx.set.status = 201
            return { success: true as const, data: asset }
          } catch (error) {
            if (
              error instanceof Error &&
              error.message.includes('Asset upload exceeds maximum size of 10MB')
            ) {
              ctx.set.status = 413
              return {
                success: false as const,
                error: {
                  code: 'PAYLOAD_TOO_LARGE',
                  message: 'Asset upload exceeds maximum size of 10MB',
                },
              }
            }

            throw error
          }
        },
        {
          auth: true,
          body: t.Any(),
        }
      )
      .get(
        '/',
    async (ctx) => {
      const workerEnv = env as unknown as Env
      const tenantCtx = hasTenantContext(ctx) ? ctx.tenant : undefined
      const { db } = resolveTenantBindings(tenantCtx, workerEnv)
      const assets = await assetsService.list(db, tenantCtx?.tenant.id)
      return { success: true as const, data: assets }
    },
    { auth: true }
  )
      .get(
        '/:id',
    async (ctx) => {
      const workerEnv = env as unknown as Env
      const tenantCtx = hasTenantContext(ctx) ? ctx.tenant : undefined
      const { db } = resolveTenantBindings(tenantCtx, workerEnv)
      const asset = await assetsService.getById(db, ctx.params.id, tenantCtx?.tenant.id)
      if (!asset) {
        ctx.set.status = 404
        return { success: false as const, error: { code: 'NOT_FOUND', message: 'Asset not found' } }
      }
      return { success: true as const, data: asset }
    },
    { auth: true }
  )
      .put(
        '/:id',
    async (ctx) => {
      const workerEnv = env as unknown as Env
      const tenantCtx = hasTenantContext(ctx) ? ctx.tenant : undefined
      const { db } = resolveTenantBindings(tenantCtx, workerEnv)
      const updated = await assetsService.updateFilename(
        db,
        ctx.params.id,
        ctx.body.filename,
        tenantCtx?.tenant.id,
        workerEnv
      )

      if (!updated) {
        ctx.set.status = 400
        return {
          success: false as const,
          error: { code: 'BAD_REQUEST', message: 'Invalid filename' },
        }
      }

      return { success: true as const, data: updated }
    },
    {
      auth: true,
      body: t.Object({
        filename: t.String(),
      }),
    }
  )
      .delete(
        '/:id',
        async (ctx) => {
          const workerEnv = env as unknown as Env
          const tenantCtx = hasTenantContext(ctx) ? ctx.tenant : undefined
          const { db, r2 } = resolveTenantBindings(tenantCtx, workerEnv)

          const result = await assetsService.softDelete(
            db,
            r2,
            ctx.params.id,
            tenantCtx?.tenant.id,
            workerEnv
          )

          if (result.deletedIds.length === 0) {
            ctx.set.status = 404
            return {
              success: false as const,
              error: { code: 'NOT_FOUND', message: 'Asset not found' },
            }
          }

          return { success: true as const, data: result }
        },
        { auth: true }
      )
      .post(
        '/delete',
    async (ctx) => {
      const workerEnv = env as unknown as Env
      const tenantCtx = hasTenantContext(ctx) ? ctx.tenant : undefined
      const { db, r2 } = resolveTenantBindings(tenantCtx, workerEnv)
      const result = await assetsService.deleteMany(
        db,
        r2,
        ctx.body.ids,
        tenantCtx?.tenant.id,
        workerEnv
      )
      return { success: true as const, data: result }
    },
    {
      auth: true,
      body: t.Object({
        ids: t.Array(t.String()),
      }),
    }
  )
      .post(
        '/search',
    async (ctx) => {
      const workerEnv = env as unknown as Env
      const tenantCtx = hasTenantContext(ctx) ? ctx.tenant : undefined
      const { db } = resolveTenantBindings(tenantCtx, workerEnv)
      const assets = await assetsService.semanticSearch(
        db,
        ctx.body,
        tenantCtx?.tenant.id,
        workerEnv
      )
      return { success: true as const, data: assets }
    },
    {
      auth: true,
      body: t.Object({
        query: t.String(),
        limit: t.Optional(t.Number()),
        folder: t.Optional(t.String()),
        mimeTypePrefix: t.Optional(t.String()),
      }),
    }
  )
  )
