import { Elysia, t } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import { withTenantBindings } from '@/tenants/with-tenant-bindings'
import { versioningService } from './versioning.service'

/**
 * ElysiaJS controller for version management endpoints.
 *
 * All routes are protected with `{ auth: true }` and return responses
 * in the standard API envelope format.
 *
 * Registered under `/api/admin/entries/:entryId/versions` in the main app.
 */
export const versioningController = new Elysia({ prefix: '/api/admin/entries' })
  .use(betterAuthPlugin)
  .use(withTenantBindings)

  /**
   * GET /:entryId/versions — List all versions for an entry (paginated).
   */
  .get('/:entryId/versions', {
    auth: true,
    query: t.Object({
      page: t.Optional(t.String()),
      limit: t.Optional(t.String()),
    }),
  }, async ({ db, params, query }) => {
    const page = query.page ? Number.parseInt(query.page, 10) : undefined
    const limit = query.limit ? Number.parseInt(query.limit, 10) : undefined

    const result = await versioningService.listVersions(db, params.entryId, { page, limit })

    if (!result.success) {
      return { success: false as const, error: result.error }
    }

    return { success: true as const, data: result.data }
  })

  /**
   * GET /:entryId/versions/:versionId — Get a single version by ID.
   */
  .get('/:entryId/versions/:versionId', { auth: true }, async ({ db, params }) => {
    const result = await versioningService.getVersion(
      db,
      params.entryId,
      params.versionId
    )

    if (!result.success) {
      return { success: false as const, error: result.error }
    }

    return { success: true as const, data: result.data }
  })

  /**
   * GET /:entryId/versions/:versionId/diff/:targetVersionId — Compute diff between two versions.
   */
  .get('/:entryId/versions/:versionId/diff/:targetVersionId', { auth: true }, async ({ db, params }) => {
    const result = await versioningService.diffVersions(
      db,
      params.entryId,
      params.versionId,
      params.targetVersionId
    )

    if (!result.success) {
      return { success: false as const, error: result.error }
    }

    return { success: true as const, data: result.data }
  })

  /**
   * POST /:entryId/versions/:versionId/rollback — Rollback entry to a specific version.
   */
  .post('/:entryId/versions/:versionId/rollback', { auth: true }, async ({ db, params, user, set, tenantCtx }) => {
    const userId = user?.id

    const result = await versioningService.rollback(
      db,
      params.entryId,
      params.versionId,
      userId,
      tenantCtx?.tenant.slug ?? null
    )

    if (!result.success) {
      set.status = result.error.code === 'NOT_FOUND' ? 404 : 400
      return { success: false as const, error: result.error }
    }

    return {
      success: true as const,
      data: {
        ...result.data,
        message: `Successfully rolled back to version ${result.data.newVersion.version}`,
      },
    }
  })
