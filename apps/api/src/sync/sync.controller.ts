import { env } from 'cloudflare:workers'
import { and, eq, gt } from 'drizzle-orm'
import { Elysia, t } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import { executeCommand } from '@/commands/engine'
import { changeLog } from '@/database/schema'
import { entriesRepository } from '@/entries/entries.repository'
import type { Env } from '@/main'
import { incrementMetric } from '@/observability/metrics'
import type { CommandEnvelope } from '@/shared/schemas/commands'
import { subscribeSyncEvents } from '@/sync/sync-events'
import { hasTenantContext, resolveTenantBindings } from '@/tenants/tenant-context'

const MAX_PUSH_COMMANDS = 100
const SSE_HEARTBEAT_MS = 25000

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
  .get(
    '/pull',
    async (ctx) => {
      const workerEnv = env as unknown as Env
      const tenantCtx = hasTenantContext(ctx) ? ctx.tenant : undefined
      const { db } = resolveTenantBindings(tenantCtx, workerEnv)
      const { query } = ctx
      const cursor = query.cursor ?? 0
      const limit = Math.min(query.limit ?? 100, 500)
      const tenantScope = tenantCtx?.tenant.id

      // Query changes > cursor, ordered by sequence ASC, limited
      const changes = await db
        .select()
        .from(changeLog)
        .where(
          tenantScope
            ? and(gt(changeLog.sequence, cursor), eq(changeLog.tenantScope, tenantScope))
            : gt(changeLog.sequence, cursor)
        )
        .orderBy(changeLog.sequence)
        .limit(limit + 1) // Fetch one extra to check if there are more

      const hasMore = changes.length > limit
      const returnedChanges = hasMore ? changes.slice(0, limit) : changes

      // New cursor is the last sequence in the returned batch, or same cursor if empty
      const lastChange = returnedChanges[returnedChanges.length - 1]
      const newCursor = lastChange?.sequence ?? cursor

      incrementMetric('sync_pull_total', {
        status: 'success',
        hasMore: hasMore ? 'true' : 'false',
      })
      return {
        success: true as const,
        data: {
          changes: returnedChanges.map((c) => ({
            sequence: c.sequence,
            id: c.id,
            entityType: c.entityType,
            entityId: c.entityId,
            commandId: c.commandId,
            changeType: c.changeType,
            payload: c.payload,
            timestamp: c.timestamp,
          })),
          cursor: newCursor,
          hasMore,
        },
      }
    },
    {
      auth: true,
      query: t.Object({
        cursor: t.Optional(t.Number({ minimum: 0 })),
        limit: t.Optional(t.Number({ minimum: 1, maximum: 500 })),
      }),
    }
  )

  /**
   * GET /stream — Subscribe to sync change notifications via SSE.
   *
   * Clients keep this connection open and trigger immediate pulls when
   * receiving `change` events, reducing pull latency and unnecessary polling.
   */
  .get(
    '/stream',
    async (ctx) => {
      const tenantCtx = hasTenantContext(ctx) ? ctx.tenant : undefined
      const syncChannel = tenantCtx?.tenant.id ?? 'global'
      const encoder = new TextEncoder()
      let closeStream = () => {}

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          let closed = false

          const sendEvent = (eventName: string, payload: Record<string, unknown>) => {
            controller.enqueue(
              encoder.encode(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`)
            )
          }

          const heartbeat = setInterval(() => {
            if (closed) return
            controller.enqueue(encoder.encode(': keep-alive\n\n'))
          }, SSE_HEARTBEAT_MS)

          const unsubscribe = subscribeSyncEvents(
            (event) => sendEvent(event.type, event),
            syncChannel
          )
          const abortHandler = () => {
            cleanup()
          }

          const cleanup = () => {
            if (closed) return
            closed = true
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
    },
    {
      auth: true,
    }
  )

  /**
   * POST /push — Push offline commands.
   *
   * Clients use this endpoint to push commands that were queued offline.
   * The server executes each command and returns per-command results,
   * including conflict detection based on optimistic version numbers.
   *
   * Request body:
   * - commands: Array of command envelopes
   *
   * Response:
   * - results: Array of per-command results with status:
   *   - 'success': Command executed successfully
   *   - 'conflict': Optimistic version mismatch (client is out of date)
   *   - 'failed': Command execution failed
   */
  .post(
    '/push',
    async (elysiaCtx) => {
      const { body, user, set } = elysiaCtx
      const workerEnv = env as unknown as Env
      const tenantCtx = hasTenantContext(elysiaCtx) ? elysiaCtx.tenant : undefined
      const { db, kv } = resolveTenantBindings(tenantCtx, workerEnv)
      const syncChannel = tenantCtx?.tenant.id ?? 'global'
      const { commands } = body

      if (!commands || commands.length === 0) {
        set.status = 400
        return {
          success: false as const,
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Request body must contain a non-empty "commands" array',
          },
        }
      }

      if (commands.length > MAX_PUSH_COMMANDS) {
        set.status = 400
        return {
          success: false as const,
          error: {
            code: 'VALIDATION_ERROR',
            message: `Too many commands in one sync push. Max allowed: ${MAX_PUSH_COMMANDS}`,
          },
        }
      }

      // Execute each command and collect results
      const results: Array<{
        index: number
        status: 'success' | 'conflict' | 'failed'
        data?: Record<string, unknown>
        serverState?: Record<string, unknown>
        error?: { code?: string; message?: string }
      }> = []

      for (const [index, command] of commands.entries()) {
        try {
          // Always trust authenticated identity from session for sync pushes.
          const enrichedCommand: CommandEnvelope = {
            type: command.type as CommandEnvelope['type'],
            payload: command.payload,
            actor: { userId: user.id, source: 'sync' },
            timestamp: command.timestamp ?? new Date().toISOString(),
            optimisticVersion: command.optimisticVersion,
            dryRun: command.dryRun,
            transactionId: command.transactionId,
          }

          const ctx = {
            db,
            actor: enrichedCommand.actor,
            kv,
            syncChannel,
          }

          const result = await executeCommand(ctx, enrichedCommand)

          if (result.status === 'failed' && result.error?.code === 'VERSION_CONFLICT') {
            const entryId =
              typeof enrichedCommand.payload.entryId === 'string'
                ? enrichedCommand.payload.entryId
                : undefined
            const latestEntry = entryId ? await entriesRepository.findById(db, entryId) : undefined
            const conflictingFields =
              enrichedCommand.payload.data &&
              typeof enrichedCommand.payload.data === 'object' &&
              !Array.isArray(enrichedCommand.payload.data)
                ? Object.keys(enrichedCommand.payload.data as Record<string, unknown>)
                : []

            results.push({
              index,
              status: 'conflict',
              error: result.error,
              serverState: latestEntry
                ? {
                    entry: latestEntry,
                    version: latestEntry.version,
                    conflictingFields,
                  }
                : undefined,
            })
            continue
          }

          if (result.status === 'success') {
            results.push({
              index,
              status: 'success',
              data: result.data,
            })
            continue
          }

          results.push({
            index,
            status: 'failed',
            error: result.error,
          })
        } catch (err) {
          results.push({
            index,
            status: 'failed',
            error: {
              code: 'INTERNAL_ERROR',
              message: err instanceof Error ? err.message : 'Unknown error',
            },
          })
        }
      }

      incrementMetric('sync_push_total', {
        status: results.every((r) => r.status === 'success') ? 'success' : 'mixed',
      })
      return {
        success: true as const,
        data: { results },
      }
    },
    {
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
          })
        ),
      }),
    }
  )
