import { env } from 'cloudflare:workers'
import { Elysia, t } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import type { Env } from '@/main'
import { relationsResolver } from '@/relations/relations.resolver'
import { hasTenantContext, resolveTenantBindings } from '@/tenants/tenant-context'
import { entriesService } from './entries.service'

/**
 * ElysiaJS controller for entry CRUD endpoints.
 *
 * All routes are protected with `{ auth: true }` and return responses
 * in the standard API envelope format.
 *
 * Note: These endpoints provide direct CRUD access for internal use and reads.
 * For admin mutations with versioning and audit logging, prefer using the
 * command endpoint at POST /api/admin/commands.
 *
 * Registered under `/api/admin/entries` in the main app.
 */
export const entriesController = new Elysia({ prefix: '/api/admin/entries' })
  .use(betterAuthPlugin)

  /**
   * GET / — List entries with optional filtering.
   * Query params: collectionId, status, page, perPage, populate, depth, locale
   */
  .get(
    '/',
    async (ctx) => {
      const workerEnv = env as unknown as Env
      const tenantCtx = hasTenantContext(ctx) ? ctx.tenant : undefined
      const { db } = resolveTenantBindings(tenantCtx, workerEnv)
      const { query } = ctx
      const filters = {
        collectionId: query.collectionId,
        status: query.status,
        page: query.page ? Number(query.page) : undefined,
        perPage: query.perPage ? Number(query.perPage) : undefined,
        locale: query.locale,
      }
      const result = await entriesService.findAllWithLocale(db, filters)
      if (!result.success) {
        return { success: false as const, error: result.error }
      }

      // Handle populate if requested
      let entries = result.data.entries
      if (query.populate) {
        const fieldNames = query.populate.split(',').map((f) => f.trim())
        const depth = query.depth ? Number(query.depth) : 1
        const maxDepth = Math.min(Math.max(depth, 1), 3) // Clamp between 1 and 3

        // Populate each entry in the list
        entries = await Promise.all(
          result.data.entries.map(async (entry) => {
            return relationsResolver.populate(db, entry, fieldNames, 1, maxDepth)
          })
        )
      }

      return {
        success: true as const,
        data: entries,
        meta: {
          pagination: {
            total: result.data.total,
            page: result.data.page,
            perPage: result.data.perPage,
            hasMore: result.data.page * result.data.perPage < result.data.total,
          },
        },
      }
    },
    {
      auth: true,
      query: t.Object({
        collectionId: t.Optional(t.String()),
        status: t.Optional(t.String()),
        page: t.Optional(t.String()),
        perPage: t.Optional(t.String()),
        populate: t.Optional(t.String()),
        depth: t.Optional(t.String()),
        locale: t.Optional(t.String()),
      }),
    }
  )

  /**
   * GET /:id — Get an entry by ID.
   * Optional query params: populate (comma-separated field names), depth (1-3), locale
   */
  .get(
    '/:id',
    async (ctx) => {
      const workerEnv = env as unknown as Env
      const tenantCtx = hasTenantContext(ctx) ? ctx.tenant : undefined
      const { db } = resolveTenantBindings(tenantCtx, workerEnv)
      const { params, query } = ctx
      const result = await entriesService.findByIdWithLocale(db, params.id, query.locale)
      if (!result.success) {
        return { success: false as const, error: result.error }
      }

      // Handle populate if requested
      let entry = result.data
      if (query.populate) {
        const fieldNames = query.populate.split(',').map((f) => f.trim())
        const depth = query.depth ? Number(query.depth) : 1
        const maxDepth = Math.min(Math.max(depth, 1), 3) // Clamp between 1 and 3

        entry = await relationsResolver.populate(db, entry, fieldNames, 1, maxDepth)
      }

      return { success: true as const, data: entry }
    },
    {
      auth: true,
      query: t.Object({
        populate: t.Optional(t.String()),
        depth: t.Optional(t.String()),
        locale: t.Optional(t.String()),
      }),
    }
  )

  /**
   * POST / — Create a new entry.
   */
  .post(
    '/',
    async (ctx) => {
      const workerEnv = env as unknown as Env
      const tenantCtx = hasTenantContext(ctx) ? ctx.tenant : undefined
      const { db } = resolveTenantBindings(tenantCtx, workerEnv)
      const result = await entriesService.create(db, ctx.body, ctx.user?.id)
      if (!result.success) {
        ctx.set.status = result.error.code === 'NOT_FOUND' ? 404 : 400
        return { success: false as const, error: result.error }
      }
      ctx.set.status = 201
      return { success: true as const, data: result.data }
    },
    {
      auth: true,
      body: t.Object({
        collectionId: t.String({ minLength: 1 }),
        slug: t.Optional(t.String()),
        status: t.Optional(t.String()),
        data: t.Record(t.String(), t.Unknown()),
      }),
    }
  )

  /**
   * PUT /:id — Update an entry by ID.
   */
  .put(
    '/:id',
    async (ctx) => {
      const workerEnv = env as unknown as Env
      const tenantCtx = hasTenantContext(ctx) ? ctx.tenant : undefined
      const { db } = resolveTenantBindings(tenantCtx, workerEnv)
      const result = await entriesService.update(db, ctx.params.id, ctx.body, ctx.user?.id)
      if (!result.success) {
        ctx.set.status = result.error.code === 'NOT_FOUND' ? 404 : 400
        return { success: false as const, error: result.error }
      }
      return { success: true as const, data: result.data }
    },
    {
      auth: true,
      body: t.Object({
        slug: t.Optional(t.String()),
        status: t.Optional(t.String()),
        data: t.Optional(t.Record(t.String(), t.Unknown())),
      }),
    }
  )

  /**
   * DELETE /:id — Delete an entry by ID.
   */
  .delete(
    '/:id',
    async (ctx) => {
      const workerEnv = env as unknown as Env
      const tenantCtx = hasTenantContext(ctx) ? ctx.tenant : undefined
      const { db } = resolveTenantBindings(tenantCtx, workerEnv)
      const result = await entriesService.deleteById(db, ctx.params.id)
      if (!result.success) {
        ctx.set.status = 404
        return { success: false as const, error: result.error }
      }
      return { success: true as const, data: result.data }
    },
    { auth: true }
  )
