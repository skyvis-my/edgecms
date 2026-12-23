import { Elysia, t } from 'elysia'
import type { Env } from '@/env'
import { isSuperAdminUser } from '@/auth/super-admin'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import { withTenantBindings } from '@/tenants/with-tenant-bindings'
import { resolveWebhookDestinationPolicy } from './webhook-destination-policy'
import { webhooksService } from './webhooks.service'
import { redriveDeadDeliveries, type DeadLetterScope } from './dead-letter.repository'
import { createErrorEnvelope, toServiceResponse } from '@/shared/utils/service-response'

// R6 P2 (MAIN parity): advertised ceiling must equal the consumer clamp
// (QUEUE_MAX_RETRIES=3); 4-5 were accepted then silently clamped.
const MAX_WEBHOOK_RETRIES = 3

type SecretBearingWebhook = {
  secret?: string
} & Record<string, unknown>

function redactWebhookSecret<T extends SecretBearingWebhook>(webhook: T): Omit<T, 'secret'> {
  const { secret: _secret, ...safe } = webhook
  return safe
}


/** Admin role gate for operational webhook endpoints (dead-letter redrive). */
function isWebhookAdmin(
  user: { role?: unknown; email?: string | null } | undefined,
  workerEnv: Env
): boolean {
  if (!user) return false
  if (user.role === 'admin') return true
  return isSuperAdminUser(user, workerEnv)
}

