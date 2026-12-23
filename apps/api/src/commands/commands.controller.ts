import { Elysia, t } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import { logger } from '@/observability/logger'
import type { CommandEnvelope, CommandResult } from '@edgecms/schemas/commands'
import { isSuperAdminEmail, parseSuperAdminEmails } from '@/auth/super-admin'
import {
  resolveRequestMembershipRole,
  type TenantContext,
} from '@/tenants/tenant-context'
import { withTenantBindings } from '@/tenants/with-tenant-bindings'
import { eventBus } from '@/webhooks/event-bus'
import { initWebhookProducer } from '@/webhooks/queue-producer'
import { type CommandContext, executeCommand } from './engine'
import type { WaitUntilContext } from './deferred-work'
import { getRequestPathname } from '@/shared/utils/request-url'
import {
  IDEMPOTENCY_KEY_MAX_LENGTH,
  resolveIdempotencyKey,
} from '@/shared/utils/idempotency-key'
import { createErrorEnvelope } from '@/shared/utils/service-response'
import { createCommandHostHooks, getCommandLimitError } from '@/host/command-hooks'
import { getHostRuntime } from '@/host/host-context'

export function getCommandExecutionCtx(elysiaCtx: unknown): WaitUntilContext | undefined {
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
  IDEMPOTENCY_CONFLICT: 409,
  CONCURRENT_REQUEST: 409,
  TRANSACTION_FAILED: 400,
  BULK_UPDATE_FAILED: 400,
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

interface CommandRequestContext {
  body: {
    type: CommandEnvelope['type']
    payload: Record<string, unknown>
    actor: { userId: string; source: CommandEnvelope['actor']['source'] }
    optimisticVersion?: number
    transactionId?: string
    dryRun?: boolean
    previewReceipt?: string
    idempotencyKey?: string
    timestamp: string
  }
  request: Request
  headers: Record<string, string | undefined>
  set: { status?: unknown; headers: Record<string, string> }
  user: { id: string }
  db: Database
  kv: KVNamespace
  workerEnv: Env
  tenantCtx?: TenantContext
  requestId?: string
  waitUntil?: unknown
}


/**
 * R28 P2 (A10): on a receipt replay the parent is stamped source 'ai'
 * (receipts bind that shape), but client-sent transaction subs still
 * claim their staged channel ('admin'). The engine compares sub actors
 * BEFORE receipt verification, so the replay died FORBIDDEN. Fold sub
 * sources to 'ai' here (userIds untouched — a spoofed userId still
 * fails identity comparison and hash verification).
 */
function withReceiptTransactionSource(payload: Record<string, unknown>): Record<string, unknown> {
  if (!payload || typeof payload !== 'object') return payload
  const commands = (payload as { commands?: unknown }).commands
  if (!Array.isArray(commands)) return payload
  return {
    ...(payload as Record<string, unknown>),
    commands: commands.map((sub) => {
      if (!sub || typeof sub !== 'object') return sub
      const actor = (sub as { actor?: unknown }).actor
      if (!actor || typeof actor !== 'object') return sub
      return { ...sub, actor: { ...actor, source: 'ai' } }
    }),
  }
}

function buildCommandEnvelope(
  body: CommandRequestContext['body'],
  userId: string,
  idempotencyKey: string | undefined
): CommandEnvelope {
  return {
    type: body.type,
    payload:
      body.previewReceipt && body.type === 'transaction'
        ? withReceiptTransactionSource(body.payload)
        : body.payload,
    actor: {
      userId,
      // Ticket 49 (W6-08 P1/P2, MAIN/SAAS parity): the HTTP boundary forces
      // source 'admin'. A client-supplied source (including 'scheduler')
      // previously flowed into the engine untouched, letting any
      // authenticated caller pose as an internal source and bypass the
      // executor-role gate. The wire schema still accepts the field for
      // compatibility; its value is ignored. The one exception is a
      // previewReceipt replay: receipts bind actor.source='ai' in the
      // hash, so stamping 'admin' made every reviewed AI execution fail
      // verification (MAIN parity). Selecting 'ai' only with a receipt
      // adds no forgery surface — userId is still the session user, the
      // engine gates the 'ai' source, and the receipt gate rejects
      // actorless 'ai' execution without a valid receipt.
      source: body.previewReceipt ? 'ai' : 'admin',
    },
    optimisticVersion: body.optimisticVersion,
    // transactionId is engine-internal (transaction sub-command receipt
    // exemption); never forward a caller-supplied value at the top level
    // (MAIN parity).
    transactionId: undefined,
    dryRun: body.dryRun,
    previewReceipt: body.previewReceipt,
    idempotencyKey,
    timestamp: body.timestamp,
  }
}

function buildCommandContext(
  elysiaCtx: CommandRequestContext,
  actor: CommandEnvelope['actor'],
  idempotencyKey: string | undefined,
  actorTenantRole: string | undefined,
  actorSuperAdminByEmail: boolean
): CommandContext {
  const tenantId = elysiaCtx.tenantCtx?.tenant.id
  return {
    db: elysiaCtx.db,
    actor,
    actorSuperAdminByEmail,
    tenantScope: tenantId,
    // Ticket 49: thread the boundary-verified tenant membership role so the
    // engine agrees with the HTTP gate for tenant owner/editor personas
    // whose global role is the default 'viewer' (MAIN/SAAS parity). Without
    // this the engine bound no tenant role on this surface and denied them.
    actorTenantId: tenantId,
    actorTenantRole,
    kv: elysiaCtx.kv,
    env: elysiaCtx.workerEnv,
    executionCtx: getCommandExecutionCtx(elysiaCtx),
    syncChannel: tenantId ?? 'global',
    idempotencyKey,
    hostHooks: createCommandHostHooks(getHostRuntime(elysiaCtx.request), {
      source: elysiaCtx,
      tenant: elysiaCtx.tenantCtx?.tenant,
      actorId: actor.userId,
    }),
    requestMeta: {
      requestId: elysiaCtx.requestId ?? crypto.randomUUID(),
      pathname: getRequestPathname(elysiaCtx.request),
      method: elysiaCtx.request.method,
    },
  }
}

/** Upper bound on the failed-tag ids echoed in the X-Cache-Purge-Failed-Tags header. */
export const CACHE_PURGE_FAILED_HEADER_TAG_LIMIT = 50

function applyCacheTagPurgeHeaders(
  headers: CommandRequestContext['set']['headers'],
  status: CommandResult['status'],
  invalidatedCacheTags: string[] | undefined,
  failedCacheTags: string[] | undefined
): void {
  if (status !== 'success') return
  if (invalidatedCacheTags && invalidatedCacheTags.length > 0) {
    const purgeHeaderValue = invalidatedCacheTags.join(',')
    headers['Cache-Tag-Purge'] = purgeHeaderValue
    headers['X-Cache-Tag-Purge'] = purgeHeaderValue
    headers['CF-Cache-Purge'] = purgeHeaderValue
  }
  // Ticket 9 (MAIN parity): unconfirmed tags are announced as failures,
  // never silently dropped or certified.
  if (failedCacheTags && failedCacheTags.length > 0) {
    headers['X-Cache-Purge-Failed'] = String(failedCacheTags.length)
    headers['X-Cache-Purge-Failed-Tags'] = failedCacheTags
      .slice(0, CACHE_PURGE_FAILED_HEADER_TAG_LIMIT)
      .join(',')
  }
}

function buildCommandFailureResponse(result: CommandResult) {
  const limitError = getCommandLimitError(result)
  if (limitError && result.error) {
    return {
      status: limitError.status,
      body: createErrorEnvelope(result.error.code, result.error.message, limitError.details),
    }
  }

  if (result.error) {
    return {
      status: COMMAND_ERROR_STATUS_MAP[result.error.code] ?? 500,
      body: createErrorEnvelope(result.error.code, result.error.message),
    }
  }

  return {
    status: 500,
    body: createErrorEnvelope('INTERNAL_ERROR', 'Command execution failed with unknown error'),
  }
}

function buildCommandResponse(result: CommandResult) {
  if (result.status === 'success') {
    return {
      status: result.type === 'createEntry' ? 201 : 200,
      body: { success: true as const, data: result },
    }
  }

  if (result.status === 'dry_run') {
    return { status: 200, body: { success: true as const, data: result } }
  }

  return buildCommandFailureResponse(result)
}

async function handleCommandRequest(elysiaCtx: CommandRequestContext) {
  const { set } = elysiaCtx
  // R12 P2 (MAIN parity): an over-long key must fail loudly instead of being
  // dropped, which would leave the retry looking idempotent while executing
  // keyless and duplicating side effects.
  const resolvedKey = resolveIdempotencyKey(elysiaCtx, elysiaCtx.body.idempotencyKey)
  if (resolvedKey.error) {
    set.status = COMMAND_ERROR_STATUS_MAP.VALIDATION_ERROR
    return createErrorEnvelope('VALIDATION_ERROR', resolvedKey.error)
  }
  const idempotencyKey = resolvedKey.key
  const envelope = buildCommandEnvelope(elysiaCtx.body, elysiaCtx.user.id, idempotencyKey)
  const actorTenantRole = await resolveRequestMembershipRole(
    elysiaCtx.db,
    elysiaCtx.request,
    elysiaCtx.user.id,
    elysiaCtx.tenantCtx
  )
  const userRecord = elysiaCtx.user as unknown as {
    email?: string | null
    emailVerified?: boolean | null
  }
  const actorSuperAdminByEmail = isSuperAdminEmail(
    userRecord.email,
    parseSuperAdminEmails(elysiaCtx.workerEnv?.SUPER_ADMIN_EMAILS),
    userRecord.emailVerified
  )
  const ctx = buildCommandContext(
    elysiaCtx,
    envelope.actor,
    idempotencyKey,
    actorTenantRole,
    actorSuperAdminByEmail
  )

  const result: CommandResult = await executeCommand(ctx, envelope)

  applyCacheTagPurgeHeaders(set.headers, result.status, ctx.invalidatedCacheTags, ctx.cachePurgeFailedTags)

  const response = buildCommandResponse(result)
  set.status = response.status
  return response.body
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
        // R32 P1 (ADM-F1): userId optional (MAIN parity) — the admin builder
        // sends { source: 'admin' } and the server stamps from the session;
        // requiring it 422'd every online command POST from the admin UI.
        userId: t.Optional(t.String({ minLength: 1 })),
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
      idempotencyKey: t.Optional(
        t.String({ minLength: 1, maxLength: IDEMPOTENCY_KEY_MAX_LENGTH })
      ),
      timestamp: t.String(),
    }, { additionalProperties: false } ),
  }, (elysiaCtx) => handleCommandRequest(elysiaCtx as unknown as CommandRequestContext))
