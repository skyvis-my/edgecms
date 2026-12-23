import { Elysia, t } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import { withTenantBindings } from '@/tenants/with-tenant-bindings'
import { cancelDurableSchedule } from '@/commands/handlers/scheduling-handlers'
import type { Env } from '@/env'
import { entriesService } from './entries.service'
import { parsePublicFilters, buildDrizzleConditions, buildSortClause } from '@/public/query-filter'
import { toServiceResponse, createErrorEnvelope } from '@/shared/utils/service-response'
import { getHostRuntime } from '@/host/host-context'
import { respondLimitExceeded, toLimitTenant } from '@/host/limits'
import type { TenantContext } from '@/tenants/tenant-context'

type RestQuotaCtx = {
  request: Request
  set: { status?: unknown; headers: Record<string, unknown> }
}

/**
 * R9 P1-04: REST entry mutations were exempt from host quota checks
 * (command/MCP/AI planes only), so a quota-exhausted tenant could keep
 * writing entries via REST. Mirror createCommandHostHooks: a 'commands'
 * unit per mutation plus an 'entries' amount for creates/duplicates,
 * checked pre-write; refusals reuse the shared 402/429 envelope.
 */
async function restQuotaDenied(
  ctx: RestQuotaCtx,
  tenantCtx: TenantContext | undefined,
  userId: string | undefined,
  createAmount: number
): Promise<unknown> {
  if (!tenantCtx?.tenant) return null
  const runtime = getHostRuntime(ctx.request)
  const tenant = toLimitTenant(tenantCtx.tenant)
  const actor = userId ? { userId } : undefined
  const commandsExceeded = await runtime.limits.check(ctx, {
    dimension: 'commands',
    amount: 1,
    tenant,
    actor,
  })
  if (commandsExceeded) return respondLimitExceeded(ctx.set, commandsExceeded)
  if (createAmount > 0) {
    const entriesExceeded = await runtime.limits.check(ctx, {
      dimension: 'entries',
      amount: createAmount,
      tenant,
      actor,
    })
    if (entriesExceeded) return respondLimitExceeded(ctx.set, entriesExceeded)
  }
  return null
}

/** Metering parity with command-hooks after a successful REST mutation. */
function recordRestUsage(
  ctx: RestQuotaCtx,
  tenantCtx: TenantContext | undefined,
  entryDelta: number
): void {
  if (!tenantCtx?.tenant) return
  const events: Array<{ tenantId: string; tenantSlug: string; metric: 'admin_mutations' | 'entries'; quantity: number }> = [
    { tenantId: tenantCtx.tenant.id, tenantSlug: tenantCtx.tenant.slug, metric: 'admin_mutations', quantity: 1 },
  ]
  if (entryDelta !== 0) {
    events.push({
      tenantId: tenantCtx.tenant.id,
      tenantSlug: tenantCtx.tenant.slug,
      metric: 'entries',
      quantity: entryDelta,
    })
  }
  getHostRuntime(ctx.request).usage.record(ctx, events)
}

