import { Elysia, t } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import { createErrorEnvelope, toServiceResponse } from '@/shared/utils/service-response'
import { withTenantBindings } from '@/tenants/with-tenant-bindings'
import { versioningService } from './versioning.service'

function parseOptionalPositiveInt(value: string | undefined): number | undefined {
  if (!value) return undefined
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

export const versioningController = new Elysia({ prefix: '/api/admin/entries' })
  .use(betterAuthPlugin)
  .use(withTenantBindings)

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
    const page = parseOptionalPositiveInt(query.page)
    const limit = parseOptionalPositiveInt(query.limit)
    return toServiceResponse(
      set,
      await versioningService.listVersions(db, params.entryId, { page, limit }, tenantCtx.tenant.id)
    )
  })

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

  .post('/:entryId/versions/:versionId/rollback', {
    auth: true,
    params: t.Object({
      tenantSlug: t.Optional(t.String()),
      entryId: t.String({ minLength: 1 }),
      versionId: t.String({ minLength: 1 }),
    }),
    body: t.Optional(
      t.Object({
        idempotencyKey: t.Optional(t.String({ minLength: 1, maxLength: 128 })),
      })
    ),
  }, async (ctx) => {
    const { db, params, body, user, set, tenantCtx, workerEnv, kv } = ctx
    if (!tenantCtx?.tenant) {
      set.status = 400
      return createErrorEnvelope('TENANT_REQUIRED', 'Tenant context is required')
    }
    const userId = user?.id

    // cacheCtx is what makes rollback invalidate the pre-rollback snapshot.
    const result = await versioningService.rollback(
      db,
      params.entryId,
      params.versionId,
      userId,
      tenantCtx.tenant.id,
      { kv, env: workerEnv, deferredSource: ctx },
      body?.idempotencyKey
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
