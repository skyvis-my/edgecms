import { extractCacheTagsFromCommand, invalidateByTags } from '@/cache/invalidation.service'
import { deepEqualJson } from '@/shared/utils/deep-equal'
import { cdnPurgeService } from '@/cache/cdn-purge.service'
import { logger } from '@/observability/logger'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import type { EntryRow } from '@/entries/entries.repository'
import { incrementMetric } from '@/observability/metrics'
import type { PluginHookContext } from '@/plugins/plugin-hooks'
import { pluginRegistry } from '@/plugins/plugin-registry'
import type { CommandEnvelope, CommandResult } from '@edgecms/schemas/commands'
import { TRANSACTION_MAX_COMMANDS } from '@edgecms/schemas/commands'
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
import {
  createAuthorizationAbility,
  type AuthorizationPrincipal,
  type DbPermission,
} from '@/auth/authorization'
import { hasSuperAdminRole } from '@/auth/super-admin'
import { rbacService } from '@/auth/rbac.service'
import { usersRepository } from '@/users/users.repository'
import { commandsRepository, trimAuditChanges } from './commands.repository'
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
  /**
   * Entry ids already scheduled for RAG (re)indexing under this context (one
   * request / one transaction saga). Transaction subs share the context
   * object, so without this set a multi-sub transaction re-embeds the same
   * published entry once per sub. Lazily created by the entry handlers.
   */
  ragReindexScheduledIds?: Set<string>
  /** Boundary-resolved actor role for the executor gate (preferred over DB lookup). */
  actorRole?: string
  /**
   * Tenant-role threading (W4-02): the tenant THIS request's boundary
   * resolved the actor's membership role FOR, and that raw membership role
   * name (builtin or custom). Producers must set both from the same
   * boundary-resolved tenant context (tenantCtx + membership cache/D1);
   * the engine applies the tenant role ONLY when actorTenantId equals
   * ctx.tenantScope, so a mismatched pair can never launder one tenant's
   * role into another tenant's scope. Absent for internal callers and
   * global (non-tenant) mounts.
   */
  actorTenantId?: string
  actorTenantRole?: string
  /** Boundary-asserted verified super-admin email grant (see super-admin.ts). */
  actorSuperAdminByEmail?: boolean
  /** Explicit opt-in for internal harness contexts that cannot resolve identity. */
  trustedInternal?: boolean
  /** MCP tenant-override privilege boundary: 'api-key' = deployment-key actor. */
  actorKind?: 'api-key' | 'user'
  isSuperAdminActor?: boolean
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
  /**
   * Ticket 9: tags whose cache purge could not be confirmed — certification
   * is withheld for these and failure is announced instead.
   */
  cachePurgeFailedTags?: string[]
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

// ============================================================================
// Executor-side authorization (ported from MAIN; forks previously had no gate,
// so a viewer could mutate content via sync/MCP/AI surfaces)
// ============================================================================

/**
 * Actor sources executed on behalf of an authenticated principal. 'sync' is
 * included because sync.service stamps the authenticated caller's userId
 * behind POST /sync/push (auth:true, no role check). Machine sources
 * ('scheduler') and userId-less system envelopes stay exempt.
 */
const EXECUTOR_GATED_SOURCES = new Set(['admin', 'ai', 'sync'])

const BUILTIN_EXECUTOR_ROLES = new Set(['viewer', 'editor', 'admin', 'owner', 'member'])

/** Tenant membership role names that map to built-in tenant abilities. */
const TENANT_ACTOR_ROLES = new Set(['viewer', 'member', 'editor', 'admin', 'owner'])

function buildExecutorPrincipal(
  actorId: string,
  role: string | undefined,
  superAdminByEmail = false
): AuthorizationPrincipal {
  if (superAdminByEmail || (role && hasSuperAdminRole(role))) {
    return { actorId, isSuperAdmin: true }
  }
  switch (role) {
    case 'admin':
      return { actorId, actorRole: 'admin' }
    case 'editor':
      return { actorId, actorRole: 'editor' }
    case 'viewer':
      return { actorId, actorRole: 'viewer' }
    case 'owner':
      return { actorId, tenantRole: 'owner' }
    case 'member':
      return { actorId, tenantRole: 'member' }
    default:
      return { actorId }
  }
}

/**
 * Authorize inside the engine, independent of the HTTP boundary. Every
 * registered command is a mutation: the principal must hold `mutate` on the
 * admin API ability (global or tenant). Role resolution order: ctx.actorRole,
 * then persisted user role (first-user bootstrap admin fallback). Fail-closed:
 * unresolvable role denies. ctx.trustedInternal is the explicit harness opt-in.
 */
