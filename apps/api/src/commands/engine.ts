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
  createAuthorizationAbility,
  type AuthorizationPrincipal,
  type DbPermission,
} from '@/auth/authorization'
import { hasSuperAdminRole } from '@/auth/super-admin'
import { rbacService } from '@/auth/rbac.service'
import { usersRepository } from '@/users/users.repository'
import {
  outboxInsertValues,
  outboxRepository,
  type OutboxEntry,
} from '@/webhooks/outbox.repository'
import { relayOutbox } from '@/webhooks/outbox-relay'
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

// ============================================================================
// Types
// ============================================================================

/**
 * Context passed to every command handler.
 *
 * Provides the database connection, actor identity, and optional KV namespace
 * for cache invalidation. KV is optional to support testing without KV bindings.
 */
export type CommandContext = {
  db: Database
  actor: { userId: string; source: string }
  /**
   * Resolved RBAC role of the acting principal (e.g. 'viewer', 'editor',
   * 'admin'). Set at the request boundary (MCP controller) so tool adapters
   * can gate mutations. Absent for internal/trusted callers.
   */
  actorRole?: string
  /**
   * R2-D3: true when the request boundary resolved the principal as a
   * super admin via the configured SUPER_ADMIN_EMAILS allowlist — the same
   * signal auth/api-security.plugin.ts grants on (isSuperAdminEmail +
   * parseSuperAdminEmails from auth/super-admin.ts). Set only by boundaries
   * that have the actor email; the engine honors it so boundary and
   * executor-side RBAC never disagree for email-configured super admins
   * whose persisted DB role is 'viewer'/null.
   */
  actorSuperAdminByEmail?: boolean
  /**
   * R2-D4: explicit opt-in for internal harness contexts whose database
   * cannot resolve actor identity at all (DO replay/test doubles). Replaces
   * the previous implicit `typeof db.select === 'function'` capability
   * probe: without this flag, a context with no boundary role and an
   * unresolvable persisted role FAILS CLOSED (execution denied). Real
   * request boundaries must not set this.
   */
  trustedInternal?: boolean
  tenantScope?: string
  kv?: KVNamespace
  env?: Env
  /**
   * Cloudflare execution context for deferred background work.
   * Threaded from the request handler when `waitUntil` is available
   * (mirrors the assets controller `getDeferredWorkScheduler` pattern).
   * Absent in tests, DO alarm invocations, and non-worker runtimes —
   * use `scheduleDeferredWork` from `./deferred-work`, which falls back
   * to detached `void` execution with caught rejections.
   */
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
   * QRY-05: handlers attach the already-loaded entry row here so later
   * stages (cache-tag extraction, webhooks, follow-up commands reusing the
   * same context) can reuse it instead of re-fetching the same row.
   */
  cachedEntry?: EntryRow | null
}

/**
 * A single audit entry describing one entity-level change.
 */
export type AuditEntry = {
  entityType: string
  entityId: string
  action: string
  changes?: Record<string, unknown>
}

/**
 * The return shape of every command handler.
 */
export type CommandHandlerResult = {
  success: boolean
  data?: Record<string, unknown>
  before?: Record<string, unknown> | null
  error?: { code: string; message: string }
  auditEntries?: AuditEntry[]
}

/**
 * A command handler function signature.
 *
 * Handlers receive the execution context, the command-specific payload,
 * and an optional optimistic version for concurrency control.
 */
export type CommandHandler = (
  ctx: CommandContext,
  payload: Record<string, unknown>,
  optimisticVersion?: number
) => Promise<CommandHandlerResult>

// ============================================================================
// Handler Registry
// ============================================================================

/**
 * Map of command type discriminants to their handler functions.
 *
 * The 'transaction' type is handled separately by the engine itself,
 * so it does not appear in this registry.
 */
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

/**
 * Map command types to webhook event types.
 *
 * Returns the corresponding webhook event type for a given command type.
 * Commands that don't trigger events (e.g., transaction) return null.
 */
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

// ============================================================================
// Executor-side authorization (defense in depth)
// ============================================================================

/**
 * Actor sources whose commands are executed on behalf of an authenticated
 * principal and therefore require executor-side RBAC. Internal machine
 * sources ('sync', 'scheduler') and envelopes without a userId are trusted
 * system flows and stay exempt.
 */
const EXECUTOR_GATED_SOURCES = new Set(['admin', 'ai'])

const BUILTIN_EXECUTOR_ROLES = new Set(['viewer', 'editor', 'admin', 'owner', 'member'])

function buildExecutorPrincipal(
  actorId: string,
  role: string | undefined,
  superAdminByEmail = false
): AuthorizationPrincipal {
  // R2-D3: the email-allowlist grant is the same signal the HTTP boundary
  // (auth/api-security.plugin.ts) evaluates; here it is resolved at the
  // boundary via isSuperAdminEmail/parseSuperAdminEmails and threaded
  // through ctx.actorSuperAdminByEmail so both layers agree.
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
      // Unknown / custom role: no built-in abilities. Custom DB grants are
      // layered on below when a tenant scope is available.
      return { actorId }
  }
}

