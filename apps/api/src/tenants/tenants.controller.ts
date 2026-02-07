import { env } from 'cloudflare:workers'
import { Elysia, t } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import { createDb } from '@/database/db'
import type { Env } from '@/main'
import { tenantsService } from './tenants.service'

/**
 * ElysiaJS controller for tenant CRUD endpoints.
 *
 * All routes are protected with `{ auth: true }` and return responses
 * in the standard API envelope format.
 *
 * These endpoints provide global tenant management for super-admins.
 * Registered under `/api/admin/tenants` in the main app.
 */
/**
 * Super-admin authorization guard macro.
 *
 * Checks if the authenticated user's email is in the SUPER_ADMIN_EMAILS
 * environment variable (comma-separated list). If the variable is not set,
 * all authenticated users are allowed (dev mode).
 */
const superAdminGuard = () => ({
  beforeHandle({ user, set }: { user: { email: string }; set: { status?: number | string } }) {
    const workerEnv = env as unknown as Env
    const superAdminEmails = workerEnv.SUPER_ADMIN_EMAILS

    // If no super-admin list configured, allow all authenticated users (dev mode)
    if (!superAdminEmails) {
      return
    }

    const allowedEmails = superAdminEmails.split(',').map((e) => e.trim().toLowerCase())
    if (!allowedEmails.includes(user.email.toLowerCase())) {
      set.status = 403
      return {
        success: false as const,
        error: { code: 'FORBIDDEN', message: 'Super-admin access required' },
      }
    }
  },
})

