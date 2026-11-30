import { Elysia, t } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import { createErrorEnvelope, toServiceResponse } from '@/shared/utils/service-response'
import { withTenantBindings } from '@/tenants/with-tenant-bindings'
import { versioningService } from './versioning.service'
import { parseOptionalPositiveInt } from '@/shared/utils/pagination'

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
    params: t.Object({
      tenantSlug: t.Optional(t.String()),
      entryId: t.String({ minLength: 1 }),
    }),
    query: t.Object({
      page: t.Optional(t.String()),
      limit: t.Optional(t.String()),
    }),
  }, async ({ db, params, query, set, tenantCtx }) => {
    if (!tenantCtx?.tenant) {
      set.status = 400
      return createErrorEnvelope('TENANT_REQUIRED', 'Tenant context is required')
    }
    // Number.parseInt yields NaN for `?limit=abc`, and a NaN limit defeats even a
    // Math.max(1, ...) floor, so unparsable values fall through to the service
    // default instead of reaching the query builder.
    const page = parseOptionalPositiveInt(query.page)
    const limit = parseOptionalPositiveInt(query.limit)
    return toServiceResponse(
      set,
      await versioningService.listVersions(db, params.entryId, { page, limit }, tenantCtx.tenant.id)
    )
  })

  /**
   * GET /:entryId/versions/:versionId — Get a single version by ID.
   */
  .get('/:entryId/versions/:versionId', {
    auth: true,
    params: t.Object({
      tenantSlug: t.Optional(t.String()),
      entryId: t.String({ minLength: 1 }),
      versionId: t.String({ minLength: 1 }),
    }),
  }, async ({ db, params, set, tenantCtx }) => {
    if (!tenantCtx?.tenant) {
      set.status = 400
      return createErrorEnvelope('TENANT_REQUIRED', 'Tenant context is required')
    }
    return toServiceResponse(
      set,
      await versioningService.getVersion(db, params.entryId, params.versionId, tenantCtx.tenant.id)
    )
  })

  /**
   * GET /:entryId/versions/:versionId/diff/:targetVersionId — Compute diff between two versions.
   */
  .get('/:entryId/versions/:versionId/diff/:targetVersionId', {
    auth: true,
    params: t.Object({
      tenantSlug: t.Optional(t.String()),
      entryId: t.String({ minLength: 1 }),
      versionId: t.String({ minLength: 1 }),
      targetVersionId: t.String({ minLength: 1 }),
    }),
  }, async ({ db, params, set, tenantCtx }) => {
    if (!tenantCtx?.tenant) {
      set.status = 400
      return createErrorEnvelope('TENANT_REQUIRED', 'Tenant context is required')
    }
    return toServiceResponse(
      set,
      await versioningService.diffVersions(
        db,
        params.entryId,
        params.versionId,
        params.targetVersionId,
        tenantCtx.tenant.id
      )
    )
  })

  /**
   * POST /:entryId/versions/:versionId/rollback — Rollback entry to a specific version.
   */
  .post('/:entryId/versions/:versionId/rollback', {
    auth: true,
    params: t.Object({
      tenantSlug: t.Optional(t.String()),
      entryId: t.String({ minLength: 1 }),
      versionId: t.String({ minLength: 1 }),
    }),
  }, async (ctx) => {
    const { db, params, user, set, tenantCtx, kv, workerEnv } = ctx
    if (!tenantCtx?.tenant) {
      set.status = 400
      return createErrorEnvelope('TENANT_REQUIRED', 'Tenant context is required')
    }
    const userId = user?.id

    // cacheCtx is what makes rollback invalidate the pre-rollback snapshot.
    // Omitting it does not fail the request -- it silently leaves the old
    // content served until TTL, which is the whole point of the feature.
    const result = await versioningService.rollback(
      db,
      params.entryId,
      params.versionId,
      userId,
      tenantCtx.tenant.id,
      { kv, env: workerEnv, deferredSource: ctx }
    )

    if (!result.success) {
      return toServiceResponse(set, result)
    }

    return {
      success: true as const,
      data: {
        ...result.data,
        message: `Successfully rolled back to version ${result.data.newVersion.version}`,
      },
    }
  })
