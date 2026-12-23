import { FIELD_TYPES } from '@/shared/schemas/field-types'
import { Elysia, t } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import { createErrorEnvelope, toServiceResponse } from '@/shared/utils/service-response'
import { withTenantBindings } from '@/tenants/with-tenant-bindings'
import { collectionsService } from './collections.service'

/** Only supported field types are accepted (single source of truth: FIELD_TYPES). */
const fieldTypeSchema = t.Union(FIELD_TYPES.map((fieldType) => t.Literal(fieldType)))

export const collectionsController = new Elysia({ prefix: '/api/admin/collections' })
  .use(betterAuthPlugin)
  .use(withTenantBindings)

  .get('/', { auth: true }, async ({ db, set, tenantCtx }) => {
    if (!tenantCtx?.tenant) {
      set.status = 400
      return createErrorEnvelope('TENANT_REQUIRED', 'Tenant context is required')
    }
    return toServiceResponse(set, await collectionsService.findAll(db, tenantCtx?.tenant.id))
  })

  .get('/:collectionIdOrSlug', { auth: true }, async ({ db, params, set, tenantCtx }) => {
    if (!tenantCtx?.tenant) {
      set.status = 400
      return createErrorEnvelope('TENANT_REQUIRED', 'Tenant context is required')
    }
    return toServiceResponse(
      set,
      await collectionsService.findByIdOrSlug(
        db,
        params.collectionIdOrSlug,
        tenantCtx?.tenant.id
      ),
      { errorStatusMap: { NOT_FOUND: 200 }, defaultErrorStatus: 200 }
    )
  })

  .post('/', {
    auth: true,
    body: t.Object({
      name: t.String({ minLength: 1 }),
      slug: t.Optional(t.String({ minLength: 1 })),
      singleton: t.Optional(t.Boolean()),
      fields: t.Array(
        t.Object({
          name: t.String({ minLength: 1 }),
          type: fieldTypeSchema,
          required: t.Boolean(),
          localizable: t.Boolean(),
          options: t.Optional(t.Record(t.String(), t.Unknown())),
          // R38 P2: persist the rename hint (SAAS parity) — stripping it
          // here stranded renamed field data on every read path.
          renamedFrom: t.Optional(t.String({ minLength: 1 })),
          // R40 PE-24: defaultValue must survive REST transport too — the
          // admin editor sends it and the service validates/fills it.
          defaultValue: t.Optional(t.Unknown()),
        })
      ),
      defaultLocale: t.Optional(t.String()),
      supportedLocales: t.Optional(t.Array(t.String())),
      displayName: t.Optional(t.String()),
      description: t.Optional(t.String()),
      icon: t.Optional(t.String()),
      color: t.Optional(t.String()),
      listFields: t.Optional(t.Array(t.String())),
      searchFields: t.Optional(t.Array(t.String())),
      defaultSort: t.Optional(t.String()),
      defaultSortOrder: t.Optional(t.Union([t.Literal('asc'), t.Literal('desc')])),
    }, { additionalProperties: false } ),
  }, async ({ db, body, set, tenantCtx }) => {
    if (!tenantCtx?.tenant) {
      set.status = 400
      return createErrorEnvelope('TENANT_REQUIRED', 'Tenant context is required')
    }
    return toServiceResponse(
      set,
      await collectionsService.create(db, body, tenantCtx?.tenant.id),
      { successStatus: 201 }
    )
  })

  .put('/:collectionId', {
    auth: true,
    body: t.Object({
      name: t.Optional(t.String({ minLength: 1 })),
      singleton: t.Optional(t.Boolean()),
      fields: t.Optional(
        t.Array(
          t.Object({
            name: t.String({ minLength: 1 }),
            type: fieldTypeSchema,
            required: t.Boolean(),
            localizable: t.Boolean(),
            options: t.Optional(t.Record(t.String(), t.Unknown())),
            renamedFrom: t.Optional(t.String({ minLength: 1 })),
            defaultValue: t.Optional(t.Unknown()),
          })
        )
      ),
      defaultLocale: t.Optional(t.String()),
      supportedLocales: t.Optional(t.Array(t.String())),
      displayName: t.Optional(t.String()),
      description: t.Optional(t.String()),
      icon: t.Optional(t.String()),
      color: t.Optional(t.String()),
      listFields: t.Optional(t.Array(t.String())),
      searchFields: t.Optional(t.Array(t.String())),
      defaultSort: t.Optional(t.String()),
      defaultSortOrder: t.Optional(t.Union([t.Literal('asc'), t.Literal('desc')])),
      expectedUpdatedAt: t.Optional(t.String()),
    }, { additionalProperties: false, minProperties: 1 } ),
  }, async ({ db, params, body, set, tenantCtx, kv, workerEnv }) => {
    if (!tenantCtx?.tenant) {
      set.status = 400
      return createErrorEnvelope('TENANT_REQUIRED', 'Tenant context is required')
    }
    return toServiceResponse(
      set,
      await collectionsService.update(
        db,
        params.collectionId,
        body,
        tenantCtx.tenant.id,
        { kv, env: workerEnv }
      ),
      { errorStatusMap: { CONFLICT: 409 } }
    )
  })

  .delete('/:collectionId', { auth: true }, async ({ db, params, set, tenantCtx, kv, workerEnv }) => {
    if (!tenantCtx?.tenant) {
      set.status = 400
      return createErrorEnvelope('TENANT_REQUIRED', 'Tenant context is required')
    }
    return toServiceResponse(
      set,
      await collectionsService.deleteById(
        db,
        params.collectionId,
        tenantCtx.tenant.id,
        { kv, env: workerEnv }
      )
    )
  })
