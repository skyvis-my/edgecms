import { Elysia, t } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import type { Env } from '@/env'
import { logger } from '@/observability/logger'
import type { CommandEnvelope, CommandResult } from '@edgecms/schemas/commands'
import { withTenantBindings } from '@/tenants/with-tenant-bindings'
import {
  isSuperAdminEmail,
  parseSuperAdminEmails,
  superAdminEmailSubject,
} from '@/auth/super-admin'
import { eventBus } from '@/webhooks/event-bus'
import { initWebhookProducer } from '@/webhooks/queue-producer'
import { type CommandContext, executeCommand } from './engine'
import { resolveRequestMembershipRole } from '@/tenants/tenant-context'
import type { WaitUntilContext } from './deferred-work'
import { getRequestPathname } from '@/shared/utils/request-url'
import { createErrorEnvelope } from '@/shared/utils/service-response'
import {
  IDEMPOTENCY_KEY_MAX_LENGTH,
  resolveIdempotencyKey,
} from '@/shared/utils/idempotency-key'

/**
 * Resolve the Cloudflare execution context from the Elysia request context.
 * Mirrors the assets controller `getDeferredWorkScheduler` pattern: Elysia
 * exposes `waitUntil` on the request context on Workers; absent in tests and
 * non-worker runtimes (engine falls back to detached execution).
 */
export function getCommandExecutionCtx(elysiaCtx: unknown): WaitUntilContext | undefined {
  const waitUntil = (elysiaCtx as { waitUntil?: unknown }).waitUntil
  if (typeof waitUntil !== 'function') return undefined
  const fn = waitUntil as (promise: Promise<unknown>) => void
  return { waitUntil: (promise) => fn.call(elysiaCtx, promise) }
}

/** Upper bound on the failed-tag ids echoed in the X-Cache-Purge-Failed-Tags header. */
export const CACHE_PURGE_FAILED_HEADER_TAG_LIMIT = 50

const COMMAND_ERROR_STATUS_MAP: Record<string, number> = {
  VERSION_CONFLICT: 409,
  NOT_FOUND: 404,
  BAD_REQUEST: 400,
  VALIDATION_ERROR: 400,
  INVALID_COMMAND_TYPE: 400,
  UNKNOWN_COMMAND: 400,
  INVALID_TRANSITION: 400,
  INVALID_STATUS_TRANSITION: 400,
  INVALID_PREVIEW_RECEIPT: 400,
  UNAUTHORIZED: 403,
  FORBIDDEN: 403,
}