async function authorizeCommandExecution(
  ctx: CommandContext,
  envelope: CommandEnvelope
): Promise<{ allowed: true } | { allowed: false; message: string }> {
  const source = envelope.actor?.source
  const userId = envelope.actor?.userId
  if (!EXECUTOR_GATED_SOURCES.has(source) || !userId) {
    return { allowed: true }
  }

  let role: string | undefined = ctx.actorRole
  if (role === undefined && ctx.actorSuperAdminByEmail !== true) {
    if (ctx.trustedInternal === true) {
      return { allowed: true }
    }
    try {
      role = await usersRepository.findRoleById(ctx.db, userId)
      if (!role) {
        const firstUserId = await usersRepository.findFirstUserId(ctx.db)
        if (firstUserId === userId) role = 'admin'
      }
    } catch {
      return {
        allowed: false,
        message: 'Actor role could not be resolved; command execution denied',
      }
    }
  }

  const principal = buildExecutorPrincipal(userId, role, ctx.actorSuperAdminByEmail === true)
  // W4-02: a tenant owner/editor commonly holds only the default global
  // 'viewer' role, while the HTTP boundary already granted TenantAdminApi
  // mutate from the verified membership role. Apply that same role here —
  // but only when it was resolved for exactly this tenantScope.
  const boundTenantRole =
    ctx.tenantScope && ctx.actorTenantId && ctx.tenantScope === ctx.actorTenantId
      ? ctx.actorTenantRole
      : undefined
  if (boundTenantRole && !principal.isSuperAdmin && TENANT_ACTOR_ROLES.has(boundTenantRole)) {
    principal.tenantRole = boundTenantRole as NonNullable<AuthorizationPrincipal['tenantRole']>
  }
  let customPermissions: DbPermission[] | undefined
  if (ctx.tenantScope && ctx.actorSuperAdminByEmail !== true) {
    // Custom-role grants: the persisted global role (existing path) and a
    // scope-bound custom TENANT membership role (W4-02) resolve through the
    // same tenant-scoped permission lookup and merge into one ability.
    const customRoleNames: string[] = []
    if (role && !BUILTIN_EXECUTOR_ROLES.has(role) && !hasSuperAdminRole(role)) {
      customRoleNames.push(role)
    }
    if (
      boundTenantRole &&
      !TENANT_ACTOR_ROLES.has(boundTenantRole) &&
      !hasSuperAdminRole(boundTenantRole)
    ) {
      customRoleNames.push(boundTenantRole)
    }
    for (const customRole of new Set(customRoleNames)) {
      try {
        const perms = await rbacService.getEffectivePermissions(ctx.db, ctx.tenantScope, customRole)
        if (perms.success) {
          customPermissions = [...(customPermissions ?? []), ...perms.data]
        } else {
          logger.warn('executor_custom_permissions_unavailable', {
            role: customRole,
            reason: perms.error?.code ?? 'unknown',
          })
        }
      } catch (error) {
        logger.warn('executor_custom_permissions_lookup_failed', {
          role: customRole,
          error: error instanceof Error ? error.message : String(error),
        })
        incrementMetric('executor_custom_permissions_lookup_failed_total')
      }
    }
  }

  const ability = createAuthorizationAbility(principal, customPermissions)
  if (ability.can('mutate', 'GlobalAdminApi') || ability.can('mutate', 'TenantAdminApi')) {
    return { allowed: true }
  }
  return {
    allowed: false,
    message: `Role '${role ?? 'unknown'}' is not allowed to execute '${envelope.type}' commands`,
  }
}

/**
 * FORBIDDEN result for a denied TOP-LEVEL envelope, with a fresh commandId
 * (never the idempotency slot, so an upgraded retry is not poisoned). Safe
 * only because executeCommand gates BEFORE any 'pending' reservation exists;
 * transaction sub-denials must terminalize via failCommandStage instead.
 */