export const tenantsController = new Elysia({ prefix: '/api/admin/tenants' })
  .use(betterAuthPlugin)

  /**
   * GET / — List all tenants.
   */
  .get(
    '/',
    async () => {
      const db = createDb((env as unknown as Env).DB)
      const result = await tenantsService.findAll(db)
      if (!result.success) {
        return { success: false as const, error: result.error }
      }
      return { success: true as const, data: result.data }
    },
    { auth: true, ...superAdminGuard() }
  )

  /**
   * GET /:slug — Get a tenant by ID or slug.
   */
  .get(
    '/:slug',
    async ({ params }) => {
      const db = createDb((env as unknown as Env).DB)
      const result = await tenantsService.findByIdOrSlug(db, params.slug)
      if (!result.success) {
        return { success: false as const, error: result.error }
      }
      return { success: true as const, data: result.data }
    },
    { auth: true, ...superAdminGuard() }
  )

  /**
   * POST / — Create a new tenant.
   */
  .post(
    '/',
    async ({ body, set }) => {
      const db = createDb((env as unknown as Env).DB)
      const result = await tenantsService.create(db, body)
      if (!result.success) {
        set.status = result.error.code === 'CONFLICT' ? 409 : 400
        return { success: false as const, error: result.error }
      }
      set.status = 201
      return { success: true as const, data: result.data }
    },
    {
      auth: true,
      ...superAdminGuard(),
      body: t.Object({
        name: t.String({ minLength: 1 }),
        slug: t.String({ minLength: 1 }),
        localeCatalog: t.Optional(t.Array(t.String({ minLength: 1 }))),
      }),
    }
  )

  /**
   * PUT /:slug — Update a tenant by ID or slug.
   */
  .put(
    '/:slug',
    async ({ params, body, set }) => {
      const db = createDb((env as unknown as Env).DB)
      // First resolve the slug to an ID
      const tenant = await tenantsService.findByIdOrSlug(db, params.slug)
      if (!tenant.success) {
        set.status = 404
        return { success: false as const, error: tenant.error }
      }

      const result = await tenantsService.update(db, tenant.data.id, body)
      if (!result.success) {
        set.status = result.error.code === 'NOT_FOUND' ? 404 : 400
        return { success: false as const, error: result.error }
      }
      return { success: true as const, data: result.data }
    },
    {
      auth: true,
      ...superAdminGuard(),
      body: t.Object({
        name: t.Optional(t.String({ minLength: 1 })),
        slug: t.Optional(t.String({ minLength: 1 })),
        status: t.Optional(
          t.Union([t.Literal('active'), t.Literal('inactive'), t.Literal('suspended')])
        ),
        localeCatalog: t.Optional(t.Array(t.String({ minLength: 1 }))),
      }),
    }
  )

  /**
   * DELETE /:slug — Delete a tenant by ID or slug.
   */
  .delete(
    '/:slug',
    async ({ params, set }) => {
      const db = createDb((env as unknown as Env).DB)
      // First resolve the slug to an ID
      const tenant = await tenantsService.findByIdOrSlug(db, params.slug)
      if (!tenant.success) {
        set.status = 404
        return { success: false as const, error: tenant.error }
      }

      const result = await tenantsService.deleteById(db, tenant.data.id)
      if (!result.success) {
        set.status = 404
        return { success: false as const, error: result.error }
      }
      return { success: true as const, data: result.data }
    },
    { auth: true, ...superAdminGuard() }
  )

  /**
   * GET /:slug/users — Get all users in a tenant.
   */
  .get(
    '/:slug/users',
    async ({ params, set }) => {
      const db = createDb((env as unknown as Env).DB)
      // First resolve the slug to an ID
      const tenant = await tenantsService.findByIdOrSlug(db, params.slug)
      if (!tenant.success) {
        set.status = 404
        return { success: false as const, error: tenant.error }
      }

      const users = await tenantsService.findTenantUsers(db, tenant.data.id)
      if (!users.success) {
        return { success: false as const, error: users.error }
      }
      return { success: true as const, data: users.data }
    },
    { auth: true, ...superAdminGuard() }
  )

  /**
   * POST /:slug/users — Add a user to a tenant.
   */
  .post(
    '/:slug/users',
    async ({ params, body, set }) => {
      const db = createDb((env as unknown as Env).DB)
      // First resolve the slug to an ID
      const tenant = await tenantsService.findByIdOrSlug(db, params.slug)
      if (!tenant.success) {
        set.status = 404
        return { success: false as const, error: tenant.error }
      }

      const result = await tenantsService.addUserToTenant(db, tenant.data.id, body)
      if (!result.success) {
        set.status = result.error.code === 'CONFLICT' ? 409 : 400
        return { success: false as const, error: result.error }
      }
      set.status = 201
      return { success: true as const, data: result.data }
    },
    {
      auth: true,
      ...superAdminGuard(),
      body: t.Object({
        userId: t.String({ minLength: 1 }),
        role: t.String({ minLength: 1 }),
      }),
    }
  )

  /**
   * DELETE /:slug/users/:userId — Remove a user from a tenant.
   */
  .delete(
    '/:slug/users/:userId',
    async ({ params, set }) => {
      const db = createDb((env as unknown as Env).DB)
      // First resolve the slug to an ID
      const tenant = await tenantsService.findByIdOrSlug(db, params.slug)
      if (!tenant.success) {
        set.status = 404
        return { success: false as const, error: tenant.error }
      }

      const result = await tenantsService.removeUserFromTenant(db, tenant.data.id, params.userId)
      if (!result.success) {
        set.status = 404
        return { success: false as const, error: result.error }
      }
      return { success: true as const, data: result.data }
    },
    { auth: true, ...superAdminGuard() }
  )

  /**
   * PATCH /:slug/users/:userId — Update a user's role in a tenant.
   */
  .patch(
    '/:slug/users/:userId',
    async ({ params, body, set }) => {
      const db = createDb((env as unknown as Env).DB)
      // First resolve the slug to an ID
      const tenant = await tenantsService.findByIdOrSlug(db, params.slug)
      if (!tenant.success) {
        set.status = 404
        return { success: false as const, error: tenant.error }
      }

      const result = await tenantsService.updateUserRole(
        db,
        tenant.data.id,
        params.userId,
        body.role
      )
      if (!result.success) {
        set.status = 404
        return { success: false as const, error: result.error }
      }
      return { success: true as const, data: result.data }
    },
    {
      auth: true,
      ...superAdminGuard(),
      body: t.Object({
        role: t.String({ minLength: 1 }),
      }),
    }
  )