export function initializeWebhookProducerIfNeeded(
  workerEnv: Env,
  bus: typeof eventBus
): void {
  if (!workerEnv.WEBHOOK_QUEUE) return
  try {
    initWebhookProducer(bus, workerEnv.DB, workerEnv.WEBHOOK_QUEUE)
  } catch (err) {
    logger.error('webhook_producer_init_failed', {
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

/**
 * ElysiaJS controller for the command engine.
 *
 * All CMS mutations go through this single endpoint, which validates
 * the command envelope and delegates execution to the command engine.
 *
 * Registered under `/api/admin/commands` in the main app.
 */
export const commandsController = new Elysia({ prefix: '/api/admin/commands', normalize: 'typebox' })
  .use(betterAuthPlugin)
  .use(withTenantBindings)

  /**
   * POST / — Execute a command through the command engine.
   *
   * This is the main entry point for all CMS mutations. Admin mutations
   * should prefer this endpoint over direct CRUD operations to ensure
   * proper versioning, audit logging, and command replay.
   *
   * Security: The authenticated user's ID overrides the actor.userId from
   * the request body to prevent impersonation, and actor.source is forced
   * to 'admin' server-side so callers cannot pose as internal sources.
   * The engine additionally enforces executor-side RBAC on the envelope.
   *
   * Error handling maps engine failures to HTTP status codes:
   * - VERSION_CONFLICT → 409
   * - NOT_FOUND → 404
   * - VALIDATION_ERROR, INVALID_COMMAND_TYPE → 400
   * - UNAUTHORIZED → 403
   * - Other errors → 500
   */
  .post('/', {
    auth: true,
    body: t.Object({
      type: t.Union([
        t.Literal('createEntry'),
        t.Literal('updateEntry'),
        t.Literal('deleteEntry'),
        t.Literal('bulkUpdate'),
        t.Literal('updateSingleton'),
        t.Literal('linkRelation'),
        t.Literal('unlinkRelation'),
        t.Literal('publishNow'),
        t.Literal('unpublishNow'),
        t.Literal('schedulePublish'),
        t.Literal('scheduleUnpublish'),
        t.Literal('cancelSchedule'),
        t.Literal('transaction'),
      ]),
      payload: t.Record(t.String(), t.Unknown()),
      // Legacy client metadata. Execution always uses the session user and
      // the admin source, regardless of the actor supplied by the client.
      actor: t.Object({
        userId: t.Optional(t.String({ minLength: 1 })),
      }),
      optimisticVersion: t.Optional(t.Integer({ minimum: 1 })),
      transactionId: t.Optional(t.String({ minLength: 1 })),
      dryRun: t.Optional(t.Boolean()),
      previewReceipt: t.Optional(t.String({ minLength: 1 })),
      idempotencyKey: t.Optional(
        t.String({ minLength: 1, maxLength: IDEMPOTENCY_KEY_MAX_LENGTH })
      ),
      timestamp: t.String(),
    }, { additionalProperties: false } ),
  }, async (elysiaCtx) => {
    const { body, user, set, db, kv, workerEnv, tenantCtx } = elysiaCtx
    const requestPathname = getRequestPathname(elysiaCtx.request)
    const syncChannel = tenantCtx?.tenant.id ?? 'global'
  
    // Header, then raw request, then body — and bounded, because the resolved
    // value becomes part of a `processed_commands` primary key.
    const resolvedKey = resolveIdempotencyKey(
      elysiaCtx,
      (body as { idempotencyKey?: string }).idempotencyKey
    )
    if (resolvedKey.error) {
      set.status = COMMAND_ERROR_STATUS_MAP.VALIDATION_ERROR
      return createErrorEnvelope('VALIDATION_ERROR', resolvedKey.error)
    }
    const idempotencyKey = resolvedKey.key
  
    // R2-D3 / R7-F2: resolve the email-allowlist grant with the SAME subject the
    // HTTP boundary uses (auth/api-security.plugin.ts:456, and the assets/users/
    // tenants/plugins/system/sync/webhooks/public controllers) —
    // `superAdminEmailSubject(user)`, which reads `email` and `emailVerified` off
    // one object so the address can never travel without its verification verdict.
    // Until R7 this call site passed the DEPRECATED string tombstone, which is
    // hard-wired to `false`, so an owner who exists only in SUPER_ADMIN_EMAILS
    // (persisted role viewer/null) passed api-security's `manage:all` and was then
    // denied by `authorizeCommandExecution` — the boundary and the engine did not
    // agree. This widens nothing the boundary had not already granted: it forwards
    // the same verified-allowlist decision, and an UNVERIFIED allowlisted address
    // still resolves to `false` inside the predicate (auth/super-admin.ts:83).
    const actorSuperAdminByEmail = isSuperAdminEmail(
      superAdminEmailSubject(user),
      parseSuperAdminEmails(workerEnv?.SUPER_ADMIN_EMAILS)
    )

    // Build command envelope — override actor.userId with authenticated user
    // for security, and force actor.source server-side ('admin'): callers
    // must not be able to impersonate internal sources to bypass the
    // executor-side RBAC gate in the engine.
    const envelope: CommandEnvelope = {
      type: body.type as CommandEnvelope['type'],
      payload: body.payload,
      actor: {
        userId: user.id,
        source: 'admin',
      },
      optimisticVersion: body.optimisticVersion,
      // transactionId is engine-internal (transaction sub-command receipt
      // exemption); never forward a caller-supplied value at the top level.
      transactionId: undefined,
      dryRun: body.dryRun,
      previewReceipt: body.previewReceipt,
      idempotencyKey: idempotencyKey || undefined,
      timestamp: body.timestamp,
    }
  
    // W4-02: thread the boundary-verified tenant membership role so the
    // engine agrees with the HTTP gate for tenant owner/editor personas
    // whose global role is the default 'viewer'.
    const actorTenantRole = await resolveRequestMembershipRole(
      db,
      elysiaCtx.request,
      user.id,
      tenantCtx
    )

    // Construct command context with KV namespace for cache invalidation
    const ctx: CommandContext = {
      db,
      actor: envelope.actor,
      actorSuperAdminByEmail,
      tenantScope: tenantCtx?.tenant.id,
      actorTenantId: tenantCtx?.tenant.id,
      actorTenantRole,
      kv,
      env: workerEnv,
      executionCtx: getCommandExecutionCtx(elysiaCtx),
      syncChannel,
      idempotencyKey: idempotencyKey || undefined,
      requestMeta: {
        requestId:
          (elysiaCtx as unknown as { requestId?: string }).requestId ?? crypto.randomUUID(),
        pathname: requestPathname,
        method: elysiaCtx.request.method,
      },
    }
  
    // Execute command through engine
    const result: CommandResult = await executeCommand(ctx, envelope)
  
    // Map result status to HTTP status code
    if (result.status === 'success') {
      // R9-rho purge headers, honest by construction:
      // - The engine sets `invalidatedCacheTags` only when the KV invalidation
      //   was attempted and completed with zero failed keys, so the certifying
      //   headers below now describe a purge that actually happened.
      // - Tags it could not confirm land in `cachePurgeFailedTags` and are
      //   announced through X-Cache-Purge-Failed[-Tags] instead: "purge failed"
      //   must never look like "purge done" (or like "nothing to purge").
      // - The status code stays 2xx either way: the mutation committed, and a
      //   500 here would falsely suggest the write itself failed.
      if (ctx.invalidatedCacheTags && ctx.invalidatedCacheTags.length > 0) {
        const purgeHeaderValue = ctx.invalidatedCacheTags.join(',')
        set.headers['Cache-Tag-Purge'] = purgeHeaderValue
        set.headers['X-Cache-Tag-Purge'] = purgeHeaderValue
        set.headers['CF-Cache-Purge'] = purgeHeaderValue
      }
      const failedPurgeTags = ctx.cachePurgeFailedTags ?? []
      if (failedPurgeTags.length > 0) {
        set.headers['X-Cache-Purge-Failed'] = String(failedPurgeTags.length)
        // Cap the id list (the exact count travels in X-Cache-Purge-Failed) so a
        // wide bulkUpdate tag set cannot blow the response header budget.
        set.headers['X-Cache-Purge-Failed-Tags'] = failedPurgeTags
          .slice(0, CACHE_PURGE_FAILED_HEADER_TAG_LIMIT)
          .join(',')
        logger.warn('command_cache_purge_unconfirmed', {
          failedCount: failedPurgeTags.length,
          commandType: result.type,
        })
      }
  
      // Special case: createEntry returns 201 Created
      if (result.type === 'createEntry') {
        set.status = 201
      } else {
        set.status = 200
      }
      return { success: true as const, data: result }
    }
  
    if (result.status === 'dry_run') {
      set.status = 200
      return { success: true as const, data: result }
    }
  
    // Error handling — map error codes to HTTP status
    if (result.error) {
      set.status = COMMAND_ERROR_STATUS_MAP[result.error.code] ?? 500
      return createErrorEnvelope(result.error.code, result.error.message)
    }
  
    // Fallback error for unexpected states
    set.status = 500
    return createErrorEnvelope('INTERNAL_ERROR', 'Command execution failed with unknown error')
  })
