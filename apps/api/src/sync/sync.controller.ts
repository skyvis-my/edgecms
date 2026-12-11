import { Elysia, t } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import {
  hasSuperAdminRole,
  isSuperAdminEmail,
  parseSuperAdminEmails,
  superAdminEmailSubject,
} from '@/auth/super-admin'
import { executeCommand } from '@/commands/engine'
import { getCommandExecutionCtx } from '@/commands/commands.controller'
import { resolveRequestMembershipRole } from '@/tenants/tenant-context'
import type { Env } from '@/env'
import { incrementMetric } from '@/observability/metrics'
import {
  executeSyncPushCommands,
  MAX_SYNC_PULL_LIMIT,
  normalizeSyncPullLimit,
  pullSyncChanges,
  type SyncPushInputCommand,
} from '@/sync/sync.service'
import { type SyncEvent, subscribeSyncEvents } from '@/sync/sync-events'
import { withTenantBindings } from '@/tenants/with-tenant-bindings'
import type { Database } from '@/database/db'
import { tenantsRepository } from '@/tenants/tenants.repository'
import { getRequestUrl } from '@/shared/utils/request-url'
import { createErrorEnvelope } from '@/shared/utils/service-response'
import {
  IDEMPOTENCY_KEY_MAX_LENGTH,
  resolveIdempotencyKey,
} from '@/shared/utils/idempotency-key'

/** Exported so tests pin the push cap against TRANSACTION_MAX_COMMANDS. */
export const MAX_PUSH_COMMANDS = 100
const SSE_HEARTBEAT_MS = 25000
const SSE_EVENT_FLUSH_MS = 50

/**
 * Bounds that must hold for the WHOLE batch before a single command runs.
 *
 * Lives at the boundary, next to the 400 envelope it produces, and not in
 * sync.service: `executeSyncPushCommands` is the service's public surface and
 * this is request validation.
 *
 * `transaction` is a first-class command on POST /api/admin/commands and the
 * engine caps its sub-list at TRANSACTION_MAX_COMMANDS = 100. This route runs
 * up to MAX_PUSH_COMMANDS = 100 commands sequentially, so accepting
 * `transaction` here multiplies the two caps into ~10,000 mutations (several D1
 * statements each) inside one Worker invocation: the wall-clock aborts the saga
 * mid-list and D1 cannot roll a torn prefix back (engine.ts:181-183). Rejecting
 * the type on this path is fail-closed and keeps one mutation unit per slot.
 */
function validateSyncPushBatch(
  commands: readonly SyncPushInputCommand[],
  maxCommands: number
): { message: string } | null {
  if (commands.length === 0) {
    return { message: 'Request body must contain a non-empty "commands" array' }
  }
  if (commands.length > maxCommands) {
    return { message: `Too many commands in one sync push. Max allowed: ${maxCommands}` }
  }
  const nested = commands.findIndex((command) => command?.type === 'transaction')
  if (nested >= 0) {
    return {
      message:
        `Command at index ${nested} uses type 'transaction', which is not accepted on the sync ` +
        `push path: ${maxCommands} pushed transactions x ${maxCommands} sub-commands each exceeds ` +
        `one Worker invocation. Send transactions to POST /api/admin/commands instead.`,
    }
  }
  return null
}

type SyncUserLike = {
  id: string
  role?: unknown
  email?: unknown
}

function isGlobalSyncAdmin(
  user: SyncUserLike,
  session: unknown,
  workerEnv: Env
): boolean {
  if (user.role === 'admin') return true
  if (hasSuperAdminRole(user.role)) return true
  if (hasSuperAdminRole((session as { role?: unknown } | undefined)?.role)) return true
  // `user.emailVerified` is now part of the decision; the old `typeof email ===
  // 'string'` guard is inside the predicate.
  return isSuperAdminEmail(
    superAdminEmailSubject(user),
    parseSuperAdminEmails(workerEnv.SUPER_ADMIN_EMAILS)
  )
}

async function resolveGlobalSyncSelector(params: {
  tenantSlug: string | undefined
  user: SyncUserLike
  session: unknown
  db: Database
  workerEnv: Env
}):
  Promise<
    | { ok: true; tenantScope?: string; includeAllTenants: boolean; syncChannel: string }
    | { ok: false; status: 403 | 404; code: 'FORBIDDEN' | 'NOT_FOUND'; message: string }
  > {
  const tenantSlug = params.tenantSlug?.trim()
  if (!tenantSlug) {
    return {
      ok: true,
      tenantScope: undefined,
      includeAllTenants: false,
      syncChannel: 'global',
    }
  }

  if (!isGlobalSyncAdmin(params.user, params.session, params.workerEnv)) {
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      message: 'Admin role required to select tenant scope on global sync routes',
    }
  }

  if (tenantSlug === '*') {
    return {
      ok: true,
      tenantScope: undefined,
      includeAllTenants: true,
      syncChannel: '*',
    }
  }

  const tenant = await tenantsRepository.findBySlug(params.db, tenantSlug)
  if (!tenant) {
    return {
      ok: false,
      status: 404,
      code: 'NOT_FOUND',
      message: `Tenant '${tenantSlug}' not found`,
    }
  }

  return {
    ok: true,
    tenantScope: tenant.id,
    includeAllTenants: false,
    syncChannel: tenant.id,
  }
}

