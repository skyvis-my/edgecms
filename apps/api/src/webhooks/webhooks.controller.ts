import { Elysia, t } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import {
  hasSuperAdminRole,
  isSuperAdminEmail,
  parseSuperAdminEmails,
  superAdminEmailSubject,
} from '@/auth/super-admin'
import type { Env } from '@/env'
import { withTenantBindings } from '@/tenants/with-tenant-bindings'
import { resolveWebhookDestinationPolicy } from './webhook-destination-policy'
import { redriveDeadDeliveries, type DeadLetterScope } from './dead-letter.repository'
import { webhooksService } from './webhooks.service'
import { WEBHOOK_MAX_DELIVERIES_PAGE } from './webhooks.repository'
import { createErrorEnvelope, toServiceResponse } from '@/shared/utils/service-response'

const MAX_WEBHOOK_RETRIES = 5

type SecretBearingWebhook = {
  secret?: string
} & Record<string, unknown>

function redactWebhookSecret<T extends SecretBearingWebhook>(webhook: T): Omit<T, 'secret'> {
  const { secret: _secret, ...safe } = webhook
  return safe
}

/** Admin role gate for operational webhook endpoints (dead-letter redrive). */
function isWebhookAdmin(
  user: { role?: unknown; email?: unknown } | undefined,
  workerEnv: Env
): boolean {
  if (!user) return false
  if (user.role === 'admin' || hasSuperAdminRole(user.role)) return true
  return isSuperAdminEmail(
    superAdminEmailSubject(user),
    parseSuperAdminEmails(workerEnv.SUPER_ADMIN_EMAILS)
  )
}

// The policy shape (including `denyWhenAllowlistUnset`) is owned by
// webhook-destination-policy.ts so the registration, queue-send and test-delivery
// paths cannot drift apart.

/**
 * ElysiaJS controller for webhook CRUD endpoints.
 *
 * All routes are protected with `{ auth: true }` and return responses
 * in the standard API envelope format.
 *
 * Registered under `/api/admin/webhooks` in the main app.
 */
export const webhooksController = new Elysia({ prefix: '/api/admin/webhooks' })
  .use(betterAuthPlugin)
  .use(withTenantBindings)

  /**
   * GET / — List all webhooks.
   */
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

  /**
   * POST / — Create a new webhook.
   */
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
  }, async ({ db, body, set, workerEnv, tenantCtx }) => {
    const result = await webhooksService.create(
      db,
      body,
      tenantCtx?.tenant.id,
      resolveWebhookDestinationPolicy(workerEnv)
    )
    return toServiceResponse(set, result, { successStatus: 201, defaultErrorStatus: 400 })
  })

  /**
   * POST /dead-letter/redrive — Re-enqueue exhausted webhook deliveries.
   * Admin-only operational endpoint: reads dead_deliveries rows, re-sends
   * them to the webhook queue, and deletes rows that were re-enqueued.
   *
   * Tenant contract (fail closed):
   * - On the tenant mount (/api/tenants/:tenantSlug/...), the redrive is
   *   ALWAYS scoped to that resolved tenant. A tenant-scoped principal can
   *   never trigger a cross-tenant redrive, and a global admin acting under
   *   a tenant mount only touches that tenant's rows.
   * - On the global mount (no tenant context), a cross-tenant redrive is an
   *   explicit { allTenants: true } system operation, allowed only for a
   *   genuinely global principal (global user-table role 'admin' / superadmin,
   *   or a configured super-admin email — the same GlobalAdminApi notion as
   *   src/auth/authorization.ts).
   * - The repository throws on a missing scope, so `undefined` can no longer
   *   be conflated with "no tenant filter".
   * - `limit` is clamped in the repository to 1..200 (default 50).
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
    if (!isWebhookAdmin(user as { role?: unknown; email?: unknown } | undefined, env)) {
      set.status = 403
      return createErrorEnvelope('FORBIDDEN', 'Admin role required to redrive dead deliveries')
    }
    if (!env.WEBHOOK_QUEUE) {
      set.status = 500
      return createErrorEnvelope('INTERNAL_ERROR', 'Webhook queue binding unavailable')
    }
    // Explicit scope: tenant mount ⇒ that tenant only; global mount ⇒ the
    // isWebhookAdmin gate above already proves a global principal, and even
    // then the all-tenant sweep must be stated explicitly (never implied by
    // a missing tenantId).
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

  /**
   * GET /signing — Return webhook signature header documentation.
   */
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

  /**
   * GET /:webhookId — Get a webhook by ID.
   */
  .get('/:webhookId', { auth: true }, async ({ db, params, tenantCtx }) => {
    const result = await webhooksService.findById(db, params.webhookId, tenantCtx?.tenant.id)
    if (!result.success) {
      return { success: false as const, error: result.error }
    }
    return { success: true as const, data: redactWebhookSecret(result.data) }
  })

  /**
   * PUT /:webhookId — Update a webhook by ID.
   */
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
  }, async ({ db, params, body, set, workerEnv, tenantCtx }) => {
    const result = await webhooksService.update(
      db,
      params.webhookId,
      body,
      tenantCtx?.tenant.id,
      resolveWebhookDestinationPolicy(workerEnv)
    )
    if (!result.success) {
      return toServiceResponse(set, result)
    }
    return { success: true as const, data: redactWebhookSecret(result.data) }
  })

  /**
   * DELETE /:webhookId — Delete a webhook by ID.
   */
  .delete('/:webhookId', { auth: true }, async ({ db, params, set, tenantCtx }) => {
    const result = await webhooksService.deleteById(
      db,
      params.webhookId,
      tenantCtx?.tenant.id
    )
    return toServiceResponse(set, result, { defaultErrorStatus: 404 })
  })

  /**
   * POST /:webhookId/test — Send a test delivery to the webhook.
   */
  .post('/:webhookId/test', { auth: true }, async ({ db, params, set, workerEnv, tenantCtx }) => {
    // The policy has to arrive from the request env: without it testDelivery only
    // gets the base SSRF block and a stored host can escape the configured
    // allowlist through the endpoint that exists precisely to reach it.
    const result = await webhooksService.testDelivery(
      db,
      params.webhookId,
      tenantCtx?.tenant.id,
      resolveWebhookDestinationPolicy(workerEnv)
    )
    return toServiceResponse(set, result, { defaultErrorStatus: 500 })
  })

  /**
   * GET /:webhookId/deliveries — List delivery logs for a webhook (paginated).
   */
  .get('/:webhookId/deliveries', {
    auth: true,
    query: t.Object({
      // The ceiling is the repository's own clamp, exported: declaring a larger
      // maximum than the read applies turns every request above it into a silent
      // truncation the client cannot detect.
      limit: t.Optional(t.Number({ minimum: 1, maximum: WEBHOOK_MAX_DELIVERIES_PAGE, default: 50 })),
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
