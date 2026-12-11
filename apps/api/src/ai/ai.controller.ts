import { Elysia, t } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import { withTenantBindings } from '@/tenants/with-tenant-bindings'
import { getCommandExecutionCtx } from '@/commands/commands.controller'
import { executeGeneratedCommands, runAiWorkflow } from './ai.service'
import { MAX_AI_PROMPT_CHARS } from './prompt-limits'
import { aiImportsController, isAiImportReviewEnabled, aiImportReviewDisabled } from './ai-imports.controller'
import { getRequestPathname } from '@/shared/utils/request-url'
import { createErrorEnvelope } from '@/shared/utils/service-response'
import { resolveRequestMembershipRole } from '@/tenants/tenant-context'

export { isAiImportReviewEnabled, aiImportReviewDisabled }

/**
 * AI Controller
 *
 * Provides API endpoints for AI-powered command generation and multi-step workflows.
 * Mounts AI content import review routes from aiImportsController.
 *
 * Routes:
 *   POST /api/admin/ai/command — Generate and optionally execute commands from natural language
 *   POST /api/admin/ai/workflow — Execute multi-step AI workflows (bulk update, translation, transaction)
 *   POST /api/admin/ai/import-batches — Create and manage AI import review batches
 *   ... (see aiImportsController)
 *
 * Security: All routes are auth-protected. The authenticated user's ID is used
 * for the actor.userId in generated commands.
 */
export const aiController = new Elysia({ prefix: '/api/admin/ai' })
  .use(betterAuthPlugin)
  .use(withTenantBindings)
  .use(aiImportsController)

  /**
   * POST /command — Generate commands from natural language.
   *
   * Accepts a natural language prompt and optional context (collection/entry),
   * uses AI to generate structured commands, and returns them for preview
   * (dryRun: true — the default when omitted). Execution requires an explicit
   * dryRun:false; reviewed commands execute via their previewReceipt.
   */
  .post('/command', {
    auth: true,
    body: t.Object({
      prompt: t.Optional(t.String({ minLength: 1, maxLength: MAX_AI_PROMPT_CHARS })),
      previewReceipt: t.Optional(t.String()),
      context: t.Optional(
        t.Object({
          collectionSlug: t.Optional(t.String()),
          entryId: t.Optional(t.String()),
        })
      ),
      dryRun: t.Optional(t.Boolean()),
    }, { additionalProperties: false } ),
  }, async (elysiaCtx) => {
    const { body, user, set, workerEnv, tenantCtx, db, kv } = elysiaCtx
    const requestPathname = getRequestPathname(elysiaCtx.request)

    const prompt = body.prompt?.trim()
    const previewReceipt = body.previewReceipt?.trim()
    if (!prompt && !previewReceipt) {
      set.status = 400
      return createErrorEnvelope('INVALID_INPUT', 'Either prompt or previewReceipt is required')
    }

    // Thread the boundary-verified tenant membership role so the engine
    // agrees with the HTTP gate for tenant owner/editor personas whose
    // global role is the default 'viewer' (t14 producer parity).
    const actorTenantRole = await resolveRequestMembershipRole(db, elysiaCtx.request, user.id, tenantCtx)

    try {
      const result = await executeGeneratedCommands({
        prompt: body.prompt,
        previewReceipt: body.previewReceipt,
        // Fail-safe default: omitting dryRun previews instead of executing.
        // Execution requires an explicit dryRun:false (plus a valid receipt
        // for the reviewed commands).
        dryRun: body.dryRun ?? true,
        userId: user.id,
        db,
        kv,
        env: workerEnv,
        executionCtx: getCommandExecutionCtx(elysiaCtx),
        context: body.context,
        metadata: {
          tenantId: tenantCtx?.tenant.id,
          actorTenantRole,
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
            previewReceipt: result.previewReceipt,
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
            previewReceipt: result.previewReceipt,
          },
        }
      }

      return {
        success: true as const,
        data: {
          commands: result.commands,
          explanation: result.explanation,
          results: result.results ?? [],
          previewReceipt: result.previewReceipt,
        },
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error'

      set.status = 400
      return createErrorEnvelope('AI_GENERATION_FAILED', message)
    }
  })

  /**
   * POST /workflow — Execute multi-step AI workflows.
   */
  .post('/workflow', {
    auth: true,
    body: t.Object({
      workflow: t.Union([
        t.Literal('bulk_update'),
        t.Literal('bulk_localization'),
        t.Literal('transaction_builder'),
      ]),
      // 2,000 chars of headroom: workflow templates embed this prompt, and
      // the built prompt must stay under the service cap (prompt-limits.ts).
      prompt: t.String({ minLength: 1, maxLength: MAX_AI_PROMPT_CHARS - 2_000 }),
      context: t.Optional(
        t.Object({
          collectionSlug: t.Optional(t.String()),
          entryId: t.Optional(t.String()),
        })
      ),
    }, { additionalProperties: false } ),
  }, async (elysiaCtx) => {
    const { body, user, set, workerEnv, tenantCtx, db } = elysiaCtx
    const requestPathname = getRequestPathname(elysiaCtx.request)

    const actorTenantRole = await resolveRequestMembershipRole(db, elysiaCtx.request, user.id, tenantCtx)

    try {
      const result = await runAiWorkflow({
        workflow: body.workflow,
        prompt: body.prompt,
        context: body.context,
        db,
        env: workerEnv,
        metadata: {
          tenantId: tenantCtx?.tenant.id,
          actorTenantRole,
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
      return createErrorEnvelope('AI_WORKFLOW_FAILED', message)
    }
  })