export const webhooksController = new Elysia({ prefix: '/api/admin/webhooks' })
  .use(betterAuthPlugin)
  .use(withTenantBindings)

  .get('/', { auth: true }, async ({ db, tenantCtx }) => {
    const result = await webhooksService.findAll(db, tenantCtx?.tenant.id)
    if (!result.success) {
      return { success: false as const, error: result.error }
    }
    return {
      success: true as const,
      data: result.data.map((webhook) => redactWebhookSecret(webhook)),
    }
  })

  .post('/', {
    auth: true,
    body: t.Object({
      url: t.String({ minLength: 1 }),
      events: t.Array(t.String()),
      headers: t.Optional(t.Record(t.String(), t.String(), { properties: {} })),
      enabled: t.Optional(t.Boolean()),
      retryMaxRetries: t.Optional(t.Integer({ minimum: 1, maximum: MAX_WEBHOOK_RETRIES })),
      retryBackoff: t.Optional(t.Union([t.Literal('exponential'), t.Literal('linear')])),
      retryTimeout: t.Optional(t.Integer({ minimum: 5, maximum: 120 })),
    }, { additionalProperties: false } ),
  }, async ({ db, body, set, workerEnv, tenantCtx, user }) => {
    const result = await webhooksService.create(
      db,
      body,
      tenantCtx?.tenant.id,
      resolveWebhookDestinationPolicy(workerEnv),
      { allowTenantLifecycleEvents: isSuperAdminUser(user, workerEnv) }
    )
    return toServiceResponse(set, result, { successStatus: 201, defaultErrorStatus: 400 })
  })

  /**
   * POST /dead-letter/redrive — Re-enqueue exhausted webhook deliveries.
   * Admin-only; tenant mount is always scoped to that tenant, global mount
   * requires explicit all-tenants operation by a global principal. MAIN parity.
   */
  .post('/dead-letter/redrive', {
    auth: true,
    body: t.Optional(
      t.Object({
        limit: t.Optional(t.Integer({ minimum: 1, maximum: 200 })),
      })
    ),
  }, async ({ body, set, user, workerEnv, tenantCtx }) => {
    const env = workerEnv as Env
    if (!isWebhookAdmin(user as { role?: unknown; email?: string | null } | undefined, env)) {
      set.status = 403
      return createErrorEnvelope('FORBIDDEN', 'Admin role required to redrive dead deliveries')
    }
    if (!env.WEBHOOK_QUEUE) {
      set.status = 500
      return createErrorEnvelope('INTERNAL_ERROR', 'Webhook queue binding unavailable')
    }
    const tenantId = tenantCtx?.tenant.id
    const scope: DeadLetterScope = tenantId !== undefined ? { tenantId } : { allTenants: true }
    try {
      const result = await redriveDeadDeliveries(env, {
        limit: body?.limit,
        scope,
      })
      return { success: true as const, data: result }
    } catch {
      set.status = 500
      return createErrorEnvelope('INTERNAL_ERROR', 'Dead-letter redrive failed')
    }
  })

  .get('/signing', { auth: true }, async () => {
    return {
      success: true as const,
      data: {
        algorithm: 'HMAC-SHA256',
        headers: ['x-edgecms-signature', 'x-webhook-signature'],
        format: 'sha256=<hex digest>',
        bodyEncoding: 'application/json',
      },
    }
  })

  .get('/:webhookId', { auth: true }, async ({ db, params, tenantCtx }) => {
    const result = await webhooksService.findById(db, params.webhookId, tenantCtx?.tenant.id)
    if (!result.success) {
      return { success: false as const, error: result.error }
    }
    return { success: true as const, data: redactWebhookSecret(result.data) }
  })

  .put('/:webhookId', {
    auth: true,
    body: t.Object({
      url: t.Optional(t.String({ minLength: 1 })),
      events: t.Optional(t.Array(t.String())),
      headers: t.Optional(t.Record(t.String(), t.String(), { properties: {} })),
      enabled: t.Optional(t.Boolean()),
      retryMaxRetries: t.Optional(t.Integer({ minimum: 1, maximum: MAX_WEBHOOK_RETRIES })),
      retryBackoff: t.Optional(t.Union([t.Literal('exponential'), t.Literal('linear')])),
      retryTimeout: t.Optional(t.Integer({ minimum: 5, maximum: 120 })),
    }, { additionalProperties: false, minProperties: 1 } ),
  }, async ({ db, params, body, set, workerEnv, tenantCtx, user }) => {
    const result = await webhooksService.update(
      db,
      params.webhookId,
      body,
      tenantCtx?.tenant.id,
      resolveWebhookDestinationPolicy(workerEnv),
      { allowTenantLifecycleEvents: isSuperAdminUser(user, workerEnv) }
    )
    if (!result.success) {
      return toServiceResponse(set, result)
    }
    return { success: true as const, data: redactWebhookSecret(result.data) }
  })

  .delete('/:webhookId', { auth: true }, async ({ db, params, set, tenantCtx }) => {
    const result = await webhooksService.deleteById(
      db,
      params.webhookId,
      tenantCtx?.tenant.id
    )
    return toServiceResponse(set, result, { defaultErrorStatus: 404 })
  })

  .post('/:webhookId/test', { auth: true }, async ({ db, params, set, tenantCtx, workerEnv }) => {
    // The policy has to arrive from the request env: without it testDelivery
    // only gets the base SSRF block and a stored host can escape the
    // configured allowlist through the endpoint that exists to reach it.
    const result = await webhooksService.testDelivery(
      db,
      params.webhookId,
      tenantCtx?.tenant.id,
      resolveWebhookDestinationPolicy(workerEnv)
    )
    return toServiceResponse(set, result, { defaultErrorStatus: 500 })
  })

  .get('/:webhookId/deliveries', {
    auth: true,
    query: t.Object({
      limit: t.Optional(t.Number({ minimum: 1, maximum: 200, default: 50 })),
      offset: t.Optional(t.Number({ minimum: 0, default: 0 })),
    }),
  }, async ({ db, params, query, tenantCtx }) => {
    const result = await webhooksService.getDeliveries(db, params.webhookId, tenantCtx?.tenant.id, {
      limit: query.limit !== undefined ? Number(query.limit) : undefined,
      offset: query.offset !== undefined ? Number(query.offset) : undefined,
    })
    if (!result.success) {
      return { success: false as const, error: result.error }
    }
    return { success: true as const, data: result.data }
  })
