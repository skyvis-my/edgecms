import { env } from 'cloudflare:workers'
import { Elysia, t } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import { createDb } from '@/database/db'
import type { Env } from '@/main'
import { collectionsService } from './collections.service'

/**
 * ElysiaJS controller for collection CRUD endpoints.
 *
 * All routes are protected with `{ auth: true }` and return responses
 * in the standard API envelope format.
 *
 * Note: These endpoints provide direct CRUD access for internal use and reads.
 * For admin mutations with versioning and audit logging, prefer using the
 * command endpoint at POST /api/admin/commands.
 *
 * Registered under `/api/admin/collections` in the main app.
 */
export const collectionsController = new Elysia({ prefix: '/api/admin/collections' })
  .use(betterAuthPlugin)

  /**
   * GET / — List all collections.
   */
  .get(
    '/',
    async () => {
      const db = createDb((env as unknown as Env).DB)
      const result = await collectionsService.findAll(db)
      if (!result.success) {
        return { success: false as const, error: result.error }
      }
      return { success: true as const, data: result.data }
    },
    { auth: true }
  )

  /**
   * GET /:id — Get a collection by ID or slug.
   */
  .get(
    '/:id',
    async ({ params }) => {
      const db = createDb((env as unknown as Env).DB)
      const result = await collectionsService.findByIdOrSlug(db, params.id)
      if (!result.success) {
        return { success: false as const, error: result.error }
      }
      return { success: true as const, data: result.data }
    },
    { auth: true }
  )

  /**
   * POST / — Create a new collection.
   */
  .post(
    '/',
    async ({ body, set }) => {
      const db = createDb((env as unknown as Env).DB)
      const result = await collectionsService.create(db, body)
      if (!result.success) {
        set.status = 400
        return { success: false as const, error: result.error }
      }
      set.status = 201
      return { success: true as const, data: result.data }
    },
    {
      auth: true,
      body: t.Object({
        name: t.String({ minLength: 1 }),
        singleton: t.Optional(t.Boolean()),
        fields: t.Array(
          t.Object({
            name: t.String({ minLength: 1 }),
            type: t.String({ minLength: 1 }),
            required: t.Boolean(),
            localizable: t.Boolean(),
            options: t.Optional(t.Record(t.String(), t.Unknown())),
          })
        ),
        defaultLocale: t.Optional(t.String()),
        supportedLocales: t.Optional(t.Array(t.String())),
      }),
    }
  )

  /**
   * PUT /:id — Update a collection by ID.
   */
  .put(
    '/:id',
    async ({ params, body, set }) => {
      const db = createDb((env as unknown as Env).DB)
      const result = await collectionsService.update(db, params.id, body)
      if (!result.success) {
        set.status = result.error.code === 'NOT_FOUND' ? 404 : 400
        return { success: false as const, error: result.error }
      }
      return { success: true as const, data: result.data }
    },
    {
      auth: true,
      body: t.Object({
        name: t.Optional(t.String({ minLength: 1 })),
        singleton: t.Optional(t.Boolean()),
        fields: t.Optional(
          t.Array(
            t.Object({
              name: t.String({ minLength: 1 }),
              type: t.String({ minLength: 1 }),
              required: t.Boolean(),
              localizable: t.Boolean(),
              options: t.Optional(t.Record(t.String(), t.Unknown())),
            })
          )
        ),
        defaultLocale: t.Optional(t.String()),
        supportedLocales: t.Optional(t.Array(t.String())),
      }),
    }
  )

  /**
   * DELETE /:id — Delete a collection by ID.
   */
  .delete(
    '/:id',
    async ({ params, set }) => {
      const db = createDb((env as unknown as Env).DB)
      const result = await collectionsService.deleteById(db, params.id)
      if (!result.success) {
        set.status = 404
        return { success: false as const, error: result.error }
      }
      return { success: true as const, data: result.data }
    },
    { auth: true }
  )
