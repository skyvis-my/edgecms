import { extractCacheTagsFromCommand, invalidateByTags } from '@/cache/invalidation.service'
import { cdnPurgeService } from '@/cache/cdn-purge.service'
import { logger } from '@/observability/logger'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import type { EntryRow } from '@/entries/entries.repository'
import { incrementMetric } from '@/observability/metrics'
import type { PluginHookContext } from '@/plugins/plugin-hooks'
import { pluginRegistry } from '@/plugins/plugin-registry'
import type { CommandEnvelope, CommandResult } from '@edgecms/schemas/commands'
import { publishSyncEvent } from '@/sync/sync-events'
import { type EventType, eventBus } from '@/webhooks/event-bus'
import {
  outboxInsertValues,
  outboxRepository,
  type OutboxEntry,
} from '@/webhooks/outbox.repository'
import { relayOutbox } from '@/webhooks/outbox-relay'
import { recordCommandAuditEvent } from '@/audit/audit-recorders'
import { scheduleDeferredWork } from './deferred-work'
import { buildMessagesForEvent, type WebhookQueueMessage } from '@/webhooks/queue-producer'
import { commandsRepository } from './commands.repository'
import { computeDiff } from './diff.service'
import { createPreviewReceipt, markPreviewReceiptConsumed, verifyPreviewReceipt } from '@/ai/preview-receipt.service'
import {
  handleBulkUpdate,
  handleCreateEntry,
  handleDeleteEntry,
  handleUpdateEntry,
  handleUpdateSingleton,
} from './handlers/entry-handlers'
import { handlePublishNow, handleUnpublishNow } from './handlers/publishing-handlers'
import { handleLinkRelation, handleUnlinkRelation } from './handlers/relation-handlers'
import {
  handleCancelSchedule,
  handleSchedulePublish,
  handleScheduleUnpublish,
} from './handlers/scheduling-handlers'


export type CommandContext = {
  db: Database
  actor: { userId: string; source: string }
  tenantScope?: string
  kv?: KVNamespace
  env?: Env
  executionCtx?: Pick<ExecutionContext, 'waitUntil'>
  syncChannel?: string
  idempotencyKey?: string
  requestMeta?: {
    requestId?: string
    pathname?: string
    method?: string
  }
  invalidatedCacheTags?: string[]
  cachedEntry?: EntryRow | null
  hostHooks?: CommandHostHooks
}

export type CommandHostHooks = {
  beforeExecute?: (envelope: CommandEnvelope) => Promise<CommandResult | undefined>
  afterExecute?: (envelope: CommandEnvelope, result: CommandResult) => void
}

export type AuditEntry = {
  entityType: string
  entityId: string
  action: string
  changes?: Record<string, unknown>
}

export type CommandHandlerResult = {
  success: boolean
  data?: Record<string, unknown>
  before?: Record<string, unknown> | null
  error?: { code: string; message: string }
  auditEntries?: AuditEntry[]
}

export type CommandHandler = (
  ctx: CommandContext,
  payload: Record<string, unknown>,
  optimisticVersion?: number
) => Promise<CommandHandlerResult>


const handlers: Record<string, CommandHandler> = {
  createEntry: handleCreateEntry,
  updateEntry: handleUpdateEntry,
  deleteEntry: handleDeleteEntry,
  bulkUpdate: handleBulkUpdate,
  updateSingleton: handleUpdateSingleton,
  linkRelation: handleLinkRelation,
  unlinkRelation: handleUnlinkRelation,
  publishNow: handlePublishNow,
  unpublishNow: handleUnpublishNow,
  schedulePublish: handleSchedulePublish,
  scheduleUnpublish: handleScheduleUnpublish,
  cancelSchedule: handleCancelSchedule,
}

const DEFAULT_PLUGIN_PATHNAME = '/internal/commands'
const DEFAULT_PLUGIN_METHOD = 'INTERNAL'

function buildPluginHookContext(
  ctx: CommandContext,
  envelope: CommandEnvelope,
  result?: CommandResult
): PluginHookContext {
  return {
    requestId: ctx.requestMeta?.requestId ?? crypto.randomUUID(),
    pathname: ctx.requestMeta?.pathname ?? DEFAULT_PLUGIN_PATHNAME,
    method: ctx.requestMeta?.method ?? DEFAULT_PLUGIN_METHOD,
    tenantScope: ctx.tenantScope,
    commandType: envelope.type,
    commandStatus: result?.status,
    commandId: result?.commandId,
    actorSource: envelope.actor.source,
  }
}

async function runPluginHookSafely(
  hook: Parameters<typeof pluginRegistry.execute>[0],
  context: PluginHookContext
) {
  try {
    await pluginRegistry.execute(hook, context)
  } catch (err) {
    logger.error('plugin_hook_failed', { hook, error: err instanceof Error ? err.message : String(err) })
  }
}

