import { Elysia, t } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import { withTenantBindings } from '@/tenants/with-tenant-bindings'
import { AI_DISABLED_CODE, AI_DISABLED_MESSAGE, isTenantAiEnabled } from './ai-access'
import { executeGeneratedCommands, runAiWorkflow } from './ai.service'
import { MAX_AI_PROMPT_CHARS } from './prompt-limits'
import { aiImportsController } from './ai-imports.controller'
import { getRequestPathname } from '@/shared/utils/request-url'
import { createErrorEnvelope } from '@/shared/utils/service-response'
import { createAiHostHooks } from '@/host/ai-hooks'
import { getDeferredWorkScheduler } from '@/commands/deferred-work'
import { resolveRequestMembershipRole } from '@/tenants/tenant-context'
import { isSuperAdminEmail, parseSuperAdminEmails } from '@/auth/super-admin'
import { createCommandHostHooks, getCommandLimitError } from '@/host/command-hooks'
import { getHostRuntime } from '@/host/host-context'
import { respondLimitExceeded } from '@/host/limits'

export const aiController = new Elysia({ prefix: '/api/admin/ai' })
  .use(betterAuthPlugin)
  .use(withTenantBindings)
  .onBeforeHandle(async ({ tenantCtx, workerEnv, db, set }) => {
    if (await isTenantAiEnabled({ db, workerEnv, tenantId: tenantCtx?.tenant.id })) return
    set.status = 403
    return createErrorEnvelope(AI_DISABLED_CODE, AI_DISABLED_MESSAGE)
  })
  .use(aiImportsController)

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
  },
// fallow-ignore-next-line complexity
  async (elysiaCtx) => {
    const { body, user, set, workerEnv, tenantCtx, db, kv } = elysiaCtx
    const requestPathname = getRequestPathname(elysiaCtx.request)

    const prompt = body.prompt?.trim()
    const previewReceipt = body.previewReceipt?.trim()
    if (!prompt && !previewReceipt) {
      set.status = 400
      return createErrorEnvelope('INVALID_INPUT', 'Either prompt or previewReceipt is required')
    }

    if (!body.dryRun && !previewReceipt) {
      set.status = 400
      return createErrorEnvelope(
        'PREVIEW_RECEIPT_REQUIRED',
        'Execution of AI commands requires a previewReceipt from a prior dryRun'
      )
    }

    const runtime = getHostRuntime(elysiaCtx.request)
    const hostScope = { source: elysiaCtx, tenant: tenantCtx?.tenant, actorId: user.id }
    const aiHooks = createAiHostHooks(runtime, hostScope)
    if (!previewReceipt && aiHooks) {
      const exceeded = await aiHooks.checkQuota()
      if (exceeded) return respondLimitExceeded(set, exceeded)
    }

    try {
      const waitUntil = getDeferredWorkScheduler(elysiaCtx)
      const actorTenantRole = await resolveRequestMembershipRole(db, elysiaCtx.request, user.id, tenantCtx)
      const result = await executeGeneratedCommands({
        actorTenantId: tenantCtx?.tenant.id,
        actorTenantRole,
        executionCtx: waitUntil ? { waitUntil } : undefined,
        actorSuperAdminByEmail: isSuperAdminEmail(user.email, parseSuperAdminEmails(workerEnv?.SUPER_ADMIN_EMAILS), user.emailVerified === true),
        prompt: body.prompt,
        previewReceipt: body.previewReceipt,
        dryRun: body.dryRun,
        enforcePreviewReceipt: true,
        userId: user.id,
        db,
        kv,
        env: workerEnv,
        context: body.context,
        commandHooks: createCommandHostHooks(runtime, hostScope),
        metadata: {
          tenantId: tenantCtx?.tenant.id,
          tenantSlug: tenantCtx?.tenant.slug,
          requestIntent: 'command_generation',
          routeClass: 'admin_ai',
          onUsage: aiHooks?.onUsage,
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
        const limitFailure = (result.results ?? []).find((r) => getCommandLimitError(r))
        const limitError = limitFailure && getCommandLimitError(limitFailure)
        if (limitFailure?.error && limitError) {
          set.status = limitError.status
          return {
            ...createErrorEnvelope(
              limitFailure.error.code,
              limitFailure.error.message,
              limitError.details
            ),
            data: {
              commands: result.commands,
              explanation: result.explanation,
              results: result.results ?? [],
              previewReceipt: result.previewReceipt,
            },
          }
        }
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
    const { body, set, workerEnv, tenantCtx, db } = elysiaCtx
    const requestPathname = getRequestPathname(elysiaCtx.request)
    const aiHooks = createAiHostHooks(getHostRuntime(elysiaCtx.request), {
      source: elysiaCtx,
      tenant: tenantCtx?.tenant,
      actorId: (elysiaCtx as { user?: { id?: string } }).user?.id,
    })
    if (aiHooks) {
      const exceeded = await aiHooks.checkQuota()
      if (exceeded) return respondLimitExceeded(set, exceeded)
    }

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
          onUsage: aiHooks?.onUsage,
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