async function forbiddenCommandResult(
  ctx: CommandContext,
  envelope: CommandEnvelope,
  message: string
): Promise<CommandResult> {
  const commandId = crypto.randomUUID()
  const errorResult: CommandResult = {
    commandId,
    type: envelope.type,
    status: 'failed',
    error: { code: 'FORBIDDEN', message },
    executedAt: new Date().toISOString(),
  }
  const tenantScope =
    ctx.tenantScope ?? (ctx.syncChannel && ctx.syncChannel !== 'global' ? ctx.syncChannel : null)
  try {
    await recordCommand(ctx.db, commandId, envelope, 'failed', tenantScope, {
      error: errorResult.error,
    })
  } catch {
    // Audit of the denial is best-effort; never mask the FORBIDDEN outcome.
  }
  incrementMetric('command_runs_total', { type: envelope.type, status: 'failed' })
  return errorResult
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
          changes: trimAuditChanges(entry.changes),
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

  if (!deepEqualJson(existing.payload ?? {}, envelope.payload ?? {})) {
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

/**
 * Ticket 9 (MAIN R9-rho parity): record tags whose KV purge could NOT be
 * confirmed. Certification (`invalidatedCacheTags`) is assigned only after a
 * purge completes with zero failed keys — assigning it before the attempt
 * made controllers emit purge-certification headers for purges that threw,
 * partially failed, or never ran (no KV binding).
 */
function recordCachePurgeFailure(
  ctx: CommandContext,
  tags: string[],
  reason: 'missing_kv_binding' | 'kv_invalidate_partial' | 'kv_invalidate_threw',
  level: 'warn' | 'error',
  errorMessage?: string
): void {
  ctx.cachePurgeFailedTags = [...new Set([...(ctx.cachePurgeFailedTags ?? []), ...tags])]
  incrementMetric('command_cache_purge_unconfirmed_total', { reason })
  const event =
    reason === 'missing_kv_binding' ? 'cache_invalidation_skipped' : 'cache_invalidation_failed'
  const fields = {
    reason,
    tagCount: tags.length,
    ...(errorMessage ? { error: errorMessage } : {}),
  }
  if (level === 'warn') logger.warn(event, fields)
  else logger.error(event, fields)
}

async function invalidateCacheTagsStage(
  ctx: CommandContext,
  cacheTags: string[]
): Promise<void> {
  if (!ctx.kv) {
    recordCachePurgeFailure(ctx, cacheTags, 'missing_kv_binding', 'warn')
  } else {
    try {
      const { invalidatedKeys, failedKeys } = await invalidateByTags(ctx.db, ctx.kv, cacheTags)
      if (failedKeys.length > 0) {
        recordCachePurgeFailure(ctx, cacheTags, 'kv_invalidate_partial', 'error')
      } else {
        ctx.invalidatedCacheTags = cacheTags
        if (invalidatedKeys.length > 0) {
          logger.info('cache_invalidation_completed', {
            tags: cacheTags.join(','),
            keysInvalidated: invalidatedKeys.length,
          })
        }
      }
    } catch (err) {
      recordCachePurgeFailure(
        ctx,
        cacheTags,
        'kv_invalidate_threw',
        'error',
        err instanceof Error ? err.message : String(err)
      )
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

    // P3-10 + ticket 8: create-as-published also notifies entry.published
    // subscribers, under its OWN derived id (`${outboxEventId}:published`)
    // carried in both the emit option and metadata — sharing the primary
    // id would collapse it into the entry.created delivery under consumer
    // (eventId, webhookId) dedupe.
    if (
      envelope.type === 'createEntry' &&
      (handlerResult.data as { status?: unknown } | undefined)?.status === 'published'
    ) {
      const derivedPublishedEventId = outboxEventId ? `${outboxEventId}:published` : undefined
      scheduleDeferredWork(
        ctx,
        eventBus.emit(
          'entry.published',
          {
            before: null,
            after: handlerResult.data,
            metadata: derivedPublishedEventId
              ? { ...derived.metadata, outboxEventId: derivedPublishedEventId }
              : derived.metadata,
          },
          derivedPublishedEventId ? { eventId: derivedPublishedEventId } : undefined
        ),
        'webhook_event_emission'
      )
    }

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

  try {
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
  } catch (err) {
    // Record-after-commit (ticket 39, MAIN W5-08 parity): the handler
    // mutation is already committed, so a ledger/audit/outbox write failure
    // must not flip the outcome to INTERNAL_ERROR (callers would retry a
    // committed command). Surface loudly, still report success; direct
    // post-execution emission below still delivers the event.
    logger.error('command_record_failed_after_commit', {
      commandId,
      commandType: envelope.type,
      tenantScope: tenantScope ?? undefined,
      error: err instanceof Error ? err.message : String(err),
    })
    incrementMetric('command_record_failed_total', { type: envelope.type })
  }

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

  if (payload.commands.length > TRANSACTION_MAX_COMMANDS) {
    return {
      commandId: transactionId,
      type: 'transaction',
      status: 'failed',
      error: {
        code: 'VALIDATION_ERROR',
        message: `Transaction commands exceeds maximum of ${TRANSACTION_MAX_COMMANDS}`,
      },
      executedAt: new Date().toISOString(),
    }
  }

  // Aggregate target budget, enforced before validation/execution: subs are
  // individually capped but fan out multiplicatively otherwise.
  {
    let aggregateTargets = 0
    for (const sub of payload.commands as Array<{ type?: unknown; payload?: unknown }>) {
      aggregateTargets += transactionSubTargetCount(sub)
      if (aggregateTargets > TRANSACTION_MAX_TARGET_IDS) break
    }
    if (aggregateTargets > TRANSACTION_MAX_TARGET_IDS) {
      return {
        commandId: transactionId,
        type: 'transaction',
        status: 'failed',
        error: {
          code: 'VALIDATION_ERROR',
          message: `Transaction aggregate targets exceeds maximum of ${TRANSACTION_MAX_TARGET_IDS}`,
        },
        executedAt: new Date().toISOString(),
      }
    }
  }

  for (const [index, subEnvelope] of payload.commands.entries()) {
    const candidate = subEnvelope as Partial<CommandEnvelope> | null
    if (
      !candidate ||
      typeof candidate !== 'object' ||
      Array.isArray(candidate) ||
      typeof candidate.type !== 'string' ||
      typeof candidate.payload !== 'object' ||
      candidate.payload === null
    ) {
      return {
        commandId: transactionId,
        type: 'transaction',
        status: 'failed',
        error: {
          code: 'VALIDATION_ERROR',
          message: `Invalid command envelope at index ${index}`,
        },
        executedAt: new Date().toISOString(),
      }
    }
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

/**
 * Upper bound on aggregate target entries one `transaction` may touch,
 * counted across ALL sub-commands before execution (bulkUpdate counts its
 * raw entryIds; every other sub counts one). Without this cross-sub budget
 * the 100-sub cap and the 100-id bulk cap compose to ~10k writes +
 * snapshots + embeddings from a single authenticated request.
 */
const TRANSACTION_MAX_TARGET_IDS = 500

function transactionSubTargetCount(
  sub: { type?: unknown; payload?: unknown } | null | undefined
): number {
  if (sub && typeof sub === 'object' && sub.type === 'bulkUpdate') {
    const payload = (sub.payload ?? {}) as { entryIds?: unknown; ids?: unknown }
    const ids = Array.isArray(payload.entryIds) ? payload.entryIds : payload.ids
    return Array.isArray(ids) ? ids.length : 0
  }
  return 1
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
  const rawSubEnvelopes = payload.commands as CommandEnvelope[]

  // Sub-envelope actors are caller-controlled JSON. A sub claiming a machine
  // source ('sync'/'scheduler') or a foreign userId must neither bypass the
  // executor gate nor poison processed_commands attribution (MAIN R2-D1):
  // mismatches are denied, and every sub runs under the parent actor.
  for (const [index, sub] of rawSubEnvelopes.entries()) {
    const claimedActor = sub.actor as { userId?: unknown; source?: unknown } | undefined
    if (claimedActor !== undefined) {
      if (
        typeof claimedActor !== 'object' ||
        claimedActor === null ||
        typeof claimedActor.userId !== 'string' ||
        typeof claimedActor.source !== 'string'
      ) {
        const invalidActorResult = await failCommandStage(ctx, transactionId, envelope, tenantScope, {
          code: 'VALIDATION_ERROR',
          message: `Invalid actor on command envelope at index ${index}`,
        })
        return finalizeCommand(hookContext, invalidActorResult)
      }
      if (
        claimedActor.userId !== envelope.actor?.userId ||
        claimedActor.source !== envelope.actor?.source
      ) {
        const forbiddenResult = await failCommandStage(ctx, transactionId, envelope, tenantScope, {
          code: 'FORBIDDEN',
          message: `Transaction sub-command at index ${index} claims actor '${claimedActor.userId}/${claimedActor.source}' which does not match the transaction actor`,
        })
        return finalizeCommand(hookContext, forbiddenResult)
      }
    }
  }
  const subEnvelopes = rawSubEnvelopes.map((sub) => ({ ...sub, actor: envelope.actor }))

  // Executor gate per sub-envelope (actor normalized to the parent's above).
  // Runs after the idempotency claim, so denials terminalize the reservation
  // via failCommandStage — never the top-level forbiddenCommandResult helper.
  for (const subEnvelope of subEnvelopes) {
    const subAuthorization = await authorizeCommandExecution(ctx, subEnvelope)
    if (!subAuthorization.allowed) {
      const deniedResult = await failCommandStage(ctx, transactionId, envelope, tenantScope, {
        code: 'FORBIDDEN',
        message: subAuthorization.message,
      })
      return finalizeCommand(hookContext, deniedResult)
    }
  }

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
  // Executor-side RBAC before any reservation/hook side effects: gated sources
  // ('admin'/'ai'/'sync') must hold a mutation ability regardless of surface.
  const authorization = await authorizeCommandExecution(ctx, envelope)
  if (!authorization.allowed) {
    const denied = await forbiddenCommandResult(ctx, envelope, authorization.message)
    await recordCommandAuditEvent({
      db: ctx.db,
      env: ctx.env,
      tenantScope: ctx.tenantScope ?? scopedTenantScope(ctx),
      envelope,
      result: denied,
    })
    return denied
  }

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
