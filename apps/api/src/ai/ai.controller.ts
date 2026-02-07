import { env } from 'cloudflare:workers'
import { Elysia, t } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import { type CommandContext, executeCommand } from '@/commands/engine'
import type { Env } from '@/main'
import { incrementMetric } from '@/observability/metrics'
import type { CommandEnvelope, CommandResult } from '@/shared/schemas/commands'
import { hasTenantContext, resolveTenantBindings } from '@/tenants/tenant-context'
import { generateCommands } from './ai.service'

/**
 * AI Controller
 *
 * Provides API endpoints for AI-powered command generation.
 * Converts natural language input into structured commands that can be
 * previewed (dry-run) or executed immediately.
 *
 * Routes:
 *   POST /api/admin/ai/command — Generate and optionally execute commands from natural language
 *
 * Security: All routes are auth-protected. The authenticated user's ID is used
 * for the actor.userId in generated commands.
 */
export const aiController = new Elysia({ prefix: '/api/admin/ai' })
  .use(betterAuthPlugin)

  /**
   * POST /command — Generate commands from natural language.
   *
   * Accepts a natural language prompt and optional context (collection/entry),
   * uses AI to generate structured commands, and either returns them for preview
   * (dryRun: true) or executes them immediately (dryRun: false).
   *
   * Request body:
   *   - prompt: Natural language input (e.g., "create a blog post about AI")
   *   - context: Optional collection slug or entry ID for context
   *   - dryRun: If true, return commands without executing (default: false)
   *
   * Response:
   *   - commands: Array of generated command envelopes
   *   - explanation: Natural language explanation of what the AI will do
   *   - results: Array of execution results (only if dryRun is false)
   *
   * Error handling:
   *   - 400 Bad Request: Invalid input or AI generation failure
   *   - 500 Internal Server Error: Command execution failure
   */
  .post(
    '/command',
    async (elysiaCtx) => {
      const { body, user, set } = elysiaCtx
      const workerEnv = env as unknown as Env
      const tenantCtx = hasTenantContext(elysiaCtx) ? elysiaCtx.tenant : undefined
      const { db, kv } = resolveTenantBindings(tenantCtx, workerEnv)

      try {
        // Generate commands from natural language
        const { commands, explanation } = await generateCommands({
          prompt: body.prompt,
          context: body.context,
          env: workerEnv,
          db,
        })

        // Enrich command envelopes with authenticated user ID
        const enrichedCommands: CommandEnvelope[] = commands.map((cmd) => ({
          ...cmd,
          actor: {
            ...cmd.actor,
            userId: user.id,
          },
        }))

        // If dry-run mode, return commands without executing
        if (body.dryRun) {
          incrementMetric('ai_command_runs_total', { status: 'dry_run' })
          return {
            success: true as const,
            data: {
              commands: enrichedCommands,
              explanation,
            },
          }
        }

        // Execute commands through the command engine
        const ctx: CommandContext = {
          db,
          actor: { userId: user.id, source: 'ai' },
          kv,
        }

        const results: CommandResult[] = []
        for (const envelope of enrichedCommands) {
          const result = await executeCommand(ctx, envelope)
          results.push(result)

          // Stop execution on first failure
          if (result.status === 'failed') {
            break
          }
        }

        // Check if any commands failed
        const hasFailures = results.some((r) => r.status === 'failed')
        if (hasFailures) {
          incrementMetric('ai_command_runs_total', { status: 'failed' })
          set.status = 500
          return {
            success: false as const,
            error: {
              code: 'EXECUTION_FAILED',
              message: 'One or more commands failed during execution',
            },
            data: {
              commands: enrichedCommands,
              explanation,
              results,
            },
          }
        }

        incrementMetric('ai_command_runs_total', { status: 'success' })
        return {
          success: true as const,
          data: {
            commands: enrichedCommands,
            explanation,
            results,
          },
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Unknown error'
        incrementMetric('ai_command_runs_total', { status: 'failed' })

        set.status = 400
        return {
          success: false as const,
          error: {
            code: 'AI_GENERATION_FAILED',
            message,
          },
        }
      }
    },
    {
      auth: true,
      body: t.Object({
        prompt: t.String({ minLength: 1 }),
        context: t.Optional(
          t.Object({
            collectionSlug: t.Optional(t.String()),
            entryId: t.Optional(t.String()),
          })
        ),
        dryRun: t.Optional(t.Boolean()),
      }),
    }
  )