function mapCommandToEvent(commandType: string): EventType | null {
  const mapping: Record<string, EventType | null> = {
    createEntry: 'entry.created',
    updateEntry: 'entry.updated',
    deleteEntry: 'entry.deleted',
    publishNow: 'entry.published',
    unpublishNow: 'entry.unpublished',
    bulkUpdate: 'entry.bulk_updated',
    linkRelation: 'relation.linked',
    unlinkRelation: 'relation.unlinked',
    schedulePublish: 'entry.scheduled',
    scheduleUnpublish: 'entry.scheduled',
    cancelSchedule: null,
    transaction: null,
    updateSingleton: 'entry.updated', // Singletons are entries
  }

  return mapping[commandType] ?? null
}


async function recordCommand(
  db: Database,
  commandId: string,
  envelope: CommandEnvelope,
  status: 'success' | 'failed' | 'dry_run',
  tenantScope: string | null,
  result?: Record<string, unknown> | null,
  auditEntries?: AuditEntry[],
  outboxEntries?: OutboxEntry[]
): Promise<void> {
  const now = new Date().toISOString()
  const hasBatch = typeof (db as unknown as { batch?: unknown }).batch === 'function'
  const pendingOutbox = outboxEntries ?? []

  if (hasBatch && ((auditEntries ?? []).length > 0 || pendingOutbox.length > 0)) {
    try {
      await recordCommandBatch({
        db,
        commandId,
        envelope,
        status,
        tenantScope,
        result,
        auditEntries: auditEntries ?? [],
        pendingOutbox,
        now,
      })
      return
    } catch {
    }
  }

  await commandsRepository.insertProcessedCommand({
    db,
    commandId,
    envelope,
    status,
    tenantScope,
    result,
    executedAt: now,
  })

  await commandsRepository.insertAuditEntries({
    db,
    commandId,
    entries: auditEntries ?? [],
    timestamp: now,
  })

  for (const entry of pendingOutbox) {
    try {
      await outboxRepository.enqueue(db, entry)
    } catch (err) {
      logger.warn('webhook_outbox_enqueue_failed', {
        eventId: entry.eventId,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
}

async function recordCommandBatch(args: {
  db: Database
  commandId: string
  envelope: CommandEnvelope
  status: 'success' | 'failed' | 'dry_run'
  tenantScope: string | null
  result?: Record<string, unknown> | null
  auditEntries: AuditEntry[]
  pendingOutbox: OutboxEntry[]
  now: string
}): Promise<void> {
  const { db, commandId, envelope, status, tenantScope, result, auditEntries, pendingOutbox, now } = args
  const { auditLog, processedCommands, webhookOutbox } = await import('@/database/schema')
  const baseInsert = db.insert(processedCommands).values({
    id: commandId,
    commandType: envelope.type,
    payload: envelope.payload,
    actor: envelope.actor,
    result: result ?? null,
    status,
    tenantScope,
    executedAt: now,
  })
  const processedBuilder =
    typeof (baseInsert as unknown as { onConflictDoUpdate?: unknown }).onConflictDoUpdate === 'function'
      ? (baseInsert as unknown as { onConflictDoUpdate: (args: unknown) => unknown }).onConflictDoUpdate({
          target: processedCommands.id,
          set: {
            status,
            result: result ?? null,
            executedAt: now,
          },
        })
      : baseInsert
  const builders: unknown[] = [processedBuilder]
  if (auditEntries.length > 0) {
    builders.push(
      db.insert(auditLog).values(
        auditEntries.map((entry) => ({
          id: crypto.randomUUID(),
          commandId,
          entityType: entry.entityType,
          entityId: entry.entityId,
          action: entry.action,
          changes: entry.changes ?? null,
          timestamp: now,
        }))
      )
    )
  }
  for (const entry of pendingOutbox) {
    builders.push(db.insert(webhookOutbox).values(outboxInsertValues(entry, now)))
  }
  await (db as unknown as { batch: (q: unknown[]) => Promise<unknown> }).batch(builders)
}

async function recordChangeLog(
  db: Database,
  commandId: string,
  auditEntries: AuditEntry[],
  tenantScope: string | null
): Promise<void> {
  if (auditEntries.length === 0) return

  const now = new Date().toISOString()

  await commandsRepository.insertChangeLogEntries({
    db,
    commandId,
    entries: auditEntries,
    tenantScope,
    timestamp: now,
  })
}

async function checkIdempotency(
  db: Database,
  commandId: string,
  envelope: CommandEnvelope,
  defaultFailureCode: string
): Promise<CommandResult | null> {
  try {
    const existing = await commandsRepository.findById(db, commandId)
    if (!existing) return null

    const keyName = envelope.idempotencyKey ?? commandId.replace(/^idem_/, '')

    const conflict = buildIdempotencyConflict(existing, envelope, keyName, commandId)
    if (conflict) return conflict

    return buildReplayResult(existing, envelope, commandId, defaultFailureCode)
  } catch {
  }
  return null
}

type ProcessedCommandRow = {
  commandType: string
  payload: unknown
  status: string
  result: unknown
  executedAt: string
}

function buildIdempotencyConflict(
  existing: ProcessedCommandRow,
  envelope: CommandEnvelope,
  keyName: string,
  commandId: string
): CommandResult | null {
  if (existing.commandType !== envelope.type) {
    return {
      commandId,
      type: envelope.type,
      status: 'failed',
      error: {
        code: 'IDEMPOTENCY_CONFLICT',
        message: `Idempotency key '${keyName}' was already used for command type '${existing.commandType}'`,
      },
      executedAt: existing.executedAt,
    }
  }

  if (JSON.stringify(existing.payload ?? {}) !== JSON.stringify(envelope.payload ?? {})) {
    return {
      commandId,
      type: envelope.type,
      status: 'failed',
      error: {
        code: 'IDEMPOTENCY_CONFLICT',
        message: `Idempotency key '${keyName}' was already used with a different payload`,
      },
      executedAt: existing.executedAt,
    }
  }

  if (existing.status === 'pending') {
    return {
      commandId,
      type: envelope.type,
      status: 'failed',
      error: {
        code: 'CONCURRENT_REQUEST',
        message: `Command with idempotency key '${keyName}' is currently processing`,
      },
      executedAt: existing.executedAt,
    }
  }

  return null
}

function buildReplayResult(
  existing: ProcessedCommandRow,
  envelope: CommandEnvelope,
  commandId: string,
  defaultFailureCode: string
): CommandResult | null {
  if (existing.status === 'success') {
    return {
      commandId,
      type: envelope.type,
      status: 'success',
      data: (existing.result as Record<string, unknown> | null) ?? undefined,
      executedAt: existing.executedAt,
    }
  }

  if (existing.status === 'dry_run') {
    const storedResult = existing.result as Record<string, unknown> | null
    return {
      commandId,
      type: envelope.type,
      status: 'dry_run',
      diff: (storedResult?.diff as Record<string, unknown>[] | undefined) ?? [],
      previewReceipt: storedResult?.previewReceipt as string | undefined,
      executedAt: existing.executedAt,
    }
  }

  if (existing.status === 'failed') {
    const storedError = (existing.result as Record<string, unknown> | null)?.error as
      | { code: string; message: string }
      | undefined
    return {
      commandId,
      type: envelope.type,
      status: 'failed',
      error: storedError ?? {
        code: defaultFailureCode,
        message: 'Prior command execution failed',
      },
      executedAt: existing.executedAt,
    }
  }

  return null
}

function receiptScope(ctx: CommandContext): string | null {
  if (ctx.tenantScope) return ctx.tenantScope
  return ctx.syncChannel && ctx.syncChannel !== 'global' ? ctx.syncChannel : null
}

async function verifyReceiptSafely(
  envelope: CommandEnvelope,
  commandsToVerify: CommandEnvelope[],
  ctx: CommandContext,
  tenantScope: string | null
): Promise<{ valid: true } | { valid: false; message?: string }> {
  if (!envelope.previewReceipt || envelope.dryRun) return { valid: true }
  const verification = await verifyPreviewReceipt({
    receiptId: envelope.previewReceipt,
    userId: envelope.actor.userId,
    tenantId: tenantScope ?? undefined,
    kv: ctx.kv,
    commandsToVerify,
  })
  return verification.valid ? { valid: true } : { valid: false, message: verification.message }
}

async function consumeReceiptSafely(
  receiptId: string | undefined,
  kv: KVNamespace | undefined,
  tenantScope: string | null
): Promise<void> {
  if (!receiptId) return
  try {
    await markPreviewReceiptConsumed(receiptId, kv, tenantScope ?? undefined)
  } catch (receiptErr) {
    logger.warn('preview_receipt_consumption_failed', {
      receiptId,
      error: receiptErr instanceof Error ? receiptErr.message : String(receiptErr),
    })
  }
}

type WebhookEntryRefs = {
  entryId?: string
  entrySlug?: string
  collectionSlug?: string
}

function readWebhookEntryRefs(
  handlerResult: CommandHandlerResult,
  envelope: CommandEnvelope
): WebhookEntryRefs {
  const entryData = (handlerResult.data ?? handlerResult.before ?? {}) as Record<string, unknown>
  return {
    entrySlug: typeof entryData.slug === 'string' ? entryData.slug : undefined,
    entryId:
      typeof entryData.id === 'string'
        ? entryData.id
        : typeof envelope.payload.entryId === 'string'
          ? envelope.payload.entryId
          : undefined,
    collectionSlug:
      typeof entryData.collectionSlug === 'string' ? entryData.collectionSlug : undefined,
  }
}

function defaultRevalidatePaths(refs: WebhookEntryRefs): string[] {
  const { collectionSlug, entrySlug } = refs
  if (collectionSlug && entrySlug) return [`/${collectionSlug}/${entrySlug}`, `/${collectionSlug}`]
  if (entrySlug) return [`/${entrySlug}`]
  return []
}

function buildRevalidateInfo(
  envelope: CommandEnvelope,
  refs: WebhookEntryRefs,
  cacheTags: string[]
): { paths: string[]; tags: string[]; entryId?: string; collectionSlug?: string } | undefined {
  const revalidatePaths = defaultRevalidatePaths(refs)
  const payloadRevalidate = envelope.payload.revalidate as
    | boolean
    | { paths?: string[]; tags?: string[] }
    | undefined

  if (!payloadRevalidate && revalidatePaths.length === 0) return undefined

  const customPaths =
    typeof payloadRevalidate === 'object' && Array.isArray(payloadRevalidate.paths)
      ? payloadRevalidate.paths
      : revalidatePaths
  const customTags =
    typeof payloadRevalidate === 'object' && Array.isArray(payloadRevalidate.tags)
      ? payloadRevalidate.tags
      : cacheTags

  return {
    paths: customPaths,
    tags: customTags,
    ...(refs.entryId ? { entryId: refs.entryId } : {}),
    ...(refs.collectionSlug ? { collectionSlug: refs.collectionSlug } : {}),
  }
}

function deriveWebhookEvent(
  envelope: CommandEnvelope,
  commandId: string,
  handlerResult: CommandHandlerResult,
  syncChannel: string | undefined,
  cacheTags: string[],
  outboxEventId?: string
): {
  eventType: EventType
  metadata: Record<string, unknown>
  before: unknown
  after: unknown
} | null {
  const eventType = mapCommandToEvent(envelope.type)
  if (!eventType) return null

  const normalizedSyncChannel = syncChannel?.trim() || 'global'
  const refs = readWebhookEntryRefs(handlerResult, envelope)
  const revalidateInfo = buildRevalidateInfo(envelope, refs, cacheTags)

  return {
    eventType,
    metadata: {
      commandId,
      actor: envelope.actor,
      syncChannel: normalizedSyncChannel,
      ...(outboxEventId ? { outboxEventId } : {}),
      ...(revalidateInfo ? { revalidate: revalidateInfo } : {}),
    },
    before: handlerResult.before ?? null,
    after: handlerResult.data,
  }
}

async function recordChangeLogStage(
  ctx: CommandContext,
  commandId: string,
  handlerResult: CommandHandlerResult,
  tenantScope: string | null
): Promise<void> {
  if (!handlerResult.auditEntries || handlerResult.auditEntries.length === 0) return
  try {
    await recordChangeLog(ctx.db, commandId, handlerResult.auditEntries, tenantScope)
    publishSyncEvent(
      {
        type: 'change',
        timestamp: new Date().toISOString(),
      },
      ctx.syncChannel
    )
  } catch (err) {
    logger.error('changelog_recording_failed', {
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

async function resolveCacheTagsStage(
  ctx: CommandContext,
  envelope: CommandEnvelope,
  tenantScope: string | null,
  precomputed?: string[]
): Promise<string[]> {
  if (precomputed) return precomputed
  try {
    return await extractCacheTagsFromCommand(
      ctx.db,
      envelope.type,
      envelope.payload,
      tenantScope ?? undefined
    )
  } catch (err) {
    logger.error('cache_tag_extraction_failed', {
      error: err instanceof Error ? err.message : String(err),
    })
    return []
  }
}

async function invalidateCacheTagsStage(
  ctx: CommandContext,
  cacheTags: string[]
): Promise<void> {
  ctx.invalidatedCacheTags = cacheTags
  if (ctx.kv) {
    try {
      const { invalidatedKeys } = await invalidateByTags(ctx.db, ctx.kv, cacheTags)
      if (invalidatedKeys.length > 0) {
        logger.info('cache_invalidation_completed', {
          invalidatedKeys: invalidatedKeys.length,
          tags: cacheTags.join(', '),
        })
      }
    } catch (err) {
      logger.error('cache_invalidation_failed', {
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
  scheduleDeferredWork(
    ctx,
    cdnPurgeService.purgeCloudflareCacheTags(ctx.env, cacheTags),
    'cdn_cache_purge'
  )
}

type RevalidateInfo = {
  paths: string[]
  tags: string[]
  entryId?: string
  collectionSlug?: string
}

function emitWebhookStage(
  ctx: CommandContext,
  envelope: CommandEnvelope,
  commandId: string,
  handlerResult: CommandHandlerResult,
  cacheTags: string[],
  outboxEventId?: string
): void {
  try {
    const derived = deriveWebhookEvent(
      envelope,
      commandId,
      handlerResult,
      ctx.syncChannel,
      cacheTags,
      outboxEventId
    )
    if (!derived) return

    const revalidateInfo = derived.metadata.revalidate as RevalidateInfo | undefined

    scheduleDeferredWork(
      ctx,
      eventBus.emit(
        derived.eventType,
        {
          before: derived.before,
          after: derived.after,
          metadata: derived.metadata,
        },
        outboxEventId ? { eventId: outboxEventId } : undefined
      ),
      'webhook_event_emission'
    )

    if (ctx.env?.FRONTEND_REVALIDATE_URL && revalidateInfo) {
      scheduleDeferredWork(
        ctx,
        cdnPurgeService.dispatchFrontendRevalidation(
          ctx.env.FRONTEND_REVALIDATE_URL,
          {
            event: derived.eventType,
            tags: revalidateInfo.tags,
            paths: revalidateInfo.paths,
            entryId: revalidateInfo.entryId,
            collectionSlug: revalidateInfo.collectionSlug,
          },
          ctx.env.FRONTEND_REVALIDATE_SECRET
        ),
        'frontend_revalidation'
      )
    }
  } catch (err) {
    logger.error('webhook_event_emission_failed', {
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

function scheduleOutboxRelaySweep(ctx: CommandContext): void {
  scheduleDeferredWork(
    ctx,
    (async () => {
      try {
        const queue = ctx.env?.WEBHOOK_QUEUE as Queue<WebhookQueueMessage> | undefined
        if (queue) {
          await relayOutbox(
            ctx.db,
            queue,
            (event, cached) => buildMessagesForEvent(ctx.db, event, cached as any),
            {
              limit: 20,
              staleOnlyMs: 60_000,
            }
          )
        }
      } catch {
      }
    })(),
    'outbox_relay_sweep'
  )
}

async function handlePostExecution(
  ctx: CommandContext,
  envelope: CommandEnvelope,
  commandId: string,
  handlerResult: CommandHandlerResult,
  tenantScope: string | null,
  opts?: { cacheTags?: string[]; outboxEventId?: string }
): Promise<void> {
  await consumeReceiptSafely(envelope.previewReceipt, ctx.kv, receiptScope(ctx))

  await recordChangeLogStage(ctx, commandId, handlerResult, tenantScope)

  const cacheTags = await resolveCacheTagsStage(ctx, envelope, tenantScope, opts?.cacheTags)
  if (cacheTags.length > 0) {
    await invalidateCacheTagsStage(ctx, cacheTags)
  }

  emitWebhookStage(ctx, envelope, commandId, handlerResult, cacheTags, opts?.outboxEventId)

  scheduleOutboxRelaySweep(ctx)
}

async function recordFailedCommand(
  ctx: CommandContext,
  commandId: string,
  envelope: CommandEnvelope,
  tenantScope: string | null,
  error: { code: string; message: string }
): Promise<void> {
  await recordCommand(ctx.db, commandId, envelope, 'failed', tenantScope, { error })
  incrementMetric('command_runs_total', { type: envelope.type, status: 'failed' })
}

async function executeDryRun(
  ctx: CommandContext,
  envelope: CommandEnvelope,
  commandId: string,
  tenantScope: string | null
): Promise<{ diffResult?: CommandResult; error?: { code: string; message: string } }> {
  try {
    const diff = await computeDiff(ctx, envelope.type, envelope.payload)

    let previewReceiptId: string | undefined
    try {
      const receipt = await createPreviewReceipt({
        commands: [envelope],
        userId: envelope.actor.userId,
        tenantId: receiptScope(ctx) ?? undefined,
        kv: ctx.kv,
      })
      previewReceiptId = receipt.receiptId
    } catch {
    }

    await recordCommand(ctx.db, commandId, envelope, 'dry_run', tenantScope, {
      diff: diff as unknown as Record<string, unknown>,
      previewReceipt: previewReceiptId,
    })
    incrementMetric('command_runs_total', { type: envelope.type, status: 'dry_run' })

    return {
      diffResult: {
        commandId,
        type: envelope.type,
        status: 'dry_run',
        diff: diff as unknown as Record<string, unknown>[],
        previewReceipt: previewReceiptId,
        executedAt: new Date().toISOString(),
      },
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error'
    incrementMetric('command_runs_total', { type: envelope.type, status: 'failed' })
    return { error: { code: 'DRY_RUN_ERROR', message } }
  }
}

async function buildOutboxForSuccess(
  ctx: CommandContext,
  envelope: CommandEnvelope,
  commandId: string,
  handlerResult: CommandHandlerResult,
  tenantScope: string | null
): Promise<{ outboxEventId: string; outboxEntries: OutboxEntry[]; precomputedCacheTags?: string[] }> {
  const outboxEventId = crypto.randomUUID()
  let outboxEntries: OutboxEntry[] = []
  let precomputedCacheTags: string[] | undefined
  try {
    const tags = await extractCacheTagsFromCommand(
      ctx.db,
      envelope.type,
      envelope.payload,
      tenantScope ?? undefined
    )
    precomputedCacheTags = tags
    const derived = deriveWebhookEvent(
      envelope,
      commandId,
      handlerResult,
      ctx.syncChannel,
      tags,
      outboxEventId
    )
    if (derived) {
      outboxEntries = [
        {
          eventId: outboxEventId,
          eventType: derived.eventType,
          payload: {
            event: derived.eventType,
            metadata: derived.metadata,
            after: derived.after ?? null,
            before: derived.before ?? null,
          },
          tenantScope: tenantScope ?? 'global',
          commandId,
        },
      ]
    }
  } catch (err) {
    logger.error('webhook_outbox_build_failed', {
      error: err instanceof Error ? err.message : String(err),
    })
  }
  return { outboxEventId, outboxEntries, precomputedCacheTags }
}

function resolveCommandIdentity(
  envelope: CommandEnvelope,
  contextIdempotencyKey?: string
): { idempotencyKey: string | undefined; commandId: string } {
  const idempotencyKey = envelope.idempotencyKey || contextIdempotencyKey
  return {
    idempotencyKey,
    commandId: idempotencyKey ? `idem_${idempotencyKey}` : crypto.randomUUID(),
  }
}

function scopedTenantScope(ctx: CommandContext): string | null {
  return ctx.syncChannel && ctx.syncChannel !== 'global' ? ctx.syncChannel : null
}

async function finalizeCommand(
  hookContext: PluginHookContext,
  result: CommandResult
): Promise<CommandResult> {
  await runPluginHookSafely('afterCommand', {
    ...hookContext,
    commandStatus: result.status,
    commandId: result.commandId,
  })
  return result
}

function failedResult(
  commandId: string,
  type: CommandEnvelope['type'],
  error?: { code: string; message: string }
): CommandResult {
  return {
    commandId,
    type,
    status: 'failed',
    error,
    executedAt: new Date().toISOString(),
  }
}

async function claimIdempotency(
  ctx: CommandContext,
  commandId: string,
  envelope: CommandEnvelope,
  tenantScope: string | null,
  defaultFailureCode: string
): Promise<CommandResult | null> {
  const cached = await checkIdempotency(ctx.db, commandId, envelope, defaultFailureCode)
  if (cached) return cached

  try {
    await commandsRepository.insertProcessedCommand({
      db: ctx.db,
      commandId,
      envelope,
      status: 'pending',
      tenantScope,
      result: null,
      executedAt: new Date().toISOString(),
    })
  } catch {
    return checkIdempotency(ctx.db, commandId, envelope, defaultFailureCode)
  }
  return null
}

async function failCommandStage(
  ctx: CommandContext,
  commandId: string,
  envelope: CommandEnvelope,
  tenantScope: string | null,
  error: { code: string; message: string }
): Promise<CommandResult> {
  await recordFailedCommand(ctx, commandId, envelope, tenantScope, error)
  return failedResult(commandId, envelope.type, error)
}

async function dryRunOutcome(
  ctx: CommandContext,
  envelope: CommandEnvelope,
  commandId: string,
  tenantScope: string | null
): Promise<CommandResult> {
  const dryRun = await executeDryRun(ctx, envelope, commandId, tenantScope)
  return dryRun.diffResult ?? failedResult(commandId, envelope.type, dryRun.error)
}

async function invokeCommandHandler(
  ctx: CommandContext,
  envelope: CommandEnvelope,
  handler: CommandHandler,
  commandId: string,
  tenantScope: string | null
): Promise<CommandResult> {
  const handlerResult = await handler(ctx, envelope.payload, envelope.optimisticVersion)

  if (!handlerResult.success) {
    await recordFailedCommand(ctx, commandId, envelope, tenantScope, handlerResult.error!)
    return failedResult(commandId, envelope.type, handlerResult.error)
  }

  const { outboxEventId, outboxEntries, precomputedCacheTags } = await buildOutboxForSuccess(
    ctx,
    envelope,
    commandId,
    handlerResult,
    tenantScope
  )

  await recordCommand(
    ctx.db,
    commandId,
    envelope,
    'success',
    tenantScope,
    handlerResult.data,
    handlerResult.auditEntries,
    outboxEntries
  )

  await handlePostExecution(ctx, envelope, commandId, handlerResult, tenantScope, {
    cacheTags: precomputedCacheTags,
    outboxEventId: outboxEntries.length > 0 ? outboxEventId : undefined,
  })

  incrementMetric('command_runs_total', { type: envelope.type, status: 'success' })
  return {
    commandId,
    type: envelope.type,
    status: 'success',
    data: handlerResult.data,
    executedAt: new Date().toISOString(),
  }
}

async function handleCommandThrow(
  ctx: CommandContext,
  envelope: CommandEnvelope,
  commandId: string,
  tenantScope: string | null,
  idempotencyKey: string | undefined,
  err: unknown
): Promise<CommandResult> {
  const replay = idempotencyKey
    ? await checkIdempotency(ctx.db, commandId, envelope, 'COMMAND_FAILED')
    : null
  if (replay) return replay

  const message = err instanceof Error ? err.message : 'Unknown error'
  const errorResult = failedResult(commandId, envelope.type, { code: 'INTERNAL_ERROR', message })

  try {
    await recordCommand(ctx.db, commandId, envelope, 'failed', tenantScope, {
      error: errorResult.error,
    })
  } catch {
  }
  incrementMetric('command_runs_total', { type: envelope.type, status: 'failed' })

  return errorResult
}

async function executeSingleCommand(
  ctx: CommandContext,
  envelope: CommandEnvelope
): Promise<CommandResult> {
  const { idempotencyKey, commandId } = resolveCommandIdentity(envelope, ctx.idempotencyKey)
  const tenantScope = scopedTenantScope(ctx)
  const hookContext = buildPluginHookContext(ctx, envelope)
  await runPluginHookSafely('beforeCommand', hookContext)

  if (idempotencyKey) {
    const claimed = await claimIdempotency(ctx, commandId, envelope, tenantScope, 'COMMAND_FAILED')
    if (claimed) return finalizeCommand(hookContext, claimed)
  }

  const handler = handlers[envelope.type]
  if (!handler) {
    const unknown = await failCommandStage(ctx, commandId, envelope, tenantScope, {
      code: 'UNKNOWN_COMMAND',
      message: `No handler registered for command type '${envelope.type}'`,
    })
    return finalizeCommand(hookContext, unknown)
  }

  const receiptCheck = await verifyReceiptSafely(envelope, [envelope], ctx, receiptScope(ctx))
  if (!receiptCheck.valid) {
    const rejected = await failCommandStage(ctx, commandId, envelope, tenantScope, {
      code: 'INVALID_PREVIEW_RECEIPT',
      message: receiptCheck.message ?? 'Preview receipt verification failed',
    })
    return finalizeCommand(hookContext, rejected)
  }

  if (envelope.dryRun) {
    const dryRun = await dryRunOutcome(ctx, envelope, commandId, tenantScope)
    return finalizeCommand(hookContext, dryRun)
  }

  let outcome: CommandResult
  try {
    outcome = await invokeCommandHandler(ctx, envelope, handler, commandId, tenantScope)
  } catch (err) {
    outcome = await handleCommandThrow(ctx, envelope, commandId, tenantScope, idempotencyKey, err)
  }
  return finalizeCommand(hookContext, outcome)
}

function summarizeSubResults(subResults: CommandResult[]) {
  return {
    subResults: subResults as unknown as Record<string, unknown>[],
    totalCommands: subResults.length,
    completedCommands: subResults.filter((r) => r.status === 'success' || r.status === 'dry_run').length,
    failedCommands: subResults.filter((r) => r.status === 'failed').length,
  }
}

function validateTransactionPayload(
  payload: { commands?: CommandEnvelope[] },
  transactionId: string
): CommandResult | null {
  if (!payload.commands || !Array.isArray(payload.commands) || payload.commands.length === 0) {
    return {
      commandId: transactionId,
      type: 'transaction',
      status: 'failed',
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Transaction payload must contain a non-empty "commands" array',
      },
      executedAt: new Date().toISOString(),
    }
  }

  for (const [index, subEnvelope] of payload.commands.entries()) {
    if (subEnvelope.type === 'transaction') {
      return {
        commandId: transactionId,
        type: 'transaction',
        status: 'failed',
        error: {
          code: 'VALIDATION_ERROR',
          message: `Nested transaction at index ${index} is not supported`,
        },
        executedAt: new Date().toISOString(),
      }
    }
    if (!handlers[subEnvelope.type]) {
      return {
        commandId: transactionId,
        type: 'transaction',
        status: 'failed',
        error: {
          code: 'VALIDATION_ERROR',
          message: `Unknown command type '${subEnvelope.type}' at index ${index}`,
        },
        executedAt: new Date().toISOString(),
      }
    }
  }

  return null
}

type TransactionSummary = ReturnType<typeof summarizeSubResults>

async function runSubCommands(
  ctx: CommandContext,
  subEnvelopes: CommandEnvelope[],
  transactionId: string,
  parentDryRun: boolean | undefined
): Promise<{ subResults: CommandResult[]; allSucceeded: boolean }> {
  const subResults: CommandResult[] = []
  let allSucceeded = true

  for (const subEnvelope of subEnvelopes) {
    const enrichedEnvelope: CommandEnvelope = {
      ...subEnvelope,
      dryRun: parentDryRun ? true : subEnvelope.dryRun,
      transactionId,
      previewReceipt: undefined,
    }

    const result = await executeSingleCommand(ctx, enrichedEnvelope)
    subResults.push(result)

    if (result.status === 'failed') {
      allSucceeded = false
      break // Stop executing remaining commands on first failure
    }
  }

  return { subResults, allSucceeded }
}

function resolveTransactionStatus(
  allSucceeded: boolean,
  dryRun: boolean | undefined
): 'success' | 'failed' | 'dry_run' {
  if (!allSucceeded) return 'failed'
  return dryRun ? 'dry_run' : 'success'
}

async function recordTransactionStage(
  ctx: CommandContext,
  envelope: CommandEnvelope,
  transactionId: string,
  tenantScope: string | null,
  status: 'success' | 'failed' | 'dry_run',
  summary: TransactionSummary,
  idempotencyKey: string | undefined
): Promise<CommandResult | null> {
  try {
    await recordCommand(ctx.db, transactionId, envelope, status, tenantScope, summary)
  } catch (err) {
    if (idempotencyKey) {
      const cached = await checkIdempotency(ctx.db, transactionId, envelope, 'TRANSACTION_FAILED')
      if (cached) return cached
    }
    logger.error('transaction_saga_record_failed', {
      transactionId,
      error: err instanceof Error ? err.message : String(err),
    })
  }
  return null
}

function buildTransactionResult(
  transactionId: string,
  status: 'success' | 'failed' | 'dry_run',
  summary: TransactionSummary,
  allSucceeded: boolean
): CommandResult {
  return {
    commandId: transactionId,
    type: 'transaction',
    status,
    data: summary,
    error: allSucceeded
      ? undefined
      : {
          code: 'TRANSACTION_FAILED',
          message: `Transaction failed: ${summary.failedCommands} command(s) failed. Note: D1 does not support rollback — completed sub-commands were persisted.`,
        },
    executedAt: new Date().toISOString(),
  }
}

async function handleTransaction(
  ctx: CommandContext,
  envelope: CommandEnvelope
): Promise<CommandResult> {
  const { idempotencyKey, commandId: transactionId } = resolveCommandIdentity(
    envelope,
    ctx.idempotencyKey
  )
  const tenantScope = scopedTenantScope(ctx)
  const hookContext = buildPluginHookContext(ctx, envelope)
  await runPluginHookSafely('beforeCommand', hookContext)

  if (idempotencyKey) {
    const claimed = await claimIdempotency(
      ctx,
      transactionId,
      envelope,
      tenantScope,
      'TRANSACTION_FAILED'
    )
    if (claimed) return finalizeCommand(hookContext, claimed)
  }

  const payload = envelope.payload as { commands?: CommandEnvelope[] }

  const invalid = validateTransactionPayload(payload, transactionId)
  if (invalid) return finalizeCommand(hookContext, invalid)
  const subEnvelopes = payload.commands as CommandEnvelope[]

  const receiptCheck = await verifyReceiptSafely(envelope, subEnvelopes, ctx, receiptScope(ctx))
  if (!receiptCheck.valid) {
    const rejected = await failCommandStage(ctx, transactionId, envelope, tenantScope, {
      code: 'INVALID_PREVIEW_RECEIPT',
      message: receiptCheck.message ?? 'Preview receipt verification failed',
    })
    return finalizeCommand(hookContext, rejected)
  }

  const { subResults, allSucceeded } = await runSubCommands(
    ctx,
    subEnvelopes,
    transactionId,
    envelope.dryRun
  )
  const status = resolveTransactionStatus(allSucceeded, envelope.dryRun)
  const summary = summarizeSubResults(subResults)

  const replayed = await recordTransactionStage(
    ctx,
    envelope,
    transactionId,
    tenantScope,
    status,
    summary,
    idempotencyKey
  )
  if (replayed) return finalizeCommand(hookContext, replayed)

  if (allSucceeded && !envelope.dryRun) {
    await consumeReceiptSafely(envelope.previewReceipt, ctx.kv, receiptScope(ctx))
  }

  return finalizeCommand(
    hookContext,
    buildTransactionResult(transactionId, status, summary, allSucceeded)
  )
}


export async function executeCommand(
  ctx: CommandContext,
  envelope: CommandEnvelope
): Promise<CommandResult> {
  const hooks = envelope.dryRun ? undefined : ctx.hostHooks
  if (hooks?.beforeExecute) {
    const rejected = await hooks.beforeExecute(envelope)
    if (rejected) return rejected
  }

  const result =
    envelope.type === 'transaction'
      ? await handleTransaction(ctx, envelope)
      : await executeSingleCommand(ctx, envelope)

  await recordCommandAuditEvent({
    db: ctx.db,
    env: ctx.env,
    tenantScope: ctx.tenantScope ?? scopedTenantScope(ctx),
    envelope,
    result,
  })
  hooks?.afterExecute?.(envelope, result)
  return result
}