export const entriesController = new Elysia({ prefix: '/api/admin/entries' })
  .use(betterAuthPlugin)
  .use(withTenantBindings)

  .get('/', {
    auth: true,
    query: t.Object({
      collectionId: t.Optional(t.String()),
      collectionSlug: t.Optional(t.String()),
      status: t.Optional(t.String()),
      q: t.Optional(t.String({ maxLength: 200 })),
      page: t.Optional(t.String()),
      perPage: t.Optional(t.String()),
      populate: t.Optional(t.String()),
      depth: t.Optional(t.String()),
      locale: t.Optional(t.String()),
      sort: t.Optional(t.String()),
      'filter[data.title][contains]': t.Optional(t.String()),
      'filter[data.category][eq]': t.Optional(t.String()),
      'filter[slug][eq]': t.Optional(t.String()),
      'filter[status][eq]': t.Optional(t.String()),
      'filter[createdAt][gte]': t.Optional(t.String()),
      'filter[createdAt][lte]': t.Optional(t.String()),
    }),
  }, async ({ db, query, set, tenantCtx }) => {
    if (!tenantCtx?.tenant) {
      set.status = 400
      return createErrorEnvelope('TENANT_REQUIRED', 'Tenant context is required')
    }
    const allQueryParams = query as Record<string, string | undefined>
    const ADMIN_QUERY_OPTIONS = { valueMaxLen: null } as const
    const { filters, sort, errors } = parsePublicFilters(allQueryParams, ADMIN_QUERY_OPTIONS)

    if (errors.length > 0) {
      set.status = 400
      return createErrorEnvelope('VALIDATION_ERROR', errors.join('; '))
    }

    const extraConditions = buildDrizzleConditions(filters, ADMIN_QUERY_OPTIONS)
    const orderByClause = buildSortClause(sort)

    // R36 P2: clamp page echo/offset (unbounded page reached LIMIT math).
    const rawPage = query.page ? Math.min(Number(query.page) || 1, 10000) : undefined
    const rawPerPage = query.perPage ? Number(query.perPage) : undefined
    const result = await entriesService.findAllWithLocaleAndPopulate(db, {
      collectionId: query.collectionId,
      collectionSlug: query.collectionSlug,
      status: query.status,
      q: query.q,
      page: rawPage !== undefined ? (Number.isFinite(rawPage) ? Math.floor(rawPage) : 1) : undefined,
      perPage:
        rawPerPage !== undefined
          ? Math.min(100, Math.max(1, Number.isFinite(rawPerPage) ? Math.floor(rawPerPage) : 20))
          : undefined,
      locale: query.locale,
      populate: query.populate,
      depth: query.depth,
      extraConditions,
      orderByClause,
    }, tenantCtx?.tenant.id)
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
  })

  .get('/batch', {
    auth: true,
    query: t.Object({
      ids: t.String({ minLength: 1 }),
    }),
  }, async ({ db, query, set, tenantCtx }) => {
    if (!tenantCtx) {
      set.status = 400
      return createErrorEnvelope('TENANT_REQUIRED', 'Tenant context is required')
    }
    const ids = query.ids.split(',').filter(Boolean)
    if (ids.length === 0) {
      set.status = 400
      return createErrorEnvelope('VALIDATION_ERROR', 'At least one valid ID is required')
    }
    const result = await entriesService.findByIds(db, ids, tenantCtx.tenant.id)
    return toServiceResponse(set, result)
  })

  .post('/:entryId/duplicate', { auth: true }, async (ctx) => {
    const { db, params, user, set, tenantCtx, workerEnv, kv } = ctx
    if (!tenantCtx?.tenant) {
      set.status = 400
      return createErrorEnvelope('TENANT_REQUIRED', 'Tenant context is required')
    }
    const quotaDenied = await restQuotaDenied(ctx, tenantCtx, user?.id, 1)
    if (quotaDenied) return quotaDenied
    const result = await entriesService.duplicate(
      db,
      params.entryId,
      user?.id,
      tenantCtx?.tenant.id,
      { env: workerEnv, kv, deferredSource: ctx, userId: user?.id }
    )
    if (result.success) recordRestUsage(ctx, tenantCtx, 1)
    return toServiceResponse(set, result, { successStatus: 201 })
  })

  .get('/:entryId', {
    auth: true,
    query: t.Object({
      populate: t.Optional(t.String()),
      depth: t.Optional(t.String()),
      locale: t.Optional(t.String()),
    }),
  }, async ({ db, params, query, set, tenantCtx }) => {
    if (!tenantCtx?.tenant) {
      set.status = 400
      return createErrorEnvelope('TENANT_REQUIRED', 'Tenant context is required')
    }
    return toServiceResponse(
      set,
      await entriesService.findByIdWithLocaleAndPopulate(db, params.entryId, {
        locale: query.locale,
        populate: query.populate,
        depth: query.depth,
      }, tenantCtx?.tenant.id),
      { errorStatusMap: { NOT_FOUND: 200 }, defaultErrorStatus: 200 }
    )
  })

  .post('/', {
    auth: true,
    body: t.Object({
      collectionId: t.String({ minLength: 1 }),
      slug: t.Optional(t.String()),
      status: t.Optional(t.String()),
      data: t.Record(t.String(), t.Unknown()),
    }, { additionalProperties: false } ),
  }, async (ctx) => {
    const { db, body, user, set, tenantCtx, workerEnv, kv } = ctx
    if (!tenantCtx?.tenant) {
      set.status = 400
      return createErrorEnvelope('TENANT_REQUIRED', 'Tenant context is required')
    }
    const quotaDenied = await restQuotaDenied(ctx, tenantCtx, user?.id, 1)
    if (quotaDenied) return quotaDenied
    const result = await entriesService.create(db, body, user?.id, tenantCtx?.tenant.id, {
      env: workerEnv,
      kv,
      deferredSource: ctx,
      userId: user?.id,
    })
    if (result.success) recordRestUsage(ctx, tenantCtx, 1)
    return toServiceResponse(set, result, { successStatus: 201 })
  })

  .put('/:entryId', {
    auth: true,
    body: t.Object({
      slug: t.Optional(t.String()),
      status: t.Optional(t.String()),
      data: t.Optional(t.Record(t.String(), t.Unknown())),
      optimisticVersion: t.Optional(t.Integer({ minimum: 1 })),
    }, { additionalProperties: false, minProperties: 1 } ),
  }, async (ctx) => {
    const { db, params, body, user, set, tenantCtx, workerEnv, kv } = ctx
    if (!tenantCtx?.tenant) {
      set.status = 400
      return createErrorEnvelope('TENANT_REQUIRED', 'Tenant context is required')
    }
    // Wire optimistic concurrency through so simultaneous saves conflict
    // (VERSION_CONFLICT -> 409) instead of silently losing writes (MAIN parity).
    const { optimisticVersion, ...input } = body
    const quotaDenied = await restQuotaDenied(ctx, tenantCtx, user?.id, 0)
    if (quotaDenied) return quotaDenied
    const result = await entriesService.update(
      db,
      params.entryId,
      input,
      user?.id,
      optimisticVersion,
      tenantCtx?.tenant.id,
      { env: workerEnv, kv, deferredSource: ctx, userId: user?.id }
    )
    if (result.success && (result.data as { scheduleSuperseded?: boolean }).scheduleSuperseded) {
      const schedulerSyncRequired = await cancelDurableSchedule(
        { db, env: workerEnv as unknown as Env, tenantScope: tenantCtx?.tenant.id },
        params.entryId
      )
      if (schedulerSyncRequired) {
        ;(result.data as { schedulerSyncRequired?: boolean }).schedulerSyncRequired = true
      }
    }
    return toServiceResponse(set, result, {
      errorStatusMap: { VERSION_CONFLICT: 409, DUPLICATE_SLUG: 409 },
    })
  })

  .delete('/:entryId', { auth: true }, async (ctx) => {
    const { db, params, set, tenantCtx, workerEnv, kv, user } = ctx
    if (!tenantCtx?.tenant) {
      set.status = 400
      return createErrorEnvelope('TENANT_REQUIRED', 'Tenant context is required')
    }
    const quotaDenied = await restQuotaDenied(ctx, tenantCtx, user?.id, 0)
    if (quotaDenied) return quotaDenied
    const beforeResult = await entriesService.findById(db, params.entryId, tenantCtx?.tenant.id)
    const result = await entriesService.deleteById(db, params.entryId, tenantCtx?.tenant.id, {
      env: workerEnv,
      kv,
      deferredSource: ctx,
    })
    if (result.success && beforeResult.success) {
      recordRestUsage(ctx, tenantCtx, -1)
      const before = beforeResult.data
      if (
        before.status === 'scheduled' ||
        typeof before.publishAt === 'string' ||
        typeof before.unpublishAt === 'string'
      ) {
        const schedulerSyncRequired = await cancelDurableSchedule(
          { db, env: workerEnv as unknown as Env, tenantScope: tenantCtx?.tenant.id },
          params.entryId
        )
        if (schedulerSyncRequired) {
          ;(result.data as { schedulerSyncRequired?: boolean }).schedulerSyncRequired = true
        }
      }
    }
    return toServiceResponse(set, result, { defaultErrorStatus: 404 })
  })
