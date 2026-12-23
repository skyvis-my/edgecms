import { Elysia, t } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import { hasSuperAdminRole, isSuperAdminEmail, parseSuperAdminEmails } from '@/auth/super-admin'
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
} from '@/sync/sync.service'
import { type SyncEvent, subscribeSyncEvents } from '@/sync/sync-events'
import { withTenantBindings } from '@/tenants/with-tenant-bindings'
import type { Database } from '@/database/db'
import { tenantsRepository } from '@/tenants/tenants.repository'
import { getRequestUrl } from '@/shared/utils/request-url'
import { createErrorEnvelope } from '@/shared/utils/service-response'
import { resolveIdempotencyKey } from '@/shared/utils/idempotency-key'

const MAX_PUSH_COMMANDS = 100
const SSE_HEARTBEAT_MS = 25000
const SSE_EVENT_FLUSH_MS = 50

type SyncUserLike = {
  id: string
  role?: unknown
  email?: unknown
  emailVerified?: boolean | null
}

function isGlobalSyncAdmin(
  user: SyncUserLike,
  session: unknown,
  workerEnv: Env
): boolean {
  if (user.role === 'admin') return true
  if (hasSuperAdminRole(user.role)) return true
  if (hasSuperAdminRole((session as { role?: unknown } | undefined)?.role)) return true
  return (
    typeof user.email === 'string' &&
    isSuperAdminEmail(
      user.email,
      parseSuperAdminEmails(workerEnv.SUPER_ADMIN_EMAILS),
      user.emailVerified
    )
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

export const syncController = new Elysia({ prefix: '/api/admin/sync' })
  .use(betterAuthPlugin)
  .use(withTenantBindings)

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

  .post('/push', {
    auth: true,
    body: t.Object({
      commands: t.Array(
        t.Object({
          type: t.String(),
          payload: t.Record(t.String(), t.Unknown()),
          actor: t.Optional(
            t.Object({
              // R31 P1 (Admin-F1): userId optional — the admin builder sends
              // { source: 'admin' } and the server stamps identity from the
              // session; requiring userId 422-wedged every offline push.
              userId: t.Optional(t.String()),
              source: t.String(),
            })
          ),
          timestamp: t.Optional(t.String()),
          optimisticVersion: t.Optional(t.Integer({ minimum: 1 })),
          dryRun: t.Optional(t.Boolean()),
          transactionId: t.Optional(t.String()),
          previewReceipt: t.Optional(t.String()),
          // Client-owned replay guard (ticket 40): mirrors
          // `commandEnvelope.idempotencyKey` so push and POST /api/admin/commands
          // write the same shape of row into `processed_commands`. Bounded:
          // client keys are `sync:<16hex>:<16hex>`.
          idempotencyKey: t.Optional(t.String({ minLength: 1, maxLength: 256 })),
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
  
    if (!commands || commands.length === 0) {
      set.status = 400
      return createErrorEnvelope(
        'VALIDATION_ERROR',
        'Request body must contain a non-empty "commands" array'
      )
    }

    if (commands.length > MAX_PUSH_COMMANDS) {
      set.status = 400
      return createErrorEnvelope(
        'VALIDATION_ERROR',
        `Too many commands in one sync push. Max allowed: ${MAX_PUSH_COMMANDS}`
      )
    }

    // R10 P2-14 (MAIN parity): nested transactions multiply caps
    // (100 push x 100 subs) and abort mid-saga. Reject on this path.
    const nestedTxIndex = commands.findIndex(
      (command) => (command as { type?: unknown })?.type === 'transaction'
    )
    if (nestedTxIndex >= 0) {
      set.status = 400
      return createErrorEnvelope(
        'VALIDATION_ERROR',
        `Command at index ${nestedTxIndex} uses type 'transaction', which is not accepted on the sync push path. Send transactions to POST /api/admin/commands instead.`
      )
    }
  
    // R19 P2-24 (MAIN parity): batch-level Idempotency-Key header,
    // expanded per command by the service; a per-command body key wins.
    const resolvedBatchKey = resolveIdempotencyKey({
      headers: elysiaCtx.headers as Record<string, string | undefined>,
      request: elysiaCtx.request,
    })
    if (resolvedBatchKey.error) {
      set.status = 400
      return createErrorEnvelope('VALIDATION_ERROR', resolvedBatchKey.error)
    }
    const batchIdempotencyKey = resolvedBatchKey.key

    const results = await executeSyncPushCommands({
      commands,
      userId: user.id,
      db,
      kv,
      syncChannel,
      batchIdempotencyKey,
      actorTenantId: tenantCtx?.tenant.id,
      actorTenantRole,
      executeCommandFn: executeCommand,
      env: workerEnv,
      executionCtx: getCommandExecutionCtx(elysiaCtx),
    })
  
    incrementMetric('sync_push_total', {
      status: results.every((r) => r.status === 'success') ? 'success' : 'mixed',
    })
    return {
      success: true as const,
      data: { results },
    }
  })
