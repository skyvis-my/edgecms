import { Elysia, t } from 'elysia'
import { betterAuthPlugin } from '@/auth/auth.middleware'
import type { Env } from '@/env'
import { withTenantBindings } from '@/tenants/with-tenant-bindings'
import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'
import { getCommandExecutionCtx } from '@/commands/commands.controller'
import { aiImportService } from './imports.service'
import { createErrorEnvelope } from '@/shared/utils/service-response'
import { getRequestPathname } from '@/shared/utils/request-url'
import { parseOptionalPositiveInt } from '@/shared/utils/pagination'
import { resolveRequestMembershipRole } from '@/tenants/tenant-context'

export function isAiImportReviewEnabled(workerEnv: Env) {
  return workerEnv.ENABLE_AI_IMPORT_REVIEW === 'true'
}

export function aiImportReviewDisabled(set: { status?: unknown }) {
  set.status = 404
  return createErrorEnvelope('AI_IMPORT_REVIEW_DISABLED', 'AI import review is post-launch and disabled in this environment.',)
}

/**
 * Inbound size bound for source uploads.
 *
 * The sources route declares no body schema and reads the body itself
 * (`request.formData()` / `request.json()`), so Elysia has already buffered and
 * parsed it by the time the handler runs — the request lifecycle is the only place
 * an oversized body can be refused BEFORE it is read. Same arithmetic as the asset
 * upload gate (`assets.controller.ts:139-149`), which owns these helpers as module
 * locals rather than exports.
 */
const SOURCE_PATH_SUFFIX = '/sources'
/**
 * Request-side byte ceilings, restated instead of imported from `./imports.service`:
 * `src/tests/ai/ai.controller.test.ts:57` and `src/ai/ai.controller.dryrun.test.ts:35`
 * replace that module with a stub factory, and a named import the stub does not carry is a
 * module-link error rather than a mock. c1-inbound-bounds.test.ts pins these to the service
 * values so the pre-parse budget cannot drift from the payload checks.
 */
export const MAX_SOURCE_TEXT_BYTES = 100_000
export const MAX_SOURCE_FILE_BYTES = 5_000_000
/** Boundary/part-header bytes a multipart body carries on top of the file. */
const MULTIPART_ENVELOPE_HEADROOM_BYTES = 8 * 1024
/** JSON framing plus the UTF-8 worst case for a `TEXT_LIMIT`-character string. */
const JSON_TEXT_BUDGET_BYTES = MAX_SOURCE_TEXT_BYTES * 4 + 8 * 1024
const MULTIPART_BUDGET_BYTES = MAX_SOURCE_FILE_BYTES + MULTIPART_ENVELOPE_HEADROOM_BYTES

function declaredLength(request: Request): number | null {
  const raw = request.headers.get('content-length')
  if (raw === null) return null
  const declared = Number(raw)
  if (!Number.isFinite(declared) || declared < 0) return null
  return declared
}

/**
 * The service owns the byte-accurate ceiling checks (`imports.service.ts:363` and
 * `:403`); this maps only those two refusals to 413 so an oversized payload is not
 * reported as a malformed request. Every other thrown message stays a 400.
 */
function isPayloadTooLargeMessage(message: string): boolean {
  return message === 'Source text is too large' || message === 'File is too large'
}

/**
 * Fails closed on the declared size, and refuses a missing/invalid declared
 * length outright (411) — the same contract as the asset upload gate, whose
 * handler-side `file.size` / byte-length checks are mapped to 413 below.
 * Failing open on undeclared (chunked) bodies would let them buffer
 * unbounded before the post-parse checks ever run; streaming
 * (`duplex: 'half'`) clients must declare their length.
 */
export function rejectOversizedImportSourceRequest(ctx: {
  request: Request
  set: { status?: unknown }
}): ReturnType<typeof createErrorEnvelope> | void {
  if (ctx.request.method !== 'POST') return
  if (!getRequestPathname(ctx.request).endsWith(SOURCE_PATH_SUFFIX)) return
  const contentType = ctx.request.headers.get('content-type') ?? ''
  const isMultipart = contentType.includes('multipart/form-data')
  const budgetBytes = isMultipart ? MULTIPART_BUDGET_BYTES : JSON_TEXT_BUDGET_BYTES
  const declared = declaredLength(ctx.request)
  if (declared === null) {
    logger.warn('ai_import_source_length_required', {
      budgetBytes,
      stage: 'before_parse',
    })
    incrementMetric('ai_import_source_rejected_total', { reason: 'length_required' })
    ctx.set.status = 411
    return createErrorEnvelope('AI_IMPORT_LENGTH_REQUIRED', 'Import source requests must declare a Content-Length',)
  }
  if (declared <= budgetBytes) return
  logger.warn('ai_import_source_declared_size_rejected', {
    declaredBytes: declared,
    budgetBytes,
    stage: 'before_parse',
  })
  incrementMetric('ai_import_source_rejected_total', { reason: 'payload_too_large' })
  ctx.set.status = 413
  // Standard error envelope, same as every other route, so
  // the review UI surfaces the refusal message instead of an empty one.
  return createErrorEnvelope('AI_IMPORT_SOURCE_TOO_LARGE', `Import source body declares ${declared} bytes, over the ${budgetBytes} byte request budget`,)
}

