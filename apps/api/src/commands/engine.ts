import { extractCacheTagsFromCommand, invalidateByTags } from '@/cache/invalidation.service'
import { deepEqualJson } from '@/shared/utils/deep-equal'
import { deriveAiCommandIdempotencyKey } from '@/shared/utils/idempotency-key'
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
import {
  createPreviewReceipt,
  findReceiptCommandIndices,
  markPreviewReceiptConsumed,
  verifyPreviewReceipt,
} from '@/ai/preview-receipt.service'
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
  if (!EXECUTOR_GATED_SOURCES.has(source)) {
    return { allowed: true }
  }
  if (!userId) {
    // A gated source with no actor identity must not skip the RBAC gate.
    // Dry-run previews, transaction sub-commands (parent already authorized,
    // same exemption as the receipt gate), and explicitly trusted
    // in-process harnesses keep the old pass; real top-level execution
    // fails closed (this closes the actorless hole for 'admin'/'sync' too).
    // MAIN parity.
    if (envelope.dryRun || envelope.transactionId || ctx.trustedInternal === true) {
      return { allowed: true }
    }
    return {
      allowed: false,
      message: `Actor userId is required for ${source}-source command execution`,
    }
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
 * transaction sub-denials happen after reservation, so that path releases
 * the fenced slot via failPreHandlerStage instead (R39 P2).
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
  // R34 P3: normalize the 'global' sentinel to null here too — stored
  // forbidden rows previously carried tenantScope='global' (SAAS fixed).
  const tenantScope =
    ctx.tenantScope && ctx.tenantScope !== 'global'
      ? ctx.tenantScope
      : ctx.syncChannel && ctx.syncChannel !== 'global'
        ? ctx.syncChannel
        : null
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
    cancelSchedule: 'entry.schedule_cancelled',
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
  outboxEntries?: OutboxEntry[],
  changeLogEntries?: AuditEntry[]
): Promise<void> {
  const now = new Date().toISOString()
  const hasBatch = typeof (db as unknown as { batch?: unknown }).batch === 'function'
  const pendingOutbox = outboxEntries ?? []

  if (
    hasBatch &&
    ((auditEntries ?? []).length > 0 ||
      pendingOutbox.length > 0 ||
      (changeLogEntries ?? []).length > 0)
  ) {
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
        changeLogEntries: changeLogEntries ?? [],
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
  if ((changeLogEntries ?? []).length > 0) {
    await commandsRepository.insertChangeLogEntries({
      db,
      commandId,
      entries: changeLogEntries as AuditEntry[],
      tenantScope,
      timestamp: now,
    })
  }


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
  changeLogEntries: AuditEntry[]
  now: string
}): Promise<void> {
  const { db, commandId, envelope, status, tenantScope, result, auditEntries, pendingOutbox, changeLogEntries, now } =
    args
  const { auditLog, changeLog, processedCommands, webhookOutbox } =
    await import('@/database/schema')
  const SYNC_CHANGE_TYPE: Record<string, string> = {
    link: 'create',
    unlink: 'delete',
    publish: 'update',
    unpublish: 'update',
    schedulePublish: 'update',
    scheduleUnpublish: 'update',
    cancelSchedule: 'update',
  }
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
  // R9 P2-01 (MAIN parity): never overwrite a terminal ledger row from
  // the batch path — a stale duplicate execution must keep the existing
  // outcome (audit/outbox for this execution still land below).
  let existingRow: { status: string } | null = null
  if (typeof (db as unknown as { select?: unknown }).select === 'function') {
    existingRow = await commandsRepository.findById(db, commandId, tenantScope).catch(() => null)
  }
  const keepExistingOutcome =
    existingRow !== null && existingRow.status !== 'pending' && status !== existingRow.status
  const builders: unknown[] = []
  if (keepExistingOutcome) {
    logger.warn('command_record_ledger_kept', {
      commandId,
      commandType: envelope.type,
      existingStatus: existingRow!.status,
      attemptedStatus: status,
    })
  } else if (
    existingRow !== null &&
    existingRow.status === 'pending' &&
    typeof (baseInsert as unknown as { onConflictDoUpdate?: unknown }).onConflictDoUpdate ===
      'function'
  ) {
    builders.push(
      (baseInsert as unknown as { onConflictDoUpdate: (args: unknown) => unknown }).onConflictDoUpdate({
        target: processedCommands.id,
        set: {
          status,
          result: result ?? null,
          executedAt: now,
        },
      })
    )
  } else {
    builders.push(baseInsert)
  }
  // R28 P3 (A85, SAAS parity): chunk audit inserts at 50 rows.
  // R29 P3 (A21): 12-row chunks stay under the D1 bind ceiling.
  for (let auditOffset = 0; auditOffset < auditEntries.length; auditOffset += 12) {
    builders.push(
      db.insert(auditLog).values(
        auditEntries.slice(auditOffset, auditOffset + 12).map((entry) => ({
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
  // R32 P2 (CMD-F1): changelog rows land in the SAME atomic batch — the
  // separate post-commit write lost sync rows silently on partial failure.
  for (let clogOffset = 0; clogOffset < changeLogEntries.length; clogOffset += 12) {
    builders.push(
      db.insert(changeLog).values(
        changeLogEntries.slice(clogOffset, clogOffset + 12).map((entry) => ({
          id: crypto.randomUUID(),
          entityType: entry.entityType,
          entityId: entry.entityId,
          commandId,
          changeType: SYNC_CHANGE_TYPE[entry.action] ?? entry.action,
          tenantScope,
          payload: entry.changes ?? null,
          timestamp: now,
        }))
      )
    )
  }
  for (const entry of pendingOutbox) {
    builders.push(db.insert(webhookOutbox).values(outboxInsertValues(entry, now)))
  }
  if (builders.length === 0) return
  await (db as unknown as { batch: (q: unknown[]) => Promise<unknown> }).batch(builders)
}


// R42 PE-137: handler failures the caller can fix and retry with the
// same stable idempotency key (bump optimisticVersion after a CAS
// conflict; re-drive a no-rows bulk batch). Terminalizing these poisoned
// the key forever: checkIdempotency replayed the stored failure without
// re-executing. They now release the slot instead (R38 pattern), and
// already-poisoned slots heal on the next retry.
const RETRYABLE_REPLAY_CODES = new Set(['VERSION_CONFLICT', 'BULK_UPDATE_FAILED'])

async function checkIdempotency(
  db: Database,
  commandId: string,
  envelope: CommandEnvelope,
  defaultFailureCode: string,
  tenantScope?: string | null
): Promise<CommandResult | null> {
  try {
    const existing = await commandsRepository.findById(db, commandId, tenantScope)
    if (!existing) return null

    const keyName = envelope.idempotencyKey ?? commandId.replace(/^idem_/, '')

    // An idempotency slot belongs to the actor that reserved it (MAIN parity):
    // without this, two users of one tenant reusing a key suppress each other
    // and the second is handed the first's stored result. Only enforced when
    // BOTH sides name a user (legacy/anonymous rows keep the old path).
    const storedUserId = (existing.actor as { userId?: string } | null)?.userId?.trim() ?? ''
    const callerUserId = envelope.actor?.userId?.trim() ?? ''
    if (storedUserId && callerUserId && storedUserId !== callerUserId) {
      return {
        commandId,
        type: envelope.type,
        status: 'failed',
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: `Idempotency key '${keyName}' belongs to a different actor`,
        },
        executedAt: existing.executedAt,
      }
    }


    const conflict = buildIdempotencyConflict(existing, envelope, keyName, commandId)
    if (conflict) return conflict

    const replay = buildReplayResult(existing, envelope, commandId, defaultFailureCode)
    if (!replay && existing.status === 'failed') {
      const storedCode = ((existing.result as Record<string, unknown> | null)?.error as { code?: string } | undefined)?.code
      if (storedCode && RETRYABLE_REPLAY_CODES.has(storedCode)) {
        try {
          await commandsRepository.deleteCommandSlot({
            db,
            commandId,
            tenantScope,
            expectedExecutedAt: existing.executedAt,
          })
        } catch {}
      }
    }
    return replay
  } catch (err) {
    // MAIN parity: a failed lookup falls through to execution, which can
    // repeat side effects of an already-succeeded command — report it,
    // never swallow it silently.
    logger.error('idempotency_lookup_failed_executing_anyway', {
      commandId,
      commandType: envelope.type,
      error: err instanceof Error ? err.message : String(err),
    })
    incrementMetric('command_idempotency_lookup_failed_total', { type: envelope.type })
  }
  return null
}

type ProcessedCommandRow = {
  commandType: string
  payload: unknown
  status: string
  result: unknown
  executedAt: string
  actor?: unknown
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
    // R6 P2 (MAIN parity): a dry-run outcome must never answer a real run.
    if (!envelope.dryRun) return null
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
    // R42 PE-137: retryable failures miss instead of replaying forever;
    // checkIdempotency (async) deletes the poisoned slot.
    if (storedError && RETRYABLE_REPLAY_CODES.has(storedError.code)) return null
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
  // R33 P2 (#11): 'global' is the mount-scope sentinel, stored scope is
  // null — normalize here or idempotency lookups never match stored rows.
  if (ctx.tenantScope && ctx.tenantScope !== 'global') return ctx.tenantScope
  return ctx.syncChannel && ctx.syncChannel !== 'global' ? ctx.syncChannel : null
}

async function verifyReceiptSafely(
  envelope: CommandEnvelope,
  commandsToVerify: CommandEnvelope[],
  ctx: CommandContext,
  tenantScope: string | null
): Promise<{ valid: true; receiptIndices?: number[] } | { valid: false; message?: string }> {
  if (envelope.dryRun) return { valid: true }
  if (!envelope.previewReceipt) {
    // AI-originated mutations MUST carry a verified preview receipt
    // (MAIN parity). Transaction sub-commands are exempt: the parent
    // transaction envelope's receipt was verified against the sub list.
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
  return verification.valid
    ? { valid: true, receiptIndices: verification.matchedIndices }
    : { valid: false, message: verification.message }
}


/**
 * Verify the preview receipt of a `transaction` envelope against every canonical
 * plan the receipt could legitimately have been minted over (MAIN parity).
 * Primary: the TOP-LEVEL staged array `[parent]` (ai.service stages the
 * transaction envelope itself). Secondary: the sub list (mcp-server replays
 * N staged commands as one synthetic transaction). Both candidates are
 * derived from what is about to execute, so accepting either adds no
 * forgery surface.
 */
async function verifyTransactionReceiptSafely(
  envelope: CommandEnvelope,
  subEnvelopes: CommandEnvelope[],
  ctx: CommandContext,
  tenantScope: string | null
): Promise<Awaited<ReturnType<typeof verifyReceiptSafely>>> {
  const asStagedTransaction = await verifyReceiptSafely(envelope, [envelope], ctx, tenantScope)
  if (asStagedTransaction.valid) return asStagedTransaction
  return verifyReceiptSafely(envelope, subEnvelopes, ctx, tenantScope)
}


/**
 * R7 P1 (MAIN parity): atomic preview-receipt claim — verify is read-only
 * and KV consumption lands after success, so two concurrent executions
 * with different idempotency keys both passed verify and applied the
 * reviewed plan twice. Claim in the ledger (plain INSERT; PK conflict =
 * concurrent holder) between verify and handler execution. Failure
 * releases the claim; success terminalizes it.
 */
function receiptClaimCommandId(tenantScope: string | null, receiptId: string): string {
  return `${tenantScope ?? 'global'}:rcptclaim_${receiptId}`
}

async function claimPreviewReceipt(
  ctx: CommandContext,
  envelope: CommandEnvelope,
  tenantScope: string | null,
  // R8 P1#1: positional claims — subset replays claim only their own
  // index, so siblings from the same plan stay executable.
  indices?: readonly number[]
): Promise<string[] | null> {
  if (!envelope.previewReceipt || envelope.dryRun) return []
  const receiptId = envelope.previewReceipt
  // R8 P2: orphan takeover. A crash between claim and settle leaves a
  // 'pending' slot that wedges the receipt forever (every retry loses the
  // PK race). Mirror the rollback ledger: a stale pending (or any
  // 'failed') slot is reclaimable under its executedAt CAS; a fresh
  // pending or a terminal 'success' still denies the claim.
  // R9 P2-03: return the executedAt token this caller now holds.
  const tryClaim = async (claimId: string): Promise<string | null> => {
    const executedAt = new Date().toISOString()
    try {
      await commandsRepository.reserveCommandSlot({
        db: ctx.db,
        commandId: claimId,
        envelope,
        tenantScope,
        executedAt,
      })
      return executedAt
    } catch {
      // fall through to the takeover check
    }
    try {
      const existing = await commandsRepository.findById(ctx.db, claimId, tenantScope)
      if (!existing || existing.status === 'success') return null
      if (
        existing.status === 'pending' &&
        !commandsRepository.isCommandSlotStale(existing.executedAt)
      ) {
        return null
      }
      const tookOver = await commandsRepository.takeOverStaleCommandSlot({
        db: ctx.db,
        commandId: claimId,
        tenantScope,
        staleExecutedAt: existing.executedAt,
        allowStatuses: [existing.status],
        ignoreStaleness: existing.status === 'failed',
      })
      if (!tookOver) return null
      const held = await commandsRepository.findById(ctx.db, claimId, tenantScope)
      return held?.executedAt ?? null
    } catch {
      return null
    }
  }

  if (indices && indices.length > 0) {
    const claimed: Array<{ claimId: string; token: string }> = []
    for (const index of indices) {
      const claimId = receiptClaimCommandId(tenantScope, `${receiptId}:${index}`)
      const token = await tryClaim(claimId)
      if (!token) {
        for (const held of claimed) {
          await commandsRepository
            .deleteCommandSlot({
              db: ctx.db,
              commandId: held.claimId,
              tenantScope,
              expectedExecutedAt: held.token,
            })
            .catch(() => undefined)
        }
        return null
      }
      claimed.push({ claimId, token })
    }
    return claimed.map((c) => c.token)
  }
  const token = await tryClaim(receiptClaimCommandId(tenantScope, receiptId))
  return token ? [token] : null
}

async function settlePreviewReceiptClaim(
  ctx: CommandContext,
  envelope: CommandEnvelope,
  tenantScope: string | null,
  outcome: 'success' | 'failed',
  indices?: readonly number[],
  // R9 P2-03: executedAt tokens captured at claim time (aligned by index).
  claimTokens?: readonly string[]
): Promise<void> {
  if (!envelope.previewReceipt || envelope.dryRun) return
  const receiptId = envelope.previewReceipt
  const claimIds =
    indices && indices.length > 0
      ? indices.map((index) => receiptClaimCommandId(tenantScope, `${receiptId}:${index}`))
      : [receiptClaimCommandId(tenantScope, receiptId)]
  try {
    for (const claimId of claimIds) {
      if (outcome === 'success') {
        await commandsRepository.insertProcessedCommand({
          db: ctx.db,
          commandId: claimId,
          envelope,
          status: 'success',
          tenantScope,
          result: { previewReceiptClaim: true },
          executedAt: new Date().toISOString(),
        })
      } else {
        await commandsRepository.deleteCommandSlot({
          db: ctx.db,
          commandId: claimId,
          tenantScope,
          expectedExecutedAt: claimTokens?.[claimIds.indexOf(claimId)],
        })
      }
    }
  } catch (err) {
    logger.warn('preview_receipt_claim_settle_failed', {
      outcome,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

const RECEIPT_CLAIM_CONFLICT_MESSAGE =
  'Preview receipt is being consumed by a concurrent execution; retry after it completes'

async function consumeReceiptSafely(
  receiptId: string | undefined,
  kv: KVNamespace | undefined,
  tenantScope: string | null,
  indices?: readonly number[]
): Promise<void> {
  if (!receiptId) return
  try {
    await markPreviewReceiptConsumed(receiptId, kv, tenantScope ?? undefined, indices)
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
  // R32 P2 (CMD-F1): changelog rows land in recordCommand's atomic batch;
  // finalize only announces the committed change.
  publishSyncEvent(
    {
      type: 'change',
      timestamp: new Date().toISOString(),
    },
    ctx.syncChannel
  )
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
  opts?: { cacheTags?: string[]; outboxEventId?: string; receiptIndices?: readonly number[] }
): Promise<void> {
  await consumeReceiptSafely(envelope.previewReceipt, ctx.kv, receiptScope(ctx), opts?.receiptIndices)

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
  // R42 PE-137: retryable failures release the slot (see
  // RETRYABLE_REPLAY_CODES) instead of terminalizing the key.
  if (RETRYABLE_REPLAY_CODES.has(error.code)) {
    await releaseReservedSlot(ctx, commandId, tenantScope)
  } else {
    await recordCommand(ctx.db, commandId, envelope, 'failed', tenantScope, { error })
  }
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
    // R15 P2-3 (MAIN/SAAS parity): bounds rejections keep their 400
    // contract instead of surfacing as 500 DRY_RUN_ERROR; slot cleanup
    // is fenced on the claim-time executedAt (R10 P1-01) so a late
    // failure cannot delete another execution's reservation.
    const boundsRejection = (err as { code?: unknown } | null)?.code === 'BAD_REQUEST'
    const error = boundsRejection
      ? { code: 'BAD_REQUEST', message }
      : { code: 'DRY_RUN_ERROR', message }
    incrementMetric('command_runs_total', { type: envelope.type, status: 'failed' })
    try {
      const held = await commandsRepository.findById(ctx.db, commandId, tenantScope)
      if (held?.status === 'pending') {
        await commandsRepository.deleteCommandSlot({
          db: ctx.db,
          commandId,
          tenantScope,
          expectedExecutedAt: held.executedAt,
        })
      }
    } catch {
      // Best-effort cleanup; never mask the outcome.
    }
    return { error }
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
      // R5 P2 #35: create-as-published also live-emits entry.published
      // (post-execution, below) — that second event needs its OWN durable
      // outbox row (`${outboxEventId}:published`, matching the live emit's
      // derived id) or a crash between commit and emit loses it while
      // entry.created replays fine.
      if (
        envelope.type === 'createEntry' &&
        (handlerResult.data as { status?: unknown } | undefined)?.status === 'published'
      ) {
        const publishedEventId = `${outboxEventId}:published`
        outboxEntries.push({
          eventId: publishedEventId,
          eventType: 'entry.published',
          payload: {
            event: 'entry.published',
            metadata: { ...derived.metadata, outboxEventId: publishedEventId },
            after: derived.after ?? null,
            before: null,
          },
          tenantScope: tenantScope ?? 'global',
          commandId,
        })
      }
    }
  } catch (err) {
    logger.error('webhook_outbox_build_failed', {
      error: err instanceof Error ? err.message : String(err),
    })
  }
  return { outboxEventId, outboxEntries, precomputedCacheTags }
}

async function resolveCommandIdentity(
  envelope: CommandEnvelope,
  contextIdempotencyKey?: string,
  tenantScope?: string | null,
  kv?: KVNamespace,
  db?: Database
): Promise<{ idempotencyKey: string | undefined; commandId: string }> {
  let idempotencyKey = envelope.idempotencyKey || contextIdempotencyKey
  // R5 P2 + R8 P1#1 (MAIN parity): positional receipt slot (was always 0).
  // Dry-runs stay keyless. R25 A05: identical commands hash alike — walk
  // every matching position and take the first free ledger slot.
  if (!idempotencyKey && !envelope.dryRun && envelope.previewReceipt) {
    const candidates = await findReceiptCommandIndices(
      envelope.previewReceipt,
      kv,
      tenantScope ?? undefined,
      envelope
    ).catch(() => [] as number[])
    let receiptIndex = candidates[0] ?? 0
    if (db) {
      for (const index of candidates) {
        const candidateKey = await deriveAiCommandIdempotencyKey(envelope.previewReceipt, index)
        const slotCommandId = tenantScope ? `${tenantScope}:idem_${candidateKey}` : `idem_${candidateKey}`
        const existing = await commandsRepository
          .findById(db, slotCommandId, tenantScope ?? null)
          .catch(() => null)
        if (!existing || existing.status === 'dry_run') {
          receiptIndex = index
          break
        }
      }
    }
    idempotencyKey = await deriveAiCommandIdempotencyKey(envelope.previewReceipt, receiptIndex)
  }
  return {
    idempotencyKey,
    // R6 P1 parity (MAIN idempotencyCommandId): tenant-namespaced slot id —
    // a bare idem_<key> collides across scopes on the PK-only ledger, and
    // the reserveCommandSlot contract already documents the prefix.
    commandId: idempotencyKey
      ? tenantScope
        ? `${tenantScope}:idem_${idempotencyKey}`
        : `idem_${idempotencyKey}`
      : crypto.randomUUID(),
  }
}

function scopedTenantScope(ctx: CommandContext): string | null {
  // R6 P1 parity (MAIN): ctx.tenantScope wins — MCP/imports set tenantScope
  // without syncChannel and must not land in the global partition.
  // R32 P2 (CMD-F2): normalize the DO 'global' scope to null (MAIN parity) —
  // tenantScope='global' changelog matched neither pull partition.
  const scope =
    ctx.tenantScope ?? (ctx.syncChannel && ctx.syncChannel !== 'global' ? ctx.syncChannel : null)
  return scope === 'global' ? null : scope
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

/**
 * Stale-slot takeover (MAIN parity): a `pending` row older than the lease
 * belongs to a crashed/killed invocation — no live holder can still own it.
 * The single-statement CAS in takeOverStaleCommandSlot decides the winner;
 * only the winner executes. Fresh pending rows keep the CONCURRENT_REQUEST
 * answer untouched. Without this, a worker killed between reserve and
 * finalize wedged its idempotency key forever (CONCURRENT_REQUEST forever,
 * sync client burns its retry budget then conflicts).
 */
async function tryTakeOverStaleSlot(args: {
  db: Database
  commandId: string
  envelope: CommandEnvelope
  tenantScope: string | null
  cached: CommandResult
}): Promise<boolean> {
  const { cached } = args
  if (cached.error?.code !== 'CONCURRENT_REQUEST' || typeof cached.executedAt !== 'string') {
    return false
  }
  if (!commandsRepository.isCommandSlotStale(cached.executedAt)) return false
  const won = await commandsRepository
    .takeOverStaleCommandSlot({
      db: args.db,
      commandId: args.commandId,
      tenantScope: args.tenantScope,
      staleExecutedAt: cached.executedAt,
    })
    .catch(() => false)
  if (!won) return false
  logger.warn('command_stale_slot_taken_over', {
    commandId: args.commandId,
    commandType: args.envelope.type,
    tenantScope: args.tenantScope,
    staleExecutedAt: cached.executedAt,
    staleAgeMs: Date.now() - Date.parse(cached.executedAt),
  })
  incrementMetric('command_stale_slot_takeover_total', { type: args.envelope.type })
  return true
}

async function claimIdempotency(
  ctx: CommandContext,
  commandId: string,
  envelope: CommandEnvelope,
  tenantScope: string | null,
  defaultFailureCode: string
): Promise<CommandResult | null> {
  const cached = await checkIdempotency(ctx.db, commandId, envelope, defaultFailureCode, receiptScope(ctx))
  if (cached) {
    // R6 P2 (MAIN parity): reclaim a terminal dry_run slot for a real run.
    if (cached.status === 'dry_run' && !envelope.dryRun && typeof cached.executedAt === 'string') {
      const won = await commandsRepository
        .takeOverStaleCommandSlot({
          db: ctx.db,
          commandId,
          tenantScope,
          staleExecutedAt: cached.executedAt,
          allowStatuses: ['dry_run'],
          ignoreStaleness: true,
        })
        .catch(() => false)
      if (won) {
        logger.warn('command_dry_run_slot_reclaimed', { commandId, commandType: envelope.type, tenantScope })
        incrementMetric('command_dry_run_slot_reclaim_total', { type: envelope.type })
        return null
      }
      return (await checkIdempotency(ctx.db, commandId, envelope, defaultFailureCode, receiptScope(ctx))) ?? cached
    }
    if (await tryTakeOverStaleSlot({ db: ctx.db, commandId, envelope, tenantScope, cached })) {
      return null
    }
    return cached
  }

  try {
    // R4 P2: PLAIN INSERT reservation (MAIN R6-D parity). The upserting
    // insertProcessedCommand made both racers "hold" the slot, so concurrent
    // same-key submissions double-applied the handler.
    await commandsRepository.reserveCommandSlot({
      db: ctx.db,
      commandId,
      envelope,
      tenantScope,
      executedAt: new Date().toISOString(),
    })
  } catch {
    const concurrent = await checkIdempotency(ctx.db, commandId, envelope, defaultFailureCode, receiptScope(ctx))
    if (
      concurrent &&
      (await tryTakeOverStaleSlot({ db: ctx.db, commandId, envelope, tenantScope, cached: concurrent }))
    ) {
      return null
    }
    if (concurrent) return concurrent
    // R6 P2: a dry_run row is invisible to checkIdempotency for real runs —
    // reclaim it via CAS instead of failing closed forever.
    if (!envelope.dryRun) {
      const existingRow = await commandsRepository
        .findById(ctx.db, commandId, tenantScope)
        .catch(() => null)
      if (existingRow?.status === 'dry_run') {
        const won = await commandsRepository
          .takeOverStaleCommandSlot({
            db: ctx.db,
            commandId,
            tenantScope,
            staleExecutedAt: existingRow.executedAt as string,
            allowStatuses: ['dry_run'],
            ignoreStaleness: true,
          })
          .catch(() => false)
        if (won) {
          logger.warn('command_dry_run_slot_reclaimed', { commandId, commandType: envelope.type, tenantScope })
          incrementMetric('command_dry_run_slot_reclaim_total', { type: envelope.type })
          return null
        }
      }
    }
    // R6 P1: reserve threw but no concurrent row is visible — the ledger is
    // unhealthy (or the row vanished). Fail closed (MAIN reserveIdempotencySlot
    // parity) instead of falling through to execute unreserved.
    return failedResult(commandId, envelope.type, {
      code: 'IDEMPOTENCY_CONFLICT',
      message: 'Idempotency slot could not be reserved; retry the command',
    })
  }
  return null
}

/**
 * R38 P2: release a pre-handler failure's idempotency reservation instead
 * of terminalizing it as 'failed' (MAIN parity). Stored failures replay
 * forever via checkIdempotency, so unknown-command / invalid-receipt
 * rejections (never reached a handler, often client-fixable) poisoned the
 * key permanently. Fenced on the pending row's executedAt.
 */
async function releaseReservedSlot(
  ctx: CommandContext,
  commandId: string,
  tenantScope: string | null
): Promise<void> {
  try {
    const held = await commandsRepository.findById(ctx.db, commandId, tenantScope)
    if (held?.status === 'pending') {
      await commandsRepository.deleteCommandSlot({
        db: ctx.db,
        commandId,
        tenantScope,
        expectedExecutedAt: held.executedAt,
      })
    }
  } catch {
    // Best-effort cleanup; never mask the outcome.
  }
}

async function failPreHandlerStage(
  ctx: CommandContext,
  commandId: string,
  envelope: CommandEnvelope,
  tenantScope: string | null,
  error: { code: string; message: string },
  slotReserved: boolean
): Promise<CommandResult> {
  if (slotReserved) {
    await releaseReservedSlot(ctx, commandId, tenantScope)
    return failedResult(commandId, envelope.type, error)
  }
  return failCommandStage(ctx, commandId, envelope, tenantScope, error)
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
  tenantScope: string | null,
  receiptIndices?: readonly number[]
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
      outboxEntries,
      handlerResult.auditEntries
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
    // R10 P1-02: retry the full record once, then terminalize with a
    // bare ledger write. Leaving the slot 'pending' lets a post-lease
    // takeover RE-EXECUTE the committed handler (duplicate effects);
    // a bare success row (audit/outbox lost, loudly logged) is the
    // lesser evil by a wide margin.
    try {
      await recordCommand(
        ctx.db,
        commandId,
        envelope,
        'success',
        tenantScope,
        handlerResult.data,
        handlerResult.auditEntries,
        outboxEntries,
        handlerResult.auditEntries
      )
    } catch (retryErr) {
      await commandsRepository
        .insertProcessedCommand({
      db: ctx.db,
      commandId,
      envelope,
      status: 'success',
      tenantScope,
      result: handlerResult.data,
      executedAt: new Date().toISOString(),
        })
        .catch((fallbackErr: unknown) => {
      logger.error('command_record_fallback_failed', {
        commandId,
        commandType: envelope.type,
        tenantScope: tenantScope ?? undefined,
        error: fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
      })
        })
      logger.error('command_record_retry_failed', {
        commandId,
        commandType: envelope.type,
        error: retryErr instanceof Error ? retryErr.message : String(retryErr),
      })
    }
  }

  await handlePostExecution(ctx, envelope, commandId, handlerResult, tenantScope, {
    cacheTags: precomputedCacheTags,
    outboxEventId: outboxEntries.length > 0 ? outboxEventId : undefined,
    receiptIndices,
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
    ? await checkIdempotency(ctx.db, commandId, envelope, 'COMMAND_FAILED', receiptScope(ctx))
    : null
  // R7 P2 (MAIN parity): own-pending CONCURRENT_REQUEST must fall through
  // so the slot terminalizes as INTERNAL_ERROR instead of wedging 5m.
  if (replay && replay.error?.code !== 'CONCURRENT_REQUEST') return replay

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
  const tenantScope = scopedTenantScope(ctx)
  const { idempotencyKey, commandId } = await resolveCommandIdentity(envelope, ctx.idempotencyKey, tenantScope, ctx.kv, ctx.db)
  const hookContext = buildPluginHookContext(ctx, envelope)
  await runPluginHookSafely('beforeCommand', hookContext)

  if (idempotencyKey) {
    const claimed = await claimIdempotency(ctx, commandId, envelope, tenantScope, 'COMMAND_FAILED')
    if (claimed) return finalizeCommand(hookContext, claimed)
  }

  const handler = handlers[envelope.type]
  if (!handler) {
    const unknown = await failPreHandlerStage(
      ctx, commandId, envelope, tenantScope,
      {
        code: 'UNKNOWN_COMMAND',
        message: `No handler registered for command type '${envelope.type}'`,
      },
      Boolean(idempotencyKey)
    )
    return finalizeCommand(hookContext, unknown)
  }

  const receiptCheck = await verifyReceiptSafely(envelope, [envelope], ctx, receiptScope(ctx))
  if (!receiptCheck.valid) {
    const rejected = await failPreHandlerStage(
      ctx, commandId, envelope, tenantScope,
      {
        code: 'INVALID_PREVIEW_RECEIPT',
        message: receiptCheck.message ?? 'Preview receipt verification failed',
      },
      Boolean(idempotencyKey)
    )
    return finalizeCommand(hookContext, rejected)
  }

  const receiptIndices = receiptCheck.receiptIndices
  // R7 P1: claim the receipt atomically before any handler runs.
  const claimTokens = await claimPreviewReceipt(ctx, envelope, tenantScope, receiptIndices)
  if (!claimTokens) {
    const rejected = await failPreHandlerStage(
      ctx, commandId, envelope, tenantScope,
      {
        code: 'INVALID_PREVIEW_RECEIPT',
        message: RECEIPT_CLAIM_CONFLICT_MESSAGE,
      },
      Boolean(idempotencyKey)
    )
    return finalizeCommand(hookContext, rejected)
  }

  if (envelope.dryRun) {
    const dryRun = await dryRunOutcome(ctx, envelope, commandId, tenantScope)
    return finalizeCommand(hookContext, dryRun)
  }

  let outcome: CommandResult
  try {
    outcome = await invokeCommandHandler(ctx, envelope, handler, commandId, tenantScope, receiptIndices)
  } catch (err) {
    outcome = await handleCommandThrow(ctx, envelope, commandId, tenantScope, idempotencyKey, err)
  }
  await settlePreviewReceiptClaim(ctx, envelope, tenantScope, outcome.status === 'success' ? 'success' : 'failed', receiptIndices, claimTokens)
  return finalizeCommand(hookContext, outcome)
}

function summarizeSubResults(subResults: CommandResult[], totalCommands?: number) {
  return {
    subResults: subResults as unknown as Record<string, unknown>[],
    // R15 P3-1 (MAIN parity): report the SUBMITTED count so a transaction
    // aborted early (short subResults) cannot claim a smaller total.
    totalCommands: totalCommands ?? subResults.length,
    completedCommands: subResults.filter((r) => r.status === 'success').length,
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
  parentDryRun: boolean | undefined,
  // R5 P2 (MAIN R7-F1 parity): sub-slots derive as `<parentKey>:<index>` so a
  // replayed transaction finds each committed sub instead of re-running it.
  parentIdempotencyKey?: string
): Promise<{ subResults: CommandResult[]; allSucceeded: boolean }> {
  const subResults: CommandResult[] = []
  let allSucceeded = true

  for (const [index, subEnvelope] of subEnvelopes.entries()) {
    const enrichedEnvelope: CommandEnvelope = {
      ...subEnvelope,
      dryRun: parentDryRun ? true : subEnvelope.dryRun,
      transactionId,
      previewReceipt: undefined,
      ...(parentIdempotencyKey
        ? { idempotencyKey: `${parentIdempotencyKey}:${index}` }
        : {}),
    }

    const result = await executeSingleCommand(ctx, enrichedEnvelope)
    subResults.push(result)

    // R7 P1 (MAIN parity): only 'success' advances an executing saga — a
    // 'dry_run' sub persists nothing, so counting it as success reported a
    // transaction that mutated nothing, spent the receipt, and dropped the
    // sub silently. Under an explicit parent preview dry_run IS terminal.
    const terminal = result.status === 'success' || (parentDryRun === true && result.status === 'dry_run')
    if (!terminal) {
      allSucceeded = false
      break // Stop executing remaining commands on first non-terminal outcome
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
      const cached = await checkIdempotency(ctx.db, transactionId, envelope, 'TRANSACTION_FAILED', receiptScope(ctx))
      // R7 P2: own-pending CONCURRENT must not mask the saga record failure.
      if (cached && cached.error?.code !== 'CONCURRENT_REQUEST') return cached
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
  allSucceeded: boolean,
  preview?: { diff: Record<string, unknown>[]; previewReceipt?: string },
  previewRequested?: boolean
): CommandResult {
  return {
    commandId: transactionId,
    type: 'transaction',
    status,
    data: summary,
    diff: preview?.diff,
    previewReceipt: preview?.previewReceipt,
    error: allSucceeded
      ? undefined
      : {
          code: 'TRANSACTION_FAILED',
          message:
            status === 'dry_run' || preview || previewRequested
              ? `Transaction preview failed: ${summary.failedCommands} command(s) were rejected. Nothing was applied — this was a preview.`
              : `Transaction failed: ${summary.failedCommands} command(s) failed. Note: D1 does not support rollback — completed sub-commands were persisted.`,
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
  const tenantScope = scopedTenantScope(ctx)
  const { idempotencyKey, commandId: transactionId } = await resolveCommandIdentity(
    envelope,
    ctx.idempotencyKey,
    tenantScope,
    ctx.kv,
    ctx.db
  )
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
  if (invalid) {
    // R5 P2 + R39 P2 (MAIN parity): release the reserved slot on
    // pre-execution failure — returning bare wedged the key at 'pending'
    // (CONCURRENT_REQUEST), terminalizing 'failed' replay-poisoned it.
    const failed = await failPreHandlerStage(ctx, transactionId, envelope, tenantScope, {
      code: invalid.error?.code ?? 'VALIDATION_ERROR',
      message: invalid.error?.message ?? 'Invalid transaction payload',
    }, Boolean(idempotencyKey))
    return finalizeCommand(hookContext, failed)
  }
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
        const invalidActorResult = await failPreHandlerStage(ctx, transactionId, envelope, tenantScope, {
          code: 'VALIDATION_ERROR',
          message: `Invalid actor on command envelope at index ${index}`,
        }, Boolean(idempotencyKey))
        return finalizeCommand(hookContext, invalidActorResult)
      }
      // R27 P2 (contract kept): the strict userId+source compare stays —
      // legitimate receipt replays are re-owned to the server actor at
      // mint (preview-receipt.service stores normalized envelopes) and at
      // the ai.service/MCP replay boundaries before reaching the engine,
      // so a mismatch here is a genuine spoof claim, not a staged replay.
      if (
        claimedActor.userId !== envelope.actor?.userId ||
        claimedActor.source !== envelope.actor?.source
      ) {
        const forbiddenResult = await failPreHandlerStage(ctx, transactionId, envelope, tenantScope, {
          code: 'FORBIDDEN',
          message: `Transaction sub-command at index ${index} claims actor '${claimedActor.userId}/${claimedActor.source}' which does not match the transaction actor`,
        }, Boolean(idempotencyKey))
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
      const deniedResult = await failPreHandlerStage(ctx, transactionId, envelope, tenantScope, {
        code: 'FORBIDDEN',
        message: subAuthorization.message,
      }, Boolean(idempotencyKey))
      return finalizeCommand(hookContext, deniedResult)
    }
  }

  const receiptCheck = await verifyTransactionReceiptSafely(envelope, subEnvelopes, ctx, receiptScope(ctx))
  if (!receiptCheck.valid) {
    const rejected = await failPreHandlerStage(ctx, transactionId, envelope, tenantScope, {
      code: 'INVALID_PREVIEW_RECEIPT',
      message: receiptCheck.message ?? 'Preview receipt verification failed',
    }, Boolean(idempotencyKey))
    return finalizeCommand(hookContext, rejected)
  }

  const receiptIndices = receiptCheck.receiptIndices
  // R7 P1: claim the transaction receipt before any sub executes.
  const claimTokens = await claimPreviewReceipt(ctx, envelope, tenantScope, receiptIndices)
  if (!claimTokens) {
    const rejected = await failPreHandlerStage(ctx, transactionId, envelope, tenantScope, {
      code: 'INVALID_PREVIEW_RECEIPT',
      message: RECEIPT_CLAIM_CONFLICT_MESSAGE,
    }, Boolean(idempotencyKey))
    return finalizeCommand(hookContext, rejected)
  }

  const { subResults, allSucceeded } = await runSubCommands(
    ctx,
    subEnvelopes,
    transactionId,
    envelope.dryRun,
    idempotencyKey
  )
  const status = resolveTransactionStatus(allSucceeded, envelope.dryRun)
  const summary = summarizeSubResults(subResults, subEnvelopes.length)

  // R7 P2 (MAIN parity): a previewed transaction mints an execution receipt
  // over the PARENT envelope — the primary staging shape
  // verifyTransactionReceiptSafely tries first — and flattens the per-sub
  // previews into one index-prefixed diff. Without this the tx preview
  // receipt was dead: per-sub receipts are minted over enriched sub
  // envelopes (previewReceipt stripped) and never verify on replay.
  const previewed =
    envelope.dryRun === true && allSucceeded && subResults.every((r) => r.status === 'dry_run')
  let previewReceiptId: string | undefined
  let aggregatedDiff: Record<string, unknown>[] | undefined
  if (previewed) {
    aggregatedDiff = []
    for (const [index, subResult] of subResults.entries()) {
      for (const entry of subResult.diff ?? []) {
        aggregatedDiff.push({ ...entry, field: `[${index}].${String(entry.field ?? '')}` })
      }
    }
    try {
      const receipt = await createPreviewReceipt({
        commands: [envelope],
        userId: envelope.actor.userId,
        tenantId: receiptScope(ctx) ?? undefined,
        kv: ctx.kv,
      })
      previewReceiptId = receipt.receiptId
    } catch (receiptErr) {
      logger.warn('transaction_preview_receipt_failed', {
        transactionId,
        error: receiptErr instanceof Error ? receiptErr.message : String(receiptErr),
      })
    }
  }
  const storedSummary = previewed
    ? { ...summary, diff: aggregatedDiff, previewReceipt: previewReceiptId }
    : summary

  // R10 P1-01: a previewed (dry-run) transaction that failed frees its
  // slot instead of terminalizing the key as 'failed'.
  let replayed: CommandResult | null = null
  if (!(envelope.dryRun && status === 'failed')) {
    replayed = await recordTransactionStage(
    ctx,
    envelope,
    transactionId,
    tenantScope,
    status,
    storedSummary as TransactionSummary,
    idempotencyKey
    )
  } else {
    const held = await commandsRepository.findById(ctx.db, transactionId, tenantScope).catch(() => null)
    if (held?.status === 'pending') {
      await commandsRepository
        .deleteCommandSlot({
          db: ctx.db,
          commandId: transactionId,
          tenantScope,
          expectedExecutedAt: held.executedAt,
        })
        .catch(() => undefined)
    }
  }
  await settlePreviewReceiptClaim(ctx, envelope, tenantScope, allSucceeded && !envelope.dryRun ? 'success' : 'failed', receiptIndices, claimTokens)
  if (replayed) return finalizeCommand(hookContext, replayed)

  if (allSucceeded && !envelope.dryRun) {
    await consumeReceiptSafely(envelope.previewReceipt, ctx.kv, receiptScope(ctx), receiptIndices)
  }

  return finalizeCommand(
    hookContext,
    buildTransactionResult(
      transactionId,
      status,
      summary,
      allSucceeded,
      previewed ? { diff: aggregatedDiff ?? [], previewReceipt: previewReceiptId } : undefined,
      envelope.dryRun === true
    )
  )
}


export async function executeCommand(
  ctx: CommandContext,
  rawEnvelope: CommandEnvelope
): Promise<CommandResult> {
  // Defense in depth: transactionId is engine-internal (set only on the
  // sub-commands handleTransaction constructs). A caller-supplied top-level
  // transactionId must never inherit the sub-command exemptions in the
  // actorless/receipt gates, whatever surface forwarded the envelope.
  const envelope: CommandEnvelope =
    rawEnvelope.transactionId &&
    rawEnvelope.type !== 'transaction' &&
    // The one legitimate top-level correlation is ai.service's receipt-id
    // carrier (source 'ai' with a real actor userId; static-key MCP alike).
    // Anything else — above all an actorless gated source — is a forgery
    // attempt against the sub-command exemptions and is stripped.
    !(rawEnvelope.actor?.source === 'ai' && rawEnvelope.actor?.userId)
      ? { ...rawEnvelope, transactionId: undefined }
      : rawEnvelope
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