/**
 * ElysiaJS controller for offline-first sync endpoints.
 *
 * Provides cursor-based sync protocol for pulling server changes and
 * pushing offline commands with conflict detection.
 *
 * All routes are protected with `{ auth: true }`.
 *
 * Registered under `/api/admin/sync` in the main app.
 */
export const syncController = new Elysia({ prefix: '/api/admin/sync' })
  .use(betterAuthPlugin)
  .use(withTenantBindings)

  /**
   * GET /pull — Pull changes since cursor.
   *
   * Clients use this endpoint to fetch incremental updates from the server.
   * The cursor is the last sequence number the client has seen.
   *
   * Query params:
   * - cursor: number (default 0) — Last sequence number client has
   * - limit: number (default 100, max 500) — Max changes to return
   *
   * Response:
   * - changes: Array of change log entries
   * - cursor: number — New cursor value (last sequence in results, or same if empty)
   * - hasMore: boolean — Whether there are more changes beyond this batch
   */
  .get('/pull', {
    auth: true,
    query: t.Object({
      cursor: t.Optional(t.Number({ minimum: 0 })),
      limit: t.Optional(t.Number({ minimum: 1, maximum: MAX_SYNC_PULL_LIMIT })),
      tenantSlug: t.Optional(t.String({ minLength: 1 })),
    }),
  }, async ({ db, query, set, user, session, workerEnv, tenantCtx }) => {
    const cursor = query.cursor !== undefined ? Number(query.cursor) : 0
    const limit = normalizeSyncPullLimit(query.limit !== undefined ? Number(query.limit) : undefined)
    let tenantScope = tenantCtx?.tenant.id
    let includeAllTenants = false
  
    if (!tenantCtx) {
      const scope = await resolveGlobalSyncSelector({
        tenantSlug: query.tenantSlug,
        user: user as SyncUserLike,
        session,
        db,
        workerEnv,
      })
      if (!scope.ok) {
        set.status = scope.status
        return createErrorEnvelope(scope.code, scope.message)
      }
      tenantScope = scope.tenantScope
      includeAllTenants = scope.includeAllTenants
    }
  
    const pullPayload = await pullSyncChanges({
      db,
      cursor,
      limit,
      tenantScope,
      includeAllTenants,
    })
  
    incrementMetric('sync_pull_total', {
      status: 'success',
      hasMore: pullPayload.hasMore ? 'true' : 'false',
    })
    return {
      success: true as const,
      data: pullPayload,
    }
  })

  /**
   * GET /stream — Subscribe to sync change notifications via SSE.
   *
   * Clients keep this connection open and trigger immediate pulls when
   * receiving `change` events, reducing pull latency and unnecessary polling.
   */
  .get('/stream', {
    auth: true,
  }, async (ctx) => {
    const { db, workerEnv, tenantCtx } = ctx
    let syncChannel = tenantCtx?.tenant.id ?? 'global'
  
    if (!tenantCtx) {
      const tenantSlug = getRequestUrl(ctx.request).searchParams.get('tenantSlug') ?? undefined
      const scope = await resolveGlobalSyncSelector({
        tenantSlug,
        user: ctx.user as SyncUserLike,
        session: (ctx as { session?: unknown }).session,
        db,
        workerEnv,
      })
      if (!scope.ok) {
        ctx.set.status = scope.status
        return createErrorEnvelope(scope.code, scope.message)
      }
      syncChannel = scope.syncChannel
    }
    const encoder = new TextEncoder()
    let closeStream = () => {}
  
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false
        const pendingEvents: SyncEvent[] = []
  
        const sendEvent = (eventName: string, payload: Record<string, unknown>) => {
          if (closed) return
          controller.enqueue(
            encoder.encode(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`)
          )
        }
  
        const flushPendingEvents = () => {
          while (!closed && pendingEvents.length > 0) {
            const event = pendingEvents.shift()
            if (!event) break
            sendEvent(event.type, event)
          }
        }
  
        const flush = setInterval(() => {
          flushPendingEvents()
        }, SSE_EVENT_FLUSH_MS)
  
        const heartbeat = setInterval(() => {
          if (closed) return
          flushPendingEvents()
          controller.enqueue(encoder.encode(': keep-alive\n\n'))
        }, SSE_HEARTBEAT_MS)
  
        const unsubscribe = subscribeSyncEvents((event) => {
          if (closed) return
          pendingEvents.push(event)
        }, syncChannel)
        const abortHandler = () => {
          cleanup()
        }
  
        const cleanup = () => {
          if (closed) return
          closed = true
          clearInterval(flush)
          clearInterval(heartbeat)
          unsubscribe()
          ctx.request.signal.removeEventListener('abort', abortHandler)
          try {
            controller.close()
          } catch {
            // Ignore close errors when stream is already closed/cancelled.
          }
        }
  
        closeStream = cleanup
        ctx.request.signal.addEventListener('abort', abortHandler)
  
        sendEvent('connected', {
          type: 'connected',
          timestamp: new Date().toISOString(),
        })
      },
      cancel() {
        closeStream()
      },
    })
  
    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      },
    })
  })

  /**
   * POST /push — Push offline commands.
   *
   * Clients use this endpoint to push commands that were queued offline.
   * The server executes each command and returns per-command results,
   * including conflict detection based on optimistic version numbers.
   *
   * Request body:
   * - commands: Array of command envelopes. `type: 'transaction'` is rejected
   *   for the whole batch (see validateSyncPushBatch): transactions belong on
   *   POST /api/admin/commands, and allowing them here would multiply the
   *   MAX_PUSH_COMMANDS and TRANSACTION_MAX_COMMANDS caps into ~10k mutations in
   *   one Worker invocation.
   *
   * Replay safety: a push carries its guard either as an `Idempotency-Key`
   * header (expanded to `<key>:<index>` per command) or as a per-command
   * `idempotencyKey` in the body. Both land in the same tenant-namespaced
   * `processed_commands` slot that POST /api/admin/commands uses, so a client
   * whose response was lost can re-send the identical batch and the engine
   * returns the stored outcome instead of applying it a second time. A client
   * that sends neither behaves exactly as before: no dedup, every push applies.
   *
   * Response:
   * - results: Array of per-command results with status:
   *   - 'success': Command executed successfully
   *   - 'conflict': Optimistic version mismatch (client is out of date)
   *   - 'failed': Command execution failed
   *   - 'dry_run': Preview only, nothing applied
   *   plus `replayed: true` when an earlier push already reached a terminal
   *   outcome for that key, so this push applied nothing.
   */
  .post('/push', {
    auth: true,
    body: t.Object({
      commands: t.Array(
        t.Object({
          type: t.String(),
          payload: t.Record(t.String(), t.Unknown()),
          actor: t.Optional(
            t.Object({
              userId: t.String(),
              source: t.String(),
            })
          ),
          timestamp: t.Optional(t.String()),
          optimisticVersion: t.Optional(t.Number()),
          dryRun: t.Optional(t.Boolean()),
          transactionId: t.Optional(t.String()),
          idempotencyKey: t.Optional(
            t.String({ minLength: 1, maxLength: IDEMPOTENCY_KEY_MAX_LENGTH })
          ),
        })
      ),
    }, { additionalProperties: false } ),
  }, async (elysiaCtx) => {
    const { body, user, set, db, kv, tenantCtx, workerEnv } = elysiaCtx
    const syncChannel = tenantCtx?.tenant.id ?? 'global'
    const { commands } = body

    // W4-02: resolve the boundary-verified membership role once for the
    // batch; the engine binds it to the effective tenantScope per command.
    const actorTenantRole = await resolveRequestMembershipRole(
      db,
      elysiaCtx.request,
      user.id,
      tenantCtx
    )

    // Batch-level guard, resolved in the same order as POST /api/admin/commands
    // (derived headers, then the raw request header). A per-command body key is
    // handled by the service and wins over this one, so both endpoints write the
    // same shape of `processed_commands` row.
    const resolvedBatchKey = resolveIdempotencyKey({
      headers: elysiaCtx.headers as Record<string, string | undefined>,
      request: elysiaCtx.request,
    })
    if (resolvedBatchKey.error) {
      set.status = 400
      return createErrorEnvelope('VALIDATION_ERROR', resolvedBatchKey.error)
    }
    const batchIdempotencyKey = resolvedBatchKey.key

    const batchError = validateSyncPushBatch(commands ?? [], MAX_PUSH_COMMANDS)
    if (batchError) {
      set.status = 400
      return createErrorEnvelope('VALIDATION_ERROR', batchError.message)
    }
  
    const results = await executeSyncPushCommands({
      commands,
      userId: user.id,
      db,
      kv,
      syncChannel,
      batchIdempotencyKey,
      // Thread env so CDN revalidation + webhook outbox relay run for
      // synced commands, and tenant scope for conflict-state reads.
      env: workerEnv,
      // Ticket 42: anchor deferred work (RAG index/teardown) to the request.
      executionCtx: getCommandExecutionCtx(elysiaCtx),
      tenantScope: tenantCtx?.tenant.id,
      actorTenantId: tenantCtx?.tenant.id,
      actorTenantRole,
      executeCommandFn: executeCommand,
    })
  
    incrementMetric('sync_push_total', {
      status: results.every((r) => r.status === 'success') ? 'success' : 'mixed',
      replayed: results.some((r) => r.replayed) ? 'true' : 'false',
    })
    return {
      success: true as const,
      data: { results },
    }
  })
