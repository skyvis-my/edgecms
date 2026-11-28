import { Elysia, t } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import type { Env } from '@/env'
import { logger } from '@/observability/logger'
import type { CommandEnvelope, CommandResult } from '@edgecms/schemas/commands'
import { withTenantBindings } from '@/tenants/with-tenant-bindings'
import { eventBus } from '@/webhooks/event-bus'
import { initWebhookProducer } from '@/webhooks/queue-producer'
import { type CommandContext, executeCommand } from './engine'
import type { WaitUntilContext } from './deferred-work'
import { getRequestPathname } from '@/shared/utils/request-url'
import { createErrorEnvelope } from '@/shared/utils/service-response'
import { createCommandHostHooks, getCommandLimitError } from '@/host/command-hooks'
import { getHostRuntime } from '@/host/host-context'

function getCommandExecutionCtx(elysiaCtx: unknown): WaitUntilContext | undefined {
  const waitUntil = (elysiaCtx as { waitUntil?: unknown }).waitUntil
  if (typeof waitUntil !== 'function') return undefined
  const fn = waitUntil as (promise: Promise<unknown>) => void
  return { waitUntil: (promise) => fn.call(elysiaCtx, promise) }
}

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

export const commandsController = new Elysia({ prefix: '/api/admin/commands', normalize: 'typebox' })
  .use(betterAuthPlugin)
  .use(withTenantBindings)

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
      actor: t.Object({
        userId: t.String({ minLength: 1 }),
        source: t.Union([
          t.Literal('admin'),
          t.Literal('ai'),
          t.Literal('sync'),
          t.Literal('scheduler'),
        ]),
      }),
      optimisticVersion: t.Optional(t.Integer({ minimum: 1 })),
      transactionId: t.Optional(t.String({ minLength: 1 })),
      dryRun: t.Optional(t.Boolean()),
      previewReceipt: t.Optional(t.String({ minLength: 1 })),
      idempotencyKey: t.Optional(t.String({ minLength: 1 })),
      timestamp: t.String(),
    }),
  }, async (elysiaCtx) => {
    const { body, user, set, db, kv, workerEnv, tenantCtx } = elysiaCtx
    const requestPathname = getRequestPathname(elysiaCtx.request)
    const syncChannel = tenantCtx?.tenant.id ?? 'global'
  
    const idempotencyKey =
      (elysiaCtx.headers as Record<string, string | undefined>)['idempotency-key'] ||
      elysiaCtx.request.headers.get('idempotency-key') ||
      (body as { idempotencyKey?: string }).idempotencyKey
  
    const envelope: CommandEnvelope = {
      type: body.type as CommandEnvelope['type'],
      payload: body.payload,
      actor: {
        userId: user.id,
        source: body.actor.source as 'admin' | 'ai' | 'sync' | 'scheduler',
      },
      optimisticVersion: body.optimisticVersion,
      transactionId: body.transactionId,
      dryRun: body.dryRun,
      previewReceipt: body.previewReceipt,
      idempotencyKey: idempotencyKey || undefined,
      timestamp: body.timestamp,
    }
  
    const ctx: CommandContext = {
      db,
      actor: envelope.actor,
      tenantScope: tenantCtx?.tenant.id,
      kv,
      env: workerEnv,
      executionCtx: getCommandExecutionCtx(elysiaCtx),
      syncChannel,
      idempotencyKey: idempotencyKey || undefined,
      hostHooks: createCommandHostHooks(getHostRuntime(elysiaCtx.request), {
        source: elysiaCtx,
        tenant: tenantCtx?.tenant,
        actorId: user.id,
      }),
      requestMeta: {
        requestId:
          (elysiaCtx as unknown as { requestId?: string }).requestId ?? crypto.randomUUID(),
        pathname: requestPathname,
        method: elysiaCtx.request.method,
      },
    }
  
    const result: CommandResult = await executeCommand(ctx, envelope)
  
    if (result.status === 'success') {
      if (ctx.invalidatedCacheTags && ctx.invalidatedCacheTags.length > 0) {
        const purgeHeaderValue = ctx.invalidatedCacheTags.join(',')
        set.headers['Cache-Tag-Purge'] = purgeHeaderValue
        set.headers['X-Cache-Tag-Purge'] = purgeHeaderValue
        set.headers['CF-Cache-Purge'] = purgeHeaderValue
      }
  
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
  
    const limitError = getCommandLimitError(result)
    if (limitError && result.error) {
      set.status = limitError.status
      return createErrorEnvelope(result.error.code, result.error.message, limitError.details)
    }

    if (result.error) {
      set.status = COMMAND_ERROR_STATUS_MAP[result.error.code] ?? 500
      return createErrorEnvelope(result.error.code, result.error.message)
    }
  
    set.status = 500
    return createErrorEnvelope('INTERNAL_ERROR', 'Command execution failed with unknown error')
  })