/**
 * Authorize a command envelope inside the engine, independent of the HTTP
 * boundary. Every registered command type is a mutation, so the principal
 * must hold `mutate` on the admin API ability (global or tenant).
 *
 * Decision order for gated sources:
 * 1. ctx.actorRole resolved at the request boundary (e.g. MCP controller).
 * 2. ctx.actorSuperAdminByEmail: the same SUPER_ADMIN_EMAILS signal the
 *    HTTP boundary grants on (auth/api-security.plugin.ts).
 * 3. Persisted user role (mirrors auth/rbac resolveFallbackRole: persisted
 *    role, then first-user bootstrap admin).
 *
 * Fail-closed: an unresolvable role or a failing role lookup denies the
 * command. Harness contexts whose database cannot resolve identity at all
 * (DO replay/test doubles) must opt in explicitly via ctx.trustedInternal;
 * trust is never inferred from the absence of a db.select capability.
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
  let customPermissions: DbPermission[] | undefined
  if (
    role &&
    ctx.actorSuperAdminByEmail !== true &&
    !BUILTIN_EXECUTOR_ROLES.has(role) &&
    !hasSuperAdminRole(role) &&
    ctx.tenantScope
  ) {
    try {
      const perms = await rbacService.getEffectivePermissions(ctx.db, ctx.tenantScope, role)
      if (perms.success) {
        customPermissions = perms.data
      } else {
        // Denied-but-quiet would look identical to "this role has no grants"
        // when an operator is debugging why a custom role got blocked.
        logger.warn('executor_custom_permissions_unavailable', {
          role,
          reason: perms.error?.code ?? 'unknown',
        })
      }
    } catch (error) {
      // Custom grant lookup failed: evaluate built-in abilities only. That is
      // fail-closed for a custom role (it loses the admin abilities), so the
      // only risk is a silent availability loss — make it visible.
      logger.warn('executor_custom_permissions_lookup_failed', {
        role,
        error: error instanceof Error ? error.message : String(error),
      })
      incrementMetric('executor_custom_permissions_lookup_failed_total')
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
 * Build (and best-effort audit) a FORBIDDEN result for a denied TOP-LEVEL
 * envelope. Uses a fresh commandId — never the idempotency slot — so a
 * later retry by a principal whose role was upgraded is not poisoned by
 * the cached denial. This is safe only because executeCommand runs this
 * gate BEFORE any 'pending' reservation exists (the reservation happens
 * inside executeSingleCommand/handleTransaction). Transaction sub-envelope
 * denials occur AFTER handleTransaction reserved the transactionId slot, so
 * that path must NOT use this helper: it terminalizes the reservation via
 * its own failTransaction path instead (leaving the slot 'pending' sticks
 * every retry at CONCURRENT_REQUEST).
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

// ============================================================================
// Engine Core
// ============================================================================

/**
 * Record a processed command and its audit entries in D1.
 *
 * Uses db.batch() when available so the processed row + audit rows + webhook
 * outbox rows land together (H1: the outbox row is the durable webhook
 * intent); falls back to sequential inserts on mock drivers.
 */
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
      const { auditLog, processedCommands, webhookOutbox } = await import('@/database/schema')
      const processedBuilder = db.insert(processedCommands).values({
        id: commandId,
        commandType: envelope.type,
        payload: envelope.payload,
        actor: envelope.actor,
        result: result ?? null,
        status,
        tenantScope,
        executedAt: now,
      })
      const builders: unknown[] = [processedBuilder]
      if ((auditEntries ?? []).length > 0) {
        builders.push(
          db.insert(auditLog).values(
            (auditEntries ?? []).map((entry) => ({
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
      return
    } catch {
      // Fall through to repository path below.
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
      // Outbox is best-effort durability: never flip a committed mutation
      // to failed because the intent-log write failed.
      logger.warn('webhook_outbox_enqueue_failed', {
        eventId: entry.eventId,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
}

/**
 * Record change log entries for successful command execution.
 *
 * Called after successful command execution (non-dry-run) to populate the
 * change_log table for cursor-based sync. Each audit entry from the command
 * handler is converted into a change log entry that clients can pull.
 */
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

/**
 * Check if a command has already been processed with the same idempotency key.
 * If yes, return the cached result directly. If conflicts are detected, return IDEMPOTENCY_CONFLICT.
 *
 * The lookup is tenant-scoped: without it, a caller-supplied idempotency key is
 * a cross-tenant read primitive (the stored result and commandType of another
 * tenant come back in the response) and a mutation-suppression vector (tenant B
 * reserving a key first makes tenant A's command conflict and never execute).
 * A row owned by another tenant must be indistinguishable from "no such
 * command", so the caller proceeds to normal execution.
 */
async function checkIdempotency(
  db: Database,
  commandId: string,
  envelope: CommandEnvelope,
  defaultFailureCode: string,
  tenantScope: string | null,
  idempotencyKey: string
): Promise<CommandResult | null> {
  try {
    const existing = await commandsRepository.findById(db, commandId, tenantScope)
    if (!existing) return null

    const keyName = envelope.idempotencyKey ?? idempotencyKey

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
  } catch {
    // In case db findById is not supported or fails, proceed to normal execution
  }
  return null
}

async function verifyReceiptSafely(
  envelope: CommandEnvelope,
  commandsToVerify: CommandEnvelope[],
  ctx: CommandContext,
  tenantScope: string | null
): Promise<{ valid: true } | { valid: false; message?: string }> {
  if (envelope.dryRun) return { valid: true }
  if (!envelope.previewReceipt) {
    // AI-originated mutations MUST carry a verified preview receipt.
    // Transaction sub-commands are exempt: the parent transaction envelope's
    // receipt was already verified against the full sub-command list.
    if (envelope.actor.source === 'ai' && !envelope.transactionId) {
      return {
        valid: false,
        message:
          'AI-originated commands require a valid previewReceipt. Preview the command first (dryRun) and execute with the returned receipt.',
      }
    }
    return { valid: true }
  }
  const verification = await verifyPreviewReceipt({
    receiptId: envelope.previewReceipt,
    userId: envelope.actor.userId,
    tenantId: tenantScope ?? undefined,
    kv: ctx.kv,
    commandsToVerify,
  })
  return verification.valid ? { valid: true } : { valid: false, message: verification.message }
}

/**
 * Verify the preview receipt of a `transaction` envelope against every canonical
 * plan the receipt could legitimately have been minted over.
 *
 * Primary contract: receipts are minted over the TOP-LEVEL staged array, which
 * for an AI transaction is `[this parent envelope]` (ai.service.ts stages the
 * transaction envelope itself). Hashing the normalized sub list instead compares
 * `hash([sub])` against `hash([parent])` and denies every staged transaction.
 * `payload.commands` is inside the hashed payload, so the parent form still binds
 * the whole sub plan, and a spoofed sub actor is denied before this runs.
 *
 * Secondary form: a caller that staged N separate commands and replays them as
 * one synthetic transaction (mcp-server.ts builds exactly that envelope) has a
 * receipt whose stored commands ARE the sub list. Both candidates are derived
 * from what is about to execute, so accepting either adds no forgery surface:
 * the executed plan still has to equal the staged plan.
 */
async function verifyTransactionReceiptSafely(
  envelope: CommandEnvelope,
  subEnvelopes: CommandEnvelope[],
  ctx: CommandContext,
  tenantScope: string | null
): Promise<{ valid: true } | { valid: false; message?: string }> {
  const asStagedTransaction = await verifyReceiptSafely(envelope, [envelope], ctx, tenantScope)
  if (asStagedTransaction.valid) return asStagedTransaction
  return verifyReceiptSafely(envelope, subEnvelopes, ctx, tenantScope)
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

/**
 * Derive the webhook event for a successful command.
 *
 * Single source of truth shared by the transactional outbox write
 * (executeSingleCommand success path) and the live eventBus.emit
 * (handlePostExecution), so both carry identical type + metadata.
 * Returns null for commands that trigger no event.
 */
function deriveWebhookEvent(
  envelope: CommandEnvelope,
  commandId: string,
  handlerResult: CommandHandlerResult,
  syncChannel: string | undefined,
  cacheTags: string[],
  outboxEventId?: string,
  requestId?: string
): {
  eventType: EventType
  metadata: Record<string, unknown>
  before: unknown
  after: unknown
} | null {
  const eventType = mapCommandToEvent(envelope.type)
  if (!eventType) return null

  const normalizedSyncChannel = syncChannel?.trim() || 'global'
  const entryData = (handlerResult.data ?? handlerResult.before ?? {}) as Record<string, unknown>
  const entrySlug = typeof entryData.slug === 'string' ? entryData.slug : undefined
  const entryId =
    typeof entryData.id === 'string'
      ? entryData.id
      : typeof envelope.payload.entryId === 'string'
        ? envelope.payload.entryId
        : undefined
  const collectionSlug =
    typeof entryData.collectionSlug === 'string' ? entryData.collectionSlug : undefined

  const revalidatePaths: string[] = []
  if (collectionSlug && entrySlug) {
    revalidatePaths.push(`/${collectionSlug}/${entrySlug}`)
    revalidatePaths.push(`/${collectionSlug}`)
  } else if (entrySlug) {
    revalidatePaths.push(`/${entrySlug}`)
  }

  const payloadRevalidate = envelope.payload.revalidate as
    | boolean
    | { paths?: string[]; tags?: string[] }
    | undefined

  let revalidateInfo:
    | {
        paths: string[]
        tags: string[]
        entryId?: string
        collectionSlug?: string
      }
    | undefined

  if (payloadRevalidate || revalidatePaths.length > 0) {
    const customPaths =
      typeof payloadRevalidate === 'object' && Array.isArray(payloadRevalidate.paths)
        ? payloadRevalidate.paths
        : revalidatePaths
    const customTags =
      typeof payloadRevalidate === 'object' && Array.isArray(payloadRevalidate.tags)
        ? payloadRevalidate.tags
        : cacheTags

    revalidateInfo = {
      paths: customPaths,
      tags: customTags,
      ...(entryId ? { entryId } : {}),
      ...(collectionSlug ? { collectionSlug } : {}),
    }
  }

  return {
    eventType,
    metadata: {
      commandId,
      actor: envelope.actor,
      syncChannel: normalizedSyncChannel,
      ...(outboxEventId ? { outboxEventId } : {}),
      // The queue producer prefers metadata.requestId for the delivery
      // correlationId, so this is what links a webhook back to the HTTP
      // request that caused it instead of to the outbox row.
      ...(requestId ? { requestId } : {}),
      ...(revalidateInfo ? { revalidate: revalidateInfo } : {}),
    },
    before: handlerResult.before ?? null,
    after: handlerResult.data,
  }
}

async function handlePostExecution(
  ctx: CommandContext,
  envelope: CommandEnvelope,
  commandId: string,
  handlerResult: CommandHandlerResult,
  tenantScope: string | null,
  opts?: { cacheTags?: string[]; outboxEventId?: string }
): Promise<void> {
  // 1. Consume preview receipt upon mutation success
  await consumeReceiptSafely(envelope.previewReceipt, ctx.kv, ctx.tenantScope ?? tenantScope)

  // 2. Record change log entries for sync
  if (handlerResult.auditEntries && handlerResult.auditEntries.length > 0) {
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

  // 3. Invalidate affected cache snapshots and edge caches
  let cacheTags: string[] = []
  if (opts?.cacheTags) {
    cacheTags = opts.cacheTags
  } else {
    try {
      cacheTags = await extractCacheTagsFromCommand(
        ctx.db,
        envelope.type,
        envelope.payload,
        tenantScope ?? undefined
      )
    } catch (err) {
      logger.error('cache_tag_extraction_failed', {
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  if (cacheTags.length > 0) {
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
    // Deferred side effect: detached from the response via `waitUntil` when
    // available, otherwise fire-and-forget with caught rejections. Never
    // blocks or fails the committed mutation.
    scheduleDeferredWork(
      ctx,
      cdnPurgeService.purgeCloudflareCacheTags(ctx.env, cacheTags),
      'cdn_cache_purge'
    )
  }

  // 4. Keep webhook listeners alive until they finish queueing the event.
  try {
    const derived = deriveWebhookEvent(
      envelope,
      commandId,
      handlerResult,
      ctx.syncChannel,
      cacheTags,
      opts?.outboxEventId,
      ctx.requestMeta?.requestId
    )
    if (derived) {
      const revalidateInfo = (derived.metadata.revalidate as
        | {
            paths: string[]
            tags: string[]
            entryId?: string
            collectionSlug?: string
          }
        | undefined)

      const dispatch = eventBus.emit(
        derived.eventType,
        { before: derived.before, after: derived.after, metadata: derived.metadata },
        { mode: 'sync' }
      )
      if (ctx.executionCtx) {
        scheduleDeferredWork(ctx, dispatch, 'webhook_event_dispatch')
      } else {
        await dispatch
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
    }
  } catch (err) {
    logger.error('webhook_event_emission_failed', {
      error: err instanceof Error ? err.message : String(err),
    })
  }

  // 5. Best-effort opportunistic outbox sweep: replay crash-orphaned rows
  // (created >60s ago, still pending). Fresh rows are excluded so this never
  // double-sends what the producer listener is about to deliver.
  // Deferred via `waitUntil` when available so the sweep never adds tail
  // latency to the mutation response; detached otherwise.
  scheduleDeferredWork(
    ctx,
    (async () => {
      try {
        const queue = ctx.env?.WEBHOOK_QUEUE as Queue<WebhookQueueMessage> | undefined
        if (queue) {
          await relayOutbox(ctx.db, queue, (event) => buildMessagesForEvent(ctx.db, event), {
            limit: 20,
            staleOnlyMs: 60_000,
          })
        }
      } catch {
        // Best-effort; orphans stay pending for the next sweep.
      }
    })(),
    'outbox_relay_sweep'
  )
}

/**
 * processed_commands id for an idempotency-keyed command.
 *
 * The key namespace is prefixed with the tenant scope so two tenants using the
 * same key can never land on the same primary key: an unprefixed shared id makes
 * the second tenant's reservation either replay the first tenant's outcome or,
 * through the onConflictDoUpdate terminalization path, overwrite their row.
 * The global (unscoped) namespace keeps the historical bare `idem_<key>` id, and
 * commands without an idempotency key keep using a random uuid.
 */
function idempotencyCommandId(tenantScope: string | null, idempotencyKey: string): string {
  return tenantScope ? `${tenantScope}:idem_${idempotencyKey}` : `idem_${idempotencyKey}`
}

/**
 * Execute a single (non-transaction) command.
 *
 * 1. Checks for dry-run mode and computes diff if enabled
 * 2. Otherwise looks up the handler by command type
 * 3. Invokes the handler with context and payload
 * 4. Records the command and audit entries in D1
 * 5. Returns a structured CommandResult
 */
async function executeSingleCommand(
  ctx: CommandContext,
  envelope: CommandEnvelope
): Promise<CommandResult> {
  const idempotencyKey = envelope.idempotencyKey || ctx.idempotencyKey
  const tenantScope = ctx.syncChannel && ctx.syncChannel !== 'global' ? ctx.syncChannel : null
  const commandId = idempotencyKey ? idempotencyCommandId(tenantScope, idempotencyKey) : crypto.randomUUID()
  const pluginHookContext = buildPluginHookContext(ctx, envelope)
  await runPluginHookSafely('beforeCommand', pluginHookContext)

  const finalize = async (result: CommandResult): Promise<CommandResult> => {
    await runPluginHookSafely('afterCommand', {
      ...pluginHookContext,
      commandStatus: result.status,
      commandId: result.commandId,
    })
    return result
  }

  // Idempotency check: if an idempotency key was supplied and this command was already processed,
  // return the cached outcome directly without re-executing mutations.
  // ATM-02: pre-reserve the idempotency slot with 'pending' status BEFORE
  // running handlers, so concurrent identical requests see the reservation
  // (CONCURRENT_REQUEST) instead of both passing the check and duplicating
  // mutations. D1 enforces this via the primary-key constraint on
  // processed_commands.id; collisions fall back to re-reading the winner.
  let slotReserved = false
  if (idempotencyKey) {
    const cached = await checkIdempotency(
      ctx.db,
      commandId,
      envelope,
      'COMMAND_FAILED',
      tenantScope,
      idempotencyKey
    )
    if (cached) return finalize(cached)

    // Pre-reserve idempotency slot with 'pending' status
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
      slotReserved = true
    } catch {
      const concurrent = await checkIdempotency(
        ctx.db,
        commandId,
        envelope,
        'COMMAND_FAILED',
        tenantScope,
        idempotencyKey
      )
      if (concurrent) return finalize(concurrent)
    }
  }

  const handler = handlers[envelope.type]

  if (!handler) {
    const errorResult: CommandResult = {
      commandId,
      type: envelope.type,
      status: 'failed',
      error: {
        code: 'UNKNOWN_COMMAND',
        message: `No handler registered for command type '${envelope.type}'`,
      },
      executedAt: new Date().toISOString(),
    }

    await recordCommand(ctx.db, commandId, envelope, 'failed', tenantScope, {
      error: errorResult.error,
    })
    incrementMetric('command_runs_total', { type: envelope.type, status: 'failed' })

    return finalize(errorResult)
  }

  // Verify preview receipt if supplied for execution.
  // Prefer the explicit tenant scope (ctx.tenantScope) over the sync-channel
  // derivation so receipts minted under a tenant verify correctly even when
  // no syncChannel is set (e.g. MCP command contexts).
  const receiptCheck = await verifyReceiptSafely(envelope, [envelope], ctx, ctx.tenantScope ?? tenantScope)
  if (!receiptCheck.valid) {
    const errorResult: CommandResult = {
      commandId,
      type: envelope.type,
      status: 'failed',
      error: {
        code: 'INVALID_PREVIEW_RECEIPT',
        message: receiptCheck.message ?? 'Preview receipt verification failed',
      },
      executedAt: new Date().toISOString(),
    }
    await recordCommand(ctx.db, commandId, envelope, 'failed', tenantScope, {
      error: errorResult.error,
    })
    incrementMetric('command_runs_total', { type: envelope.type, status: 'failed' })
    return finalize(errorResult)
  }

  // Dry-run pathway: compute diff without executing mutations
  if (envelope.dryRun) {
    try {
      const diff = await computeDiff(ctx, envelope.type, envelope.payload)

      // Generate immutable preview receipt for dry-run commands
      let previewReceiptId: string | undefined
      try {
        const receipt = await createPreviewReceipt({
          commands: [envelope],
          userId: envelope.actor.userId,
          tenantId: tenantScope ?? undefined,
          kv: ctx.kv,
        })
        previewReceiptId = receipt.receiptId
      } catch {
        // Non-blocking for diff calculation
      }

      // Record the dry-run command
      await recordCommand(ctx.db, commandId, envelope, 'dry_run', tenantScope, {
        diff: diff as unknown as Record<string, unknown>,
        previewReceipt: previewReceiptId,
      })
      incrementMetric('command_runs_total', { type: envelope.type, status: 'dry_run' })

      return finalize({
        commandId,
        type: envelope.type,
        status: 'dry_run',
        diff: diff as unknown as Record<string, unknown>[],
        previewReceipt: previewReceiptId,
        executedAt: new Date().toISOString(),
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error'
      // A payload the executing handler would also reject (e.g. more than
      // ENTRY_BATCH_MAX_IDS bulkUpdate ids) keeps its 400 contract here instead
      // of surfacing as a 500 DRY_RUN_ERROR.
      const boundsRejection = (err as { code?: unknown } | null)?.code === 'BAD_REQUEST'
      const error = boundsRejection
        ? { code: 'BAD_REQUEST', message }
        : { code: 'DRY_RUN_ERROR', message }
      if (boundsRejection && slotReserved) {
        // R2-D2 equivalent for the single-command path: a rejection after the
        // 'pending' reservation must terminalize the slot, or every retry of the
        // key reports CONCURRENT_REQUEST forever.
        try {
          await recordCommand(ctx.db, commandId, envelope, 'failed', tenantScope, { error })
        } catch {
          // Audit of the rejection is best-effort; never mask the outcome.
        }
      }
      incrementMetric('command_runs_total', { type: envelope.type, status: 'failed' })
      return finalize({
        commandId,
        type: envelope.type,
        status: 'failed',
        error,
        executedAt: new Date().toISOString(),
      })
    }
  }

  // Normal execution pathway
  try {
    const handlerResult = await handler(ctx, envelope.payload, envelope.optimisticVersion)

    if (handlerResult.success) {
      // ATM-03: persist the mutation outcome (success + audit entries)
      // BEFORE triggering any post-execution side effects (receipt
      // consumption, change-log, cache invalidation, webhooks). Post hooks
      // are best-effort and internally catch their own errors, so a failing
      // side effect can never rewrite a committed mutation as 'failed'.
      //
      // H1: the webhook outbox row lands in the SAME batch as the commit,
      // so a crash between DB commit and queue.sendBatch never loses the
      // webhook — the relay replays the pending row.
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
          outboxEventId,
          ctx.requestMeta?.requestId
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
      return finalize({
        commandId,
        type: envelope.type,
        status: 'success',
        data: handlerResult.data,
        executedAt: new Date().toISOString(),
      })
    }

    // Handler returned failure
    await recordCommand(ctx.db, commandId, envelope, 'failed', tenantScope, {
      error: handlerResult.error,
    })
    incrementMetric('command_runs_total', { type: envelope.type, status: 'failed' })

    return finalize({
      commandId,
      type: envelope.type,
      status: 'failed',
      error: handlerResult.error,
      executedAt: new Date().toISOString(),
    })
  } catch (err) {
    if (idempotencyKey) {
      const cached = await checkIdempotency(
        ctx.db,
        commandId,
        envelope,
        'COMMAND_FAILED',
        tenantScope,
        idempotencyKey
      )
      if (cached) return finalize(cached)
    }

    const message = err instanceof Error ? err.message : 'Unknown error'
    const errorResult: CommandResult = {
      commandId,
      type: envelope.type,
      status: 'failed',
      error: { code: 'INTERNAL_ERROR', message },
      executedAt: new Date().toISOString(),
    }

    try {
      await recordCommand(ctx.db, commandId, envelope, 'failed', tenantScope, {
        error: errorResult.error,
      })
    } catch {
      // If recording fails (e.g. DB issue), still return the error to the caller
    }
    incrementMetric('command_runs_total', { type: envelope.type, status: 'failed' })

    return finalize(errorResult)
  }
}

/**
 * Handle a transaction command — executes sub-commands sequentially as a saga.
 *
 * NON-ATOMIC SAGA (D1 limitation): Cloudflare D1 has no interactive
 * multi-statement transactions with rollback. Sub-commands execute
 * sequentially; on first failure the remaining commands are skipped and
 * already-completed sub-commands are NOT rolled back. Compensating actions
 * (if any) are the responsibility of the caller — e.g. issue inverse
 * commands (delete created entries, unlink created relations) using the
 * returned subResults. Prefer repository-level db.batch() for true atomicity
 * of a fixed set of writes.
 */
async function handleTransaction(
  ctx: CommandContext,
  envelope: CommandEnvelope
): Promise<CommandResult> {
  const idempotencyKey = envelope.idempotencyKey || ctx.idempotencyKey
  const tenantScope = ctx.syncChannel && ctx.syncChannel !== 'global' ? ctx.syncChannel : null
  const transactionId = idempotencyKey ? idempotencyCommandId(tenantScope, idempotencyKey) : crypto.randomUUID()
  const pluginHookContext = buildPluginHookContext(ctx, envelope)
  await runPluginHookSafely('beforeCommand', pluginHookContext)

  const finalize = async (result: CommandResult): Promise<CommandResult> => {
    await runPluginHookSafely('afterCommand', {
      ...pluginHookContext,
      commandStatus: result.status,
      commandId: result.commandId,
    })
    return result
  }

  // Idempotency pre-reserve for transactions (mirrors executeSingleCommand:562):
  // reserve the transactionId as 'pending' before running sub-commands so
  // concurrent identical transactions see CONCURRENT_REQUEST instead of
  // double-executing. PK constraint arbitrates the race.
  if (idempotencyKey) {
    const cached = await checkIdempotency(
      ctx.db,
      transactionId,
      envelope,
      'TRANSACTION_FAILED',
      tenantScope,
      idempotencyKey
    )
    if (cached) return finalize(cached)
    try {
      await commandsRepository.insertProcessedCommand({
        db: ctx.db,
        commandId: transactionId,
        envelope,
        status: 'pending',
        tenantScope,
        result: null,
        executedAt: new Date().toISOString(),
      })
    } catch {
      const concurrent = await checkIdempotency(
        ctx.db,
        transactionId,
        envelope,
        'TRANSACTION_FAILED',
        tenantScope,
        idempotencyKey
      )
      if (concurrent) return finalize(concurrent)
    }
  }

  // R2-D2: every early return after the 'pending' reservation above must
  // terminalize the reserved slot, otherwise the key sticks at
  // CONCURRENT_REQUEST forever (checkIdempotency reports any still-pending
  // row as an in-flight request). Writing the terminal failure into the
  // slot means a retry observes the stored outcome instead of a jam.
  const failTransaction = async (error: {
    code: string
    message: string
  }): Promise<CommandResult> => {
    const errorResult: CommandResult = {
      commandId: transactionId,
      type: 'transaction',
      status: 'failed',
      error,
      executedAt: new Date().toISOString(),
    }
    try {
      await recordCommand(ctx.db, transactionId, envelope, 'failed', tenantScope, { error })
    } catch {
      // Audit of the failure is best-effort; never mask the outcome.
    }
    incrementMetric('command_runs_total', { type: 'transaction', status: 'failed' })
    return finalize(errorResult)
  }

  const payload = envelope.payload as { commands?: unknown }
  const rawCommands = payload.commands

  if (!Array.isArray(rawCommands) || rawCommands.length === 0) {
    return failTransaction({
      code: 'VALIDATION_ERROR',
      message: 'Transaction payload must contain a non-empty "commands" array',
    })
  }

  // R2-D1: validate sub-envelope shape BEFORE executing anything, and
  // normalize every sub-envelope's actor to the PARENT envelope's actor.
  // Sub-envelope actors are caller-controlled JSON (the HTTP body declares
  // payload as a free-form record and the engine receives raw objects from
  // MCP/DO callers too), so a sub claiming an internal machine source
  // ('sync'/'scheduler') or a foreign userId must neither bypass the
  // executor gate nor poison processed_commands audit attribution.
  const commands: CommandEnvelope[] = []
  for (const [index, entry] of (rawCommands as unknown[]).entries()) {
    const candidate = entry as Partial<CommandEnvelope> | null
    if (
      !candidate ||
      typeof candidate !== 'object' ||
      Array.isArray(candidate) ||
      typeof candidate.type !== 'string' ||
      typeof candidate.payload !== 'object' ||
      candidate.payload === null
    ) {
      return failTransaction({
        code: 'VALIDATION_ERROR',
        message: `Invalid command envelope at index ${index}`,
      })
    }
    if (candidate.type === 'transaction') {
      return failTransaction({
        code: 'VALIDATION_ERROR',
        message: `Nested transaction at index ${index} is not supported`,
      })
    }
    if (!handlers[candidate.type]) {
      return failTransaction({
        code: 'VALIDATION_ERROR',
        message: `Unknown command type '${candidate.type}' at index ${index}`,
      })
    }
    const claimedActor = candidate.actor as { userId?: unknown; source?: unknown } | undefined
    if (claimedActor !== undefined) {
      if (
        typeof claimedActor !== 'object' ||
        claimedActor === null ||
        typeof claimedActor.userId !== 'string' ||
        typeof claimedActor.source !== 'string'
      ) {
        return failTransaction({
          code: 'VALIDATION_ERROR',
          message: `Invalid actor on command envelope at index ${index}`,
        })
      }
      if (
        claimedActor.userId !== envelope.actor?.userId ||
        claimedActor.source !== envelope.actor?.source
      ) {
        // Identity-spoofing attempt (e.g. { userId: 'system', source: 'sync' }
        // to dodge executor RBAC). The engine never executes a sub-command
        // under an identity other than the parent transaction's actor.
        return failTransaction({
          code: 'FORBIDDEN',
          message: `Transaction sub-command at index ${index} claims actor '${claimedActor.userId}/${claimedActor.source}' which does not match the transaction actor`,
        })
      }
    }
    commands.push({ ...candidate, actor: envelope.actor } as CommandEnvelope)
  }

  // Sub-commands execute via executeSingleCommand (bypassing the
  // executeCommand top-level gate), so authorize each normalized
  // sub-envelope here as well. After normalization the actor is always the
  // parent's, so this is defense in depth for the gate order, not the
  // spoof defense itself (that is the mismatch denial above).
  for (const subEnvelope of commands) {
    const subAuthorization = await authorizeCommandExecution(ctx, subEnvelope)
    if (!subAuthorization.allowed) {
      return failTransaction({ code: 'FORBIDDEN', message: subAuthorization.message })
    }
  }

  // Verify preview receipt if supplied for transaction. The staged plan may be
  // the parent transaction envelope (what ai.service mints) or the sub list
  // itself (what mcp-server replays); see verifyTransactionReceiptSafely.
  const receiptCheck = await verifyTransactionReceiptSafely(
    envelope,
    commands,
    ctx,
    ctx.tenantScope ?? tenantScope
  )
  if (!receiptCheck.valid) {
    return failTransaction({
      code: 'INVALID_PREVIEW_RECEIPT',
      message: receiptCheck.message ?? 'Preview receipt verification failed',
    })
  }

  const subResults: CommandResult[] = []
  let allSucceeded = true

  for (const [index, subEnvelope] of commands.entries()) {
    // Attach the transaction ID to each sub-command and clear previewReceipt
    // so individual commands do not prematurely consume the transaction
    // receipt. The actor is already the normalized parent actor (R2-D1).
    //
    // Sub-commands must never inherit `ctx.idempotencyKey` (the fallback in
    // executeSingleCommand): the controller sets it from the request's
    // Idempotency-Key header, which is the same key the parent reserved its
    // 'pending' slot under, and the stored commandType is 'transaction' — so
    // every sub would fail checkIdempotency's type comparison with
    // IDEMPOTENCY_CONFLICT and no keyed transaction could execute at all. The
    // parent slot stays authoritative for the saga; subs get deterministic
    // derived keys.
    const enrichedEnvelope: CommandEnvelope = {
      ...subEnvelope,
      transactionId,
      idempotencyKey: idempotencyKey
        ? `${idempotencyKey}:${index}`
        : subEnvelope.idempotencyKey,
      previewReceipt: undefined,
    }

    const result = await executeSingleCommand(ctx, enrichedEnvelope)
    subResults.push(result)

    // Only 'success' advances the saga: a 'dry_run' sub persists nothing, so
    // counting it as success would report a transaction that mutated nothing.
    if (result.status !== 'success') {
      allSucceeded = false
      break // Stop executing remaining commands on first non-success
    }
  }

  const status = allSucceeded ? 'success' : 'failed'

  // Record the transaction itself as a processed command
  // (compensating action note: sub-command effects persist; see saga comment above)
  try {
    await recordCommand(
      ctx.db,
      transactionId,
      envelope,
      status as 'success' | 'failed',
      tenantScope,
      {
        subResults: subResults as unknown as Record<string, unknown>[],
        totalCommands: commands.length,
        completedCommands: subResults.filter((r) => r.status === 'success').length,
        failedCommands: subResults.filter((r) => r.status === 'failed').length,
      }
    )
  } catch (err) {
    if (idempotencyKey) {
      const cached = await checkIdempotency(
        ctx.db,
        transactionId,
        envelope,
        'TRANSACTION_FAILED',
        tenantScope,
        idempotencyKey
      )
      if (cached) return finalize(cached)
    }
    logger.error('transaction_saga_record_failed', {
      transactionId,
      error: err instanceof Error ? err.message : String(err),
    })
  }

  // Consume transaction preview receipt upon overall success
  if (allSucceeded) {
    await consumeReceiptSafely(envelope.previewReceipt, ctx.kv, ctx.tenantScope ?? tenantScope)
  }

  return finalize({
    commandId: transactionId,
    type: 'transaction',
    status: status as 'success' | 'failed',
    data: {
      subResults: subResults as unknown as Record<string, unknown>[],
      totalCommands: commands.length,
      completedCommands: subResults.filter((r) => r.status === 'success').length,
      failedCommands: subResults.filter((r) => r.status === 'failed').length,
    },
    error: allSucceeded
      ? undefined
      : {
          code: 'TRANSACTION_FAILED',
          message: `Transaction failed: ${subResults.filter((r) => r.status !== 'success').length} command(s) did not complete successfully. Note: D1 does not support rollback — completed sub-commands were persisted.`,
        },
    executedAt: new Date().toISOString(),
  })
}

// ============================================================================
// Public API
// ============================================================================

/**
 * Execute a command through the command engine.
 *
 * This is the main entry point for all CMS mutations. It:
 * 1. Routes transaction commands to the transaction handler
 * 2. Routes all other commands to their registered handlers
 * 3. Records execution results and audit entries in D1
 * 4. Returns a structured CommandResult
 *
 * @param ctx - Database connection and actor identity
 * @param envelope - The validated command envelope
 * @returns A CommandResult describing the outcome
 */
export async function executeCommand(
  ctx: CommandContext,
  envelope: CommandEnvelope
): Promise<CommandResult> {
  // Executor-side RBAC: authenticated-principal envelopes ('admin'/'ai')
  // must hold a mutation ability regardless of which surface invoked the
  // engine. Internal sources and userId-less system flows stay exempt.
  const authorization = await authorizeCommandExecution(ctx, envelope)
  if (!authorization.allowed) {
    return forbiddenCommandResult(ctx, envelope, authorization.message)
  }

  if (envelope.type === 'transaction') {
    return handleTransaction(ctx, envelope)
  }

  return executeSingleCommand(ctx, envelope)
}
