import { env } from 'cloudflare:workers'
import { gt } from 'drizzle-orm'
import { Elysia, t } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import { executeCommand } from '@/commands/engine'
import { changeLog } from '@/database/schema'
import { entriesRepository } from '@/entries/entries.repository'
import type { Env } from '@/main'
import type { CommandEnvelope } from '@/shared/schemas/commands'
import { hasTenantContext, resolveTenantBindings } from '@/tenants/tenant-context'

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

      // Query changes > cursor, ordered by sequence ASC, limited
      const changes = await db
        .select()
        .from(changeLog)
        .where(gt(changeLog.sequence, cursor))
        .orderBy(changeLog.sequence)
        .limit(limit + 1) // Fetch one extra to check if there are more

      const hasMore = changes.length > limit
      const returnedChanges = hasMore ? changes.slice(0, limit) : changes

      // New cursor is the last sequence in the returned batch, or same cursor if empty
      const lastChange = returnedChanges[returnedChanges.length - 1]
      const newCursor = lastChange?.sequence ?? cursor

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

      // Execute each command and collect results
      const results = await Promise.all(
        commands.map(async (command, index) => {
          try {
            // Enrich command envelope with server-side actor and timestamp if not provided
            const enrichedCommand: CommandEnvelope = {
              type: command.type as CommandEnvelope['type'],
              payload: command.payload,
              actor: command.actor
                ? {
                    userId: command.actor.userId,
                    source: command.actor.source as 'admin' | 'ai' | 'sync',
                  }
                : { userId: user.id, source: 'sync' },
              timestamp: command.timestamp ?? new Date().toISOString(),
              optimisticVersion: command.optimisticVersion,
              dryRun: command.dryRun,
              transactionId: command.transactionId,
            }

            // Execute the command via the command engine
            const ctx = {
              db,
              actor: enrichedCommand.actor,
              kv,
            }

            const result = await executeCommand(ctx, enrichedCommand)

            // Check for conflicts based on result
            // If the command failed due to version mismatch, it will be in the error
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

              return {
                index,
                status: 'conflict' as const,
                error: result.error,
                serverState: latestEntry
                  ? {
                      entry: latestEntry,
                      version: latestEntry.version,
                      conflictingFields,
                    }
                  : undefined,
              }
            }

            if (result.status === 'success') {
              return {
                index,
                status: 'success' as const,
                data: result.data,
              }
            }

            return {
              index,
              status: 'failed' as const,
              error: result.error,
            }
          } catch (err) {
            return {
              index,
              status: 'failed' as const,
              error: {
                code: 'INTERNAL_ERROR',
                message: err instanceof Error ? err.message : 'Unknown error',
              },
            }
          }
        })
      )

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