/**
 * Controller for AI-assisted content import reviews, suggestion sets, and approval flows.
 */
export const aiImportsController = new Elysia()
  .use(betterAuthPlugin)
  .use(withTenantBindings)
  .onRequest(rejectOversizedImportSourceRequest)

  .post('/import-batches', {
    auth: true,
    body: t.Object({
      intent: t.String({ minLength: 1 }),
      targetCollectionSlug: t.Optional(t.String()),
      targetEntryId: t.Optional(t.String()),
      sourceLocale: t.Optional(t.String()),
      targetLocales: t.Optional(t.Array(t.String())),
    }, { additionalProperties: false } ),
  }, async ({ body, user, set, workerEnv, tenantCtx, db }) => {
    if (!isAiImportReviewEnabled(workerEnv)) return aiImportReviewDisabled(set)

    try {
      const batch = await aiImportService.createBatch(
        db,
        {
          intent: body.intent,
          targetCollectionSlug: body.targetCollectionSlug,
          targetEntryId: body.targetEntryId,
          sourceLocale: body.sourceLocale,
          targetLocales: body.targetLocales,
        },
        user.id,
        tenantCtx?.tenant.id
      )
      set.status = 201
      return { success: true as const, data: { batch } }
    } catch (err) {
      set.status = 400
      return createErrorEnvelope('AI_IMPORT_BATCH_FAILED', err instanceof Error ? err.message : 'Import batch creation failed',)
    }
  })

  .post('/import-batches/:batchId/sources', {
    auth: true,
    params: t.Object({ batchId: t.String({ minLength: 1 }) }),
  }, async (elysiaCtx) => {
    const { params, request, set, workerEnv, tenantCtx, db } = elysiaCtx
    if (!isAiImportReviewEnabled(workerEnv)) return aiImportReviewDisabled(set)

    try {
      const contentType = request.headers.get('content-type') ?? ''
      if (contentType.includes('multipart/form-data')) {
        let file: unknown = (elysiaCtx.body as { file?: unknown } | undefined)?.file
        if (!(file instanceof File)) {
          try {
            const form = await request.formData()
            file = form.get('file')
          } catch {
            // Body may already be parsed
          }
        }
        if (!(file instanceof File)) throw new Error('File is required')
        const source = await aiImportService.addSource(
          db,
          workerEnv,
          params.batchId,
          { kind: 'file', file },
          tenantCtx?.tenant.id
        )
        set.status = 201
        return { success: true as const, data: { source } }
      }

      let payload = elysiaCtx.body as
        | { kind?: 'text'; text?: string }
        | { kind?: 'asset'; existingAssetId?: string }
        | undefined
      if (!payload || typeof payload !== 'object') {
        try {
          payload = (await request.json()) as typeof payload
        } catch {
          // Body may already be parsed
        }
      }

      const safePayload = payload ?? {}
      const source =
        safePayload.kind === 'asset'
          ? await aiImportService.addSource(
              db,
              workerEnv,
              params.batchId,
              { kind: 'asset', existingAssetId: safePayload.existingAssetId ?? '' },
              tenantCtx?.tenant.id
            )
          : await aiImportService.addSource(
              db,
              workerEnv,
              params.batchId,
              {
                kind: 'text',
                text: 'text' in safePayload && typeof safePayload.text === 'string' ? safePayload.text : '',
              },
              tenantCtx?.tenant.id
            )
      set.status = 201
      return { success: true as const, data: { source } }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Import source upload failed'
      // The service checks the *byte* length before any lossy slicing, so an
      // over-ceiling body is a payload-size refusal, not a malformed request.
      const oversized = isPayloadTooLargeMessage(message)
      if (oversized) incrementMetric('ai_import_source_rejected_total', { reason: 'payload_too_large' })
      set.status = oversized ? 413 : 400
      return createErrorEnvelope(oversized ? 'AI_IMPORT_SOURCE_TOO_LARGE' : 'AI_IMPORT_SOURCE_FAILED', message,)
    }
  })

  .post('/import-batches/:batchId/analyze', {
    auth: true,
    params: t.Object({ batchId: t.String({ minLength: 1 }) }),
  }, async ({ params, set, workerEnv, tenantCtx, db }) => {
    if (!isAiImportReviewEnabled(workerEnv)) return aiImportReviewDisabled(set)
    try {
      const result = await aiImportService.analyze(db, params.batchId, tenantCtx?.tenant.id)
      return { success: true as const, data: result }
    } catch (err) {
      set.status = 400
      return createErrorEnvelope('AI_IMPORT_ANALYZE_FAILED', err instanceof Error ? err.message : 'Import analysis failed',)
    }
  })

  .get('/import-batches/:batchId', {
    auth: true,
    params: t.Object({ batchId: t.String({ minLength: 1 }) }),
    query: t.Object({
      page: t.Optional(t.String()),
      perPage: t.Optional(t.String()),
      status: t.Optional(t.String()),
    }),
  }, async ({ params, query, set, workerEnv, tenantCtx, db }) => {
    if (!isAiImportReviewEnabled(workerEnv)) return aiImportReviewDisabled(set)
    try {
      const detail = await aiImportService.getBatchDetail(db, params.batchId, tenantCtx?.tenant.id, {
        page: parseOptionalPositiveInt(query.page),
        perPage: parseOptionalPositiveInt(query.perPage),
        status: query.status,
      })
      return { success: true as const, data: detail }
    } catch (err) {
      set.status = 404
      return createErrorEnvelope('AI_IMPORT_BATCH_NOT_FOUND', err instanceof Error ? err.message : 'Import batch was not found',)
    }
  })

  .patch('/suggestions/:suggestionId', {
    auth: true,
    params: t.Object({ suggestionId: t.String({ minLength: 1 }) }),
    body: t.Object({
      status: t.Optional(t.Union([t.Literal('pending'), t.Literal('accepted'), t.Literal('rejected')])),
      editedValue: t.Optional(t.Unknown()),
    }, { additionalProperties: false, minProperties: 1 } ),
  }, async ({ params, body, set, workerEnv, tenantCtx, db }) => {
    if (!isAiImportReviewEnabled(workerEnv)) return aiImportReviewDisabled(set)
    try {
      const suggestion = await aiImportService.updateSuggestion(
        db,
        params.suggestionId,
        tenantCtx?.tenant.id,
        {
          status: body.status,
          editedValue: body.editedValue,
        }
      )
      return { success: true as const, data: { suggestion } }
    } catch (err) {
      set.status = 400
      return createErrorEnvelope('AI_IMPORT_SUGGESTION_FAILED', err instanceof Error ? err.message : 'Suggestion update failed',)
    }
  })

  .post('/suggestion-sets/:suggestionSetId/dry-run', {
    auth: true,
    params: t.Object({ suggestionSetId: t.String({ minLength: 1 }) }),
  }, async (elysiaCtx) => {
    const { params, user, set, request, workerEnv, tenantCtx, db, kv } = elysiaCtx
    const requestPathname = getRequestPathname(request)
    if (!isAiImportReviewEnabled(workerEnv)) return aiImportReviewDisabled(set)
    const actorTenantRole = await resolveRequestMembershipRole(db, request, user.id, tenantCtx)
    try {
      const result = await aiImportService.dryRunSuggestionSet(
        db,
        kv,
        params.suggestionSetId,
        user.id,
        tenantCtx?.tenant.id,
        {
          requestId: (elysiaCtx as unknown as { requestId?: string }).requestId ?? crypto.randomUUID(),
          pathname: requestPathname,
          method: request.method,
        },
        actorTenantRole
      )
      return { success: true as const, data: result }
    } catch (err) {
      set.status = 400
      return createErrorEnvelope('AI_IMPORT_DRY_RUN_FAILED', err instanceof Error ? err.message : 'Suggestion dry-run failed',)
    }
  })

  .post('/suggestion-sets/:suggestionSetId/apply', {
    auth: true,
    params: t.Object({ suggestionSetId: t.String({ minLength: 1 }) }),
    body: t.Object({ dryRunHash: t.String({ minLength: 1 }) }, { additionalProperties: false } ),
  }, async (elysiaCtx) => {
    const { params, body, user, set, request, workerEnv, tenantCtx, db, kv } = elysiaCtx
    const requestPathname = getRequestPathname(request)
    if (!isAiImportReviewEnabled(workerEnv)) return aiImportReviewDisabled(set)
    const actorTenantRole = await resolveRequestMembershipRole(db, request, user.id, tenantCtx)
    try {
      const result = await aiImportService.applySuggestionSet(
        db,
        kv,
        params.suggestionSetId,
        body.dryRunHash,
        user.id,
        tenantCtx?.tenant.id,
        {
          requestId: (elysiaCtx as unknown as { requestId?: string }).requestId ?? crypto.randomUUID(),
          pathname: requestPathname,
          method: request.method,
        },
        // Ticket 42: thread env + waitUntil so applied edits to published
        // rows reindex to Vectorize and deferred work stays anchored.
        { env: workerEnv, executionCtx: getCommandExecutionCtx(elysiaCtx) },
        actorTenantRole
      )
      return { success: true as const, data: result }
    } catch (err) {
      set.status = 400
      return createErrorEnvelope('AI_IMPORT_APPLY_FAILED', err instanceof Error ? err.message : 'Suggestion apply failed',)
    }
  })
