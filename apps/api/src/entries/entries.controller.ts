import { Elysia, t } from 'elysia'
import { env } from 'cloudflare:workers'
import { createDb } from '@/database/db'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import type { Env } from '@/main'
import { entriesService } from './entries.service'

/**
 * ElysiaJS controller for entry CRUD endpoints.
 *
 * All routes are protected with `{ auth: true }` and return responses
 * in the standard API envelope format.
 *
 * Registered under `/api/admin/entries` in the main app.
 */
export const entriesController = new Elysia({ prefix: '/api/admin/entries' })
  .use(betterAuthPlugin)

  /**
   * GET / — List entries with optional filtering.
   * Query params: collectionId, status, page, perPage
   */
  .get(
    '/',
    async ({ query }) => {
      const db = createDb((env as unknown as Env).DB)
      const filters = {
        collectionId: query.collectionId,
        status: query.status,
        page: query.page ? Number(query.page) : undefined,
        perPage: query.perPage ? Number(query.perPage) : undefined,
      }
      const result = await entriesService.findAll(db, filters)
      if (!result.success) {
        return { success: false as const, error: result.error }
      }
      return {
        success: true as const,
        data: result.data.entries,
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
      }),
    },
  )

  /**
   * GET /:id — Get an entry by ID.
   */
  .get(
    '/:id',
    async ({ params }) => {
      const db = createDb((env as unknown as Env).DB)
      const result = await entriesService.findById(db, params.id)
      if (!result.success) {
        return { success: false as const, error: result.error }
      }
      return { success: true as const, data: result.data }
    },
    { auth: true },
  )

  /**
   * POST / — Create a new entry.
   */
  .post(
    '/',
    async ({ body, user, set }) => {
      const db = createDb((env as unknown as Env).DB)
      const result = await entriesService.create(db, body, user?.id)
      if (!result.success) {
        set.status = result.error.code === 'NOT_FOUND' ? 404 : 400
        return { success: false as const, error: result.error }
      }
      set.status = 201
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
    },
  )

  /**
   * PUT /:id — Update an entry by ID.
   */
  .put(
    '/:id',
    async ({ params, body, user, set }) => {
      const db = createDb((env as unknown as Env).DB)
      const result = await entriesService.update(db, params.id, body, user?.id)
      if (!result.success) {
        set.status = result.error.code === 'NOT_FOUND' ? 404 : 400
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
    },
  )

  /**
   * DELETE /:id — Delete an entry by ID.
   */
  .delete(
    '/:id',
    async ({ params, set }) => {
      const db = createDb((env as unknown as Env).DB)
      const result = await entriesService.deleteById(db, params.id)
      if (!result.success) {
        set.status = 404
        return { success: false as const, error: result.error }
      }
      return { success: true as const, data: result.data }
    },
    { auth: true },
  )
