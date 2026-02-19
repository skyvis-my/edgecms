import { env } from 'cloudflare:workers'
import { Elysia, t } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import type { Env } from '@/env'
import { hasTenantContext, resolveTenantBindings } from '@/tenants/tenant-context'
import { executeGeneratedCommands, runAiWorkflow } from './ai.service'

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
      const requestPathname = new URL(elysiaCtx.request.url).pathname
      const workerEnv = env as unknown as Env
      const tenantCtx = hasTenantContext(elysiaCtx) ? elysiaCtx.tenant : undefined
      const { db, kv } = resolveTenantBindings(tenantCtx, workerEnv)

      try {
        const result = await executeGeneratedCommands({
          prompt: body.prompt,
          dryRun: body.dryRun,
          userId: user.id,
          db,
          kv,
          env: workerEnv,
          context: body.context,
          metadata: {
            tenantId: tenantCtx?.tenant.id,
            tenantSlug: tenantCtx?.tenant.slug,
            requestIntent: 'command_generation',
            routeClass: 'admin_ai',
          },
          hookContext: {
            requestId:
              (elysiaCtx as unknown as { requestId?: string }).requestId ?? crypto.randomUUID(),
            pathname: requestPathname,
            method: elysiaCtx.request.method,
          },
        })

        if (result.status === 'dry_run') {
          return {
            success: true as const,
            data: {
              commands: result.commands,
              explanation: result.explanation,
            },
          }
        }

        if (result.status === 'failed') {
          set.status = 500
          return {
            success: false as const,
            error: {
              code: 'EXECUTION_FAILED',
              message: 'One or more commands failed during execution',
            },
            data: {
              commands: result.commands,
              explanation: result.explanation,
              results: result.results ?? [],
            },
          }
        }

        return {
          success: true as const,
          data: {
            commands: result.commands,
            explanation: result.explanation,
            results: result.results ?? [],
          },
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Unknown error'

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
  .post(
    '/workflow',
    async (elysiaCtx) => {
      const { body, set } = elysiaCtx
      const requestPathname = new URL(elysiaCtx.request.url).pathname
      const workerEnv = env as unknown as Env
      const tenantCtx = hasTenantContext(elysiaCtx) ? elysiaCtx.tenant : undefined
      const { db } = resolveTenantBindings(tenantCtx, workerEnv)

      try {
        const result = await runAiWorkflow({
          workflow: body.workflow,
          prompt: body.prompt,
          context: body.context,
          db,
          env: workerEnv,
          metadata: {
            tenantId: tenantCtx?.tenant.id,
            tenantSlug: tenantCtx?.tenant.slug,
            requestIntent: `workflow:${body.workflow}`,
            routeClass: 'admin_ai_workflow',
          },
          hookContext: {
            requestId:
              (elysiaCtx as unknown as { requestId?: string }).requestId ?? crypto.randomUUID(),
            pathname: requestPathname,
            method: elysiaCtx.request.method,
          },
        })

        return {
          success: true as const,
          data: result,
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Unknown error'
        set.status = 400
        return {
          success: false as const,
          error: {
            code: 'AI_WORKFLOW_FAILED',
            message,
          },
        }
      }
    },
    {
      auth: true,
      body: t.Object({
        workflow: t.Union([
          t.Literal('bulk_update'),
          t.Literal('bulk_localization'),
          t.Literal('transaction_builder'),
        ]),
        prompt: t.String({ minLength: 1 }),
        context: t.Optional(
          t.Object({
            collectionSlug: t.Optional(t.String()),
            entryId: t.Optional(t.String()),
          })
        ),
      }),
    }
  )
