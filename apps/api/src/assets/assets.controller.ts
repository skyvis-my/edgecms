import { env } from 'cloudflare:workers'
import { Elysia, t } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import type { Env } from '@/env'
import { hasTenantContext, resolveTenantBindings } from '@/tenants/tenant-context'
import { assetsService } from './assets.service'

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

      const asset = await assetsService.upload(db, r2, ctx.body, tenantCtx?.tenant.id, workerEnv)
      ctx.set.status = 201
      return { success: true as const, data: asset }
    },
    {
      auth: true,
      body: t.Object({
        filename: t.String(),
        mimeType: t.String(),
        contentBase64: t.String(),
        variants: t.Optional(
          t.Array(
            t.Object({
              variant: t.String(),
              format: t.String(),
              width: t.Optional(t.Number()),
              height: t.Optional(t.Number()),
              contentBase64: t.Optional(t.String()),
            })
          )
        ),
      }),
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
  .get('/api/public/assets/:id/:variant.:format', async (ctx) => {
    const workerEnv = env as unknown as Env
    const tenantCtx = hasTenantContext(ctx) ? ctx.tenant : undefined
    const { db, r2 } = resolveTenantBindings(tenantCtx, workerEnv)

    const variantAndFormat = ctx.params['variant.:format']
    const [variant = '', format = 'bin'] = variantAndFormat.split('.')

    const result = await assetsService.getPublicVariant(
      db,
      r2,
      ctx.params.id,
      variant,
      format,
      tenantCtx?.tenant.id
    )

    if (!result) {
      ctx.set.status = 404
      return { error: 'Asset variant not found' }
    }

    ctx.set.headers['Cache-Control'] = 'public, max-age=31536000, immutable'
    ctx.set.headers['CDN-Cache-Control'] = 'public, max-age=31536000'

    return new Response(result.object.body, {
      headers: {
        'Content-Type': result.object.httpMetadata?.contentType ?? `image/${format}`,
        'Cache-Control': 'public, max-age=31536000, immutable',
        'CDN-Cache-Control': 'public, max-age=31536000',
      },
    })
  })
