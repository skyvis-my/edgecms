import { extractCacheTagsFromCommand, invalidateByTags } from '@/cache/invalidation.service'
import { cdnPurgeService } from '@/cache/cdn-purge.service'
import { deepEqualJson } from '@/shared/utils/deep-equal'
import { logger } from '@/observability/logger'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import type { EntryRow } from '@/entries/entries.repository'
import { incrementMetric } from '@/observability/metrics'
import type { PluginHookContext } from '@/plugins/plugin-hooks'
import { pluginRegistry } from '@/plugins/plugin-registry'
import { TRANSACTION_MAX_COMMANDS, type CommandEnvelope, type CommandResult } from '@edgecms/schemas/commands'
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
  isUniqueConstraintViolation,
  outboxInsertValues,
  outboxRepository,
  type OutboxEntry,
} from '@/webhooks/outbox.repository'
import { relayOutbox } from '@/webhooks/outbox-relay'
import { scheduleDeferredWork } from './deferred-work'
import { buildMessagesForEvent, type WebhookQueueMessage } from '@/webhooks/queue-producer'
import {
  commandsRepository,
  COMMAND_IDEMPOTENCY_STALE_LEASE_MS,
  trimAuditChanges,
} from './commands.repository'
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
  /**
   * R2-D3: true when the request boundary resolved the principal as a
   * super admin via the configured SUPER_ADMIN_EMAILS allowlist.
   *
   * R7-F2: this is now the SAME signal the HTTP boundary grants on. Since R6-F
   * auth/api-security.plugin.ts resolves the email grant through the object form
   * of isSuperAdminEmail, which requires `emailVerified === true`
   * (auth/super-admin.ts). commands/commands.controller.ts used to produce this
   * flag through the DEPRECATED tombstone string overload -- always `false` --
   * so an allowlisted owner with a viewer/null persisted role passed the HTTP
   * gate and was denied here. It now passes
   * `isSuperAdminEmail(superAdminEmailSubject(user), ...)` like every other
   * super-admin surface, so boundary and engine agree, and the flag means
   * exactly "a boundary asserted the email grant WITH verification evidence".
   * Producers that cannot state verification evidence (no `emailVerified` on
   * their actor) must leave this unset: the gate fails closed.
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
  /**
   * Entry ids already scheduled for RAG (re)indexing under this context (one
   * request / one transaction saga). Transaction subs share the context
   * object, so without this set a multi-sub transaction re-embeds the same
   * published entry once per sub. Lazily created by the entry handlers.
   */
  ragReindexScheduledIds?: Set<string>
  syncChannel?: string
  idempotencyKey?: string
  requestMeta?: {
    requestId?: string
    pathname?: string
    method?: string
  }
  invalidatedCacheTags?: string[]
  /**
   * R9-rho: tags whose cache invalidation could NOT be confirmed (the KV purge
   * threw, reported per-key failures, or was never attempted for lack of a KV
   * binding). The controller maps this to the `X-Cache-Purge-Failed[-Tags]`
   * response headers so a successful mutation can never present as a clean
   * purge certification when the purge did not happen.
   */
  cachePurgeFailedTags?: string[]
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

/**
 * Upper bound on the sub-commands a single `transaction` envelope may carry.
 *
 * The value is single-sourced from @edgecms/schemas/commands, where the same
 * constant sets the TypeBox `maxItems` on transactionPayload: before, the schema
 * and the engine each held their own `= 100`, so raising one silently left the
 * other as the real limit (and the runtime check, not the schema, produced the
 * error shape callers saw).
 *
 * Rationale for 100: it matches MAX_PUSH_COMMANDS (sync/sync.controller.ts:20)
 * and ENTRY_BATCH_MAX_IDS (entries/entries.repository.ts:17) -- the batched D1
 * paths already cap one mutation unit at 100 ids, and the saga here is one
 * mutation unit too. Each sub-command costs several sequential D1 round-trips
 * inside a single Workers request, and D1 cannot roll a partial saga back (see
 * handleTransaction), so an uncapped list trades a wall-clock abort for a torn
 * prefix with no audit rows.
 */
export { TRANSACTION_MAX_COMMANDS }

/**
 * Upper bound on aggregate target entries one `transaction` may touch, counted
 * across ALL sub-commands before any execution: a `bulkUpdate` sub counts its
 * raw `entryIds` length, every other sub counts one target. The sub-count cap
 * (100) and the per-bulk cap (100 ids) compose to ~10k writes + version
 * snapshots + audit rows + embeddings from a single authenticated request
 * without this cross-sub budget.
 */
export const TRANSACTION_MAX_TARGET_IDS = 500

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
 * principal and therefore require executor-side RBAC.
 *
 * 'sync' belongs here, not with the machine sources: the only producer of
 * `source: 'sync'` in the tree is sync.service.ts:235, which stamps the
 * *authenticated caller's* userId behind `POST /api/admin/sync/push` (guard:
 * `auth: true`, no role check). Treating it as a trusted system flow let a
 * `viewer` run createEntry/updateEntry/deleteEntry through the engine on the
 * exact command types the admin commands endpoint refuses them.
 *
 * Genuinely machine-originated sources ('scheduler' from the Durable Object)
 * and userId-less system envelopes stay exempt; they carry no human principal to
 * authorize.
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
  // R2-D3 / R7-F2: the email-allowlist grant mirrors the HTTP boundary
  // (auth/api-security.plugin.ts), resolved there and threaded through
  // ctx.actorSuperAdminByEmail so both layers agree. Since R7-F2 the producer
  // (commands/commands.controller.ts) passes the object form of
  // isSuperAdminEmail with the actor's `emailVerified`, so ctx.actorSuperAdminByEmail
  // means "a boundary asserted the email grant WITH verification evidence" --
  // an unverified allowlisted address still yields false and is not promoted.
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
 * 2. ctx.actorSuperAdminByEmail: the SUPER_ADMIN_EMAILS signal from the
 *    boundary. Since R7-F2 this is the same object-form grant
 *    auth/api-security.plugin.ts uses -- both require `emailVerified === true`
 *    (isSuperAdminEmail, auth/super-admin.ts) -- so a verified allowlisted owner
 *    whose persisted role is viewer/null is promoted here exactly as they are at
 *    the HTTP gate, and an unverified one is denied by both.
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
          // Denied-but-quiet would look identical to "this role has no grants"
          // when an operator is debugging why a custom role got blocked.
          logger.warn('executor_custom_permissions_unavailable', {
            role: customRole,
            reason: perms.error?.code ?? 'unknown',
          })
        }
      } catch (error) {
        // Custom grant lookup failed: evaluate built-in abilities only. That is
        // fail-closed for a custom role (it loses the admin abilities), so the
        // only risk is a silent availability loss — make it visible.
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
 * intent); falls back to sequential inserts on mock drivers. For an
 * idempotency-keyed command the processed row already exists as this
 * execution's 'pending' reservation, so the batch finalizes it with an
 * upsert rather than inserting a second time.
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
      // The engine pre-reserves this exact id as 'pending' before handlers run
      // (executeSingleCommand), so a bare INSERT conflicts on every keyed
      // command and the "atomic commit" branch never committed: it degraded to
      // sequential repository writes plus one warn per command. Finalize the
      // reservation inside the batch instead, carrying the repository's
      // pending->terminal guard so a row that already belongs to another
      // execution cannot be rewritten.
      const processedRow = {
        id: commandId,
        commandType: envelope.type,
        payload: envelope.payload,
        actor: envelope.actor,
        result: result ?? null,
        status,
        tenantScope,
        executedAt: now,
      }
      // A double may expose `batch` without `select` or conflict-upsert support;
      // when the guard cannot be expressed, the insert keeps its plain shape.
      const processedBuilder = db.insert(processedCommands).values(processedRow) as unknown as {
        onConflictDoUpdate?: (args: unknown) => unknown
      }
      let existing: { status: string } | null = null
      if (typeof (db as unknown as { select?: unknown }).select === 'function') {
        existing = await commandsRepository.findById(db, commandId, tenantScope)
      }
      const builders: unknown[] = []
      const keepExistingOutcome =
        existing !== null && existing.status !== 'pending' && status !== existing.status
      if (keepExistingOutcome) {
        // Mirrors the repository path: the ledger row stays as recorded, while
        // the audit and outbox intent for this execution still lands.
        logger.warn('command_record_ledger_kept', {
          commandId,
          commandType: envelope.type,
          existingStatus: existing!.status,
          attemptedStatus: status,
        })
      } else if (
        existing !== null &&
        existing.status === 'pending' &&
        typeof processedBuilder.onConflictDoUpdate === 'function'
      ) {
        builders.push(
          processedBuilder.onConflictDoUpdate!({
            target: processedCommands.id,
            set: { status, result: result ?? null, executedAt: now },
          })
        )
      } else {
        builders.push(processedBuilder)
      }
      if ((auditEntries ?? []).length > 0) {
        builders.push(
          db.insert(auditLog).values(
            (auditEntries ?? []).map((entry) => ({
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
      return
    } catch (err) {
      // C2-CMD-CAPS: the batch above is the atomic commit of processed_commands +
      // audit + webhook outbox. Falling through to the sequential repository path
      // is a durability-relevant degradation (the outbox row can now land without
      // its command row), so it is surfaced instead of swallowed. Control flow and
      // the returned outcome are unchanged.
      logger.warn('command_record_batch_fallback', {
        commandId,
        commandType: envelope.type,
        auditCount: (auditEntries ?? []).length,
        outboxCount: pendingOutbox.length,
        error: err instanceof Error ? err.message : String(err),
      })
      incrementMetric('command_record_batch_fallback_total', { type: envelope.type })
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

    /*
     * An idempotency slot belongs to the actor that reserved it, not to the tenant.
     * Identity is (tenant-scoped row id, commandType, payload) — which does NOT
     * include `envelope.actor.userId` — so before this check two users of one tenant
     * who reused a key suppressed each other's mutation and the second one was handed
     * the first one's stored `result` in the response. That was latent while `/push`
     * envelopes reached the engine keyless (round 5 made keys reachable, and keys are
     * now also derived from client-visible command ids), and a `createEntry` result is
     * an entry id.
     *
     * Only enforced when BOTH sides name a user: legacy rows and genuinely anonymous
     * or machine envelopes carry no userId, and refusing those would break the
     * first-user bootstrap flow and the global (unscoped) channel.
     */
    const storedUserId = (existing.actor as { userId?: string } | null)?.userId?.trim() ?? ''
    const callerUserId = envelope.actor?.userId?.trim() ?? ''
    if (storedUserId && callerUserId && storedUserId !== callerUserId) {
      return {
        commandId,
        type: envelope.type,
        status: 'failed',
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          // Deliberately does not name the original actor or echo their id.
          message: `Idempotency key '${keyName}' belongs to a different actor`,
        },
        executedAt: existing.executedAt,
      }
    }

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
  } catch (error) {
    // Deliberately not fail-closed: deployments whose ledger table is absent must
    // still execute. But the window this opens is real -- if the read failed for a
    // command that already succeeded, execution below repeats its side effects
    // (webhooks, change-log rows, cache invalidation), so it is reported rather
    // than swallowed. Whether to fail closed here is an availability trade-off
    // recorded for the owner, not a silent default.
    logger.error('idempotency_lookup_failed_executing_anyway', {
      commandId,
      commandType: envelope.type,
      error: error instanceof Error ? error.message : String(error),
    })
    incrementMetric('command_idempotency_lookup_failed_total', { type: envelope.type })
  }
  return null
}

/**
 * True for `checkIdempotency`'s CONCURRENT_REQUEST answer whose `executedAt`
 * (the still-pending row's own stamp) is older than the takeover lease.
 *
 * Used at BOTH pre-reserve sites and in `reserveIdempotencySlot`'s catch. The
 * pre-check sites must not short-circuit on such a result: a wedged key has to
 * fall through to the reservation, whose conflict path attempts the takeover.
 * Fresh `pending` rows never qualify, so live concurrent requests keep getting
 * CONCURRENT_REQUEST exactly as R6-D designed. An unparseable stamp never
 * qualifies either -- degrade toward D's guarantee, not toward a takeover.
 */
function isStaleConcurrentResult(result: CommandResult): boolean {
  const stamp = result.executedAt
  return (
    result.error?.code === 'CONCURRENT_REQUEST' &&
    typeof stamp === 'string' &&
    commandsRepository.isCommandSlotStale(stamp)
  )
}

/**
 * Reserve the `processed_commands` slot for one idempotency-keyed execution,
 * before any handler runs. Shared by `executeSingleCommand` and
 * `handleTransaction`.
 *
 * Mechanism, stated precisely: mutual exclusion is enforced by the PRIMARY-KEY
 * constraint on `processed_commands.id`, because `reserveCommandSlot` is a plain
 * INSERT. For two concurrent writers of the same (tenantScope, idempotencyKey)
 * exactly one INSERT commits; the other throws a SQLite constraint error
 * (SQLITE_CONSTRAINT / "UNIQUE constraint failed: processed_commands.id") and
 * takes the `catch` below. The reservation is deliberately NOT
 * `ON CONFLICT DO UPDATE`: an upsert makes the conflicting write succeed, so
 * both racers would hold `slotReserved` and both would mutate. Before R6-E-D
 * reservation and finalization shared that upsert path, which made the collision
 * handling described here unreachable.
 *
 * Outcomes:
 * - `{ reserved: true }` -- this caller holds the slot and may execute. Either
 *   its INSERT committed, or it won a `takeOverStaleCommandSlot` CAS against a
 *   `pending` row older than COMMAND_IDEMPOTENCY_STALE_LEASE_MS (R6-E-W: without
 *   that takeover, R6-D's real mutual exclusion turns a crashed invocation's
 *   orphan row into a permanently wedged key). Only `pending` rows are eligible,
 *   the takeover is one statement so simultaneous claimers yield one winner, and
 *   the takeover of a live slot is bounded by the lease arithmetic documented at
 *   the constant (5 minutes >= any possible Worker invocation).
 * - `{ result }` -- this caller must NOT execute. Either the slot's row is
 *   readable and `checkIdempotency` produced its stored outcome / IDEMPOTENCY_
 *   CONFLICT / CONCURRENT_REQUEST, the caller LOST a takeover race (it then
 *   re-reads and returns the current holder's outcome or CONCURRENT_REQUEST),
 *   or the slot was lost to a row this request could not read yet (D1
 *   replication lag or a failing lookup). The last case is fail-closed with
 *   CONCURRENT_REQUEST: executing would be the exact duplicate this ledger
 *   exists to prevent, and the caller's retry observes the winner's terminal row.
 * - `{ reserved: false }` -- the INSERT failed for a NON-constraint reason
 *   (ledger table absent, D1 unavailable). Callers keep checkIdempotency's
 *   documented availability trade-off (its own catch logs
 *   `idempotency_lookup_failed_executing_anyway`: a deployment without a usable
 *   ledger still executes) and proceed without a held slot; nothing
 *   deduplicates that execution, so it is logged and metered rather than silent.
 */
async function reserveIdempotencySlot(params: {
  db: Database
  commandId: string
  envelope: CommandEnvelope
  tenantScope: string | null
  idempotencyKey: string
  defaultFailureCode: string
}): Promise<{ reserved: boolean } | { result: CommandResult }> {
  const { db, commandId, envelope, tenantScope, idempotencyKey, defaultFailureCode } = params

  try {
    await commandsRepository.reserveCommandSlot({
      db,
      commandId,
      envelope,
      tenantScope,
      executedAt: new Date().toISOString(),
    })
    return { reserved: true }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)

    // Lost the race: the winner's row is normally readable here, and this returns
    // its stored outcome (or CONCURRENT_REQUEST while it is still 'pending').
    const concurrent = await checkIdempotency(
      db,
      commandId,
      envelope,
      defaultFailureCode,
      tenantScope,
      idempotencyKey
    )
    if (concurrent) {
      // R6-E-W: stale-slot takeover. The row is 'pending', the retry is
      // type/payload/actor-compatible (else checkIdempotency had answered
      // IDEMPOTENCY_CONFLICT), and its executedAt is older than the lease, so no
      // live invocation can still own it. Attempt the single-statement CAS; only
      // its winner executes, and the takeover is logged + metered (a silent
      // takeover is not acceptable). Fresh `pending` rows keep R6-D's answer
      // untouched: CONCURRENT_REQUEST.
      if (isStaleConcurrentResult(concurrent)) {
        const won = await commandsRepository.takeOverStaleCommandSlot({
          db,
          commandId,
          tenantScope,
          staleExecutedAt: concurrent.executedAt as string,
        })
        if (won) {
          logger.warn('command_stale_slot_taken_over', {
            commandId,
            commandType: envelope.type,
            tenantScope,
            staleExecutedAt: concurrent.executedAt,
            staleAgeMs: Date.now() - Date.parse(concurrent.executedAt as string),
            takeoverLeaseMs: COMMAND_IDEMPOTENCY_STALE_LEASE_MS,
          })
          incrementMetric('command_stale_slot_takeover_total', { type: envelope.type })
          return { reserved: true }
        }
        // Lost the takeover race: never execute. Re-read and hand back the
        // CURRENT holder's outcome (its fresh reservation -> CONCURRENT_REQUEST,
        // or a terminal outcome it already committed -> the stored result).
        const holderOutcome = await checkIdempotency(
          db,
          commandId,
          envelope,
          defaultFailureCode,
          tenantScope,
          idempotencyKey
        )
        return { result: holderOutcome ?? concurrent }
      }
      return { result: concurrent }
    }

    if (isUniqueConstraintViolation(error)) {
      logger.error('command_slot_held_by_other_request', {
        commandId,
        commandType: envelope.type,
        error: message,
      })
      incrementMetric('command_concurrent_requests_total', { type: envelope.type })
      return {
        result: {
          commandId,
          type: envelope.type,
          status: 'failed',
          error: {
            code: 'CONCURRENT_REQUEST',
            message: `Command with idempotency key '${idempotencyKey}' is currently processing`,
          },
          executedAt: new Date().toISOString(),
        },
      }
    }

    logger.error('command_slot_reserve_failed_executing_anyway', {
      commandId,
      commandType: envelope.type,
      error: message,
    })
    incrementMetric('command_slot_reserve_failed_total', { type: envelope.type })
    return { reserved: false }
  }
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

/**
 * R9-rho: record that the KV cache invalidation for `tags` could NOT be
 * confirmed (throw, per-key failures, or never attempted). Accumulates across
 * transaction subs (Set-deduped) so a later successful sub cannot erase the
 * failure signal, and emits the operator-facing log + metric in the idiom the
 * rollback path already uses (`rollback_cache_invalidation_failed` /
 * `_skipped` with a reason).
 */
function recordCachePurgeFailure(
  ctx: CommandContext,
  commandType: string,
  tags: string[],
  reason: 'missing_kv_binding' | 'kv_invalidate_partial' | 'kv_invalidate_threw',
  attribution: Record<string, unknown>,
  level: 'warn' | 'error'
): void {
  const merged = new Set([...(ctx.cachePurgeFailedTags ?? []), ...tags])
  ctx.cachePurgeFailedTags = [...merged]
  incrementMetric('command_cache_purge_unconfirmed_total', { reason, command: commandType })
  const event = reason === 'missing_kv_binding' ? 'cache_invalidation_skipped' : 'cache_invalidation_failed'
  if (level === 'warn') {
    logger.warn(event, { reason, tagCount: tags.length, ...attribution })
  } else {
    logger.error(event, { reason, tagCount: tags.length, ...attribution })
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
    // R9-rho: the certification must follow the attempt, never precede it. This
    // block used to assign `ctx.invalidatedCacheTags = cacheTags` BEFORE calling
    // invalidateByTags and never retract it on failure, so commands.controller.ts
    // emitted Cache-Tag-Purge / X-Cache-Tag-Purge / CF-Cache-Purge headers
    // asserting a purge that threw, half-failed, or was never attempted. The
    // mutation itself is already committed: failures never change the command
    // result (no 5xx pretending the write failed), they remove the certification
    // and add the explicit failure marker instead.
    const purgeAttribution: Record<string, unknown> = {
      commandType: envelope.type,
      commandId,
      tenantScope: ctx.tenantScope ?? tenantScope ?? null,
      requestId: ctx.requestMeta?.requestId ?? null,
    }
    if (!ctx.kv) {
      // Not attempted: with no KV binding nothing was invalidated.
      recordCachePurgeFailure(
        ctx,
        envelope.type,
        cacheTags,
        'missing_kv_binding',
        {
          ...purgeAttribution,
          detail: 'no KV binding: snapshots stay reachable until TTL; edge stays stale until CDN purge/TTL',
        },
        'warn'
      )
    } else {
      try {
        // Scoped to the command's tenant id (`commands.controller.ts` sets it from
        // `tenantCtx.tenant.id`, the same kind `cache_tags.tenant_id` holds). Without
        // it one tenant's publish purges another tenant's hot snapshots. The local
        // `tenantScope` fallback is deliberately NOT used here: it can carry
        // `ctx.syncChannel`, whose values are channel names, not tenant ids, and a
        // wrong-kind predicate would silently narrow the purge instead of widening it.
        const { invalidatedKeys, failedKeys } = await invalidateByTags(ctx.db, ctx.kv, cacheTags, {
          tenantScope: ctx.tenantScope,
        })
        const failures = failedKeys ?? []
        if (failures.length > 0) {
          // Per-tuple KV bumps failed INSIDE the helper (it swallows them to keep
          // invalidating the rest). A tag resolves to many snapshot keys and the
          // helper reports failures per key, so failures cannot be attributed to
          // individual tags without an extra query — withhold certification for
          // the whole attempted set rather than certify a partial purge.
          recordCachePurgeFailure(
            ctx,
            envelope.type,
            cacheTags,
            'kv_invalidate_partial',
            {
              ...purgeAttribution,
              failedKeys: failures.length,
              detail: 'one or more snapshot version counters did not move; stale snapshots remain reachable',
            },
            'error'
          )
        } else {
          ctx.invalidatedCacheTags = cacheTags
          if (invalidatedKeys.length > 0) {
            logger.info('cache_invalidation_completed', {
              invalidatedKeys: invalidatedKeys.length,
              tags: cacheTags.join(', '),
            })
          }
        }
      } catch (err) {
        recordCachePurgeFailure(
          ctx,
          envelope.type,
          cacheTags,
          'kv_invalidate_threw',
          {
            ...purgeAttribution,
            error: err instanceof Error ? err.message : String(err),
          },
          'error'
        )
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
  // mutations. See `reserveIdempotencySlot` for the mechanism (primary-key
  // constraint on processed_commands.id, plain INSERT, never an upsert).
  // R6-E-W: a CONCURRENT_REQUEST backed by a row PAST the takeover lease does
  // NOT short-circuit here -- falling through to the reservation is what routes
  // a wedged key through `takeOverStaleCommandSlot` on the conflict path.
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
    if (cached && !isStaleConcurrentResult(cached)) return finalize(cached)

    const slot = await reserveIdempotencySlot({
      db: ctx.db,
      commandId,
      envelope,
      tenantScope,
      idempotencyKey,
      defaultFailureCode: 'COMMAND_FAILED',
    })
    if ('result' in slot) return finalize(slot.result)
    slotReserved = slot.reserved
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
        // Record-after-commit (W5-08): the handler mutation is already
        // committed, so a ledger/audit/outbox write failure must not flip
        // the outcome to INTERNAL_ERROR — the caller would retry a
        // committed command (duplicate effects, scheduler INVALID_TRANSITION
        // loops). Surface loudly and still report success; post-execution
        // direct emission below still delivers the event.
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
 *
 * D5: `dryRun` on the PARENT transaction envelope is a preview. It is propagated
 * to every sub-command (a sub can never switch it off) so no sub reaches its
 * mutation handler, and the outcome is reported honestly as `status: 'dry_run'`
 * — never `success`, which would claim an applied saga — with the aggregated
 * per-sub diff and a freshly minted receipt for the later `dryRun: false`
 * execution. Callers that do not set the flag (scheduler/Durable-Object
 * transitions, sync push) keep executing exactly as before.
 */
function transactionSubTargetCount(sub: CommandEnvelope): number {
  if (sub && sub.type === 'bulkUpdate') {
    const payload = sub.payload as { entryIds?: unknown; ids?: unknown }
    const ids = Array.isArray(payload.entryIds) ? payload.entryIds : payload.ids
    return Array.isArray(ids) ? ids.length : 0
  }
  return 1
}

async function handleTransaction(
  ctx: CommandContext,
  envelope: CommandEnvelope
): Promise<CommandResult> {
  const idempotencyKey = envelope.idempotencyKey || ctx.idempotencyKey
  const tenantScope = ctx.syncChannel && ctx.syncChannel !== 'global' ? ctx.syncChannel : null
  // D5: the ONLY flag that may put a transaction into preview mode. Sub-level
  // `dryRun` cannot turn it off (see the saga loop), and the scheduler/DO
  // transition callers never set it, so their transactions keep executing.
  const previewRequested = envelope.dryRun === true
  // Receipts are minted and verified under the same scope expression
  // (`verifyTransactionReceiptSafely` below passes `ctx.tenantScope ?? tenantScope`);
  // using the sync-channel value alone would mint a receipt the replay then
  // rejects with TENANT_MISMATCH whenever a caller sets ctx.tenantScope.
  const receiptTenantScope = ctx.tenantScope ?? tenantScope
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

  // Idempotency pre-reserve for transactions (same protocol as
  // executeSingleCommand): reserve the transactionId as 'pending' before running
  // sub-commands so a concurrent identical transaction cannot also reach the saga
  // loop. `reserveIdempotencySlot` performs the reservation as a plain INSERT, so
  // the race is arbitrated by the primary-key constraint on
  // processed_commands.id -- one writer's INSERT commits, the other's throws and
  // gets the winner's row back (CONCURRENT_REQUEST while it is still 'pending').
  // It is not an upsert; an upsert used to be what ran here, so every racer
  // believed it held the slot and both reached the saga loop.
  // R6-E-W: a stale-lease CONCURRENT_REQUEST falls through to the reservation
  // instead of returning here, so a crashed saga's orphan row can be taken over
  // (single-statement CAS, one winner) rather than wedging the key forever.
  if (idempotencyKey) {
    const cached = await checkIdempotency(
      ctx.db,
      transactionId,
      envelope,
      'TRANSACTION_FAILED',
      tenantScope,
      idempotencyKey
    )
    if (cached && !isStaleConcurrentResult(cached)) return finalize(cached)

    const slot = await reserveIdempotencySlot({
      db: ctx.db,
      commandId: transactionId,
      envelope,
      tenantScope,
      idempotencyKey,
      defaultFailureCode: 'TRANSACTION_FAILED',
    })
    if ('result' in slot) return finalize(slot.result)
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

  // C2-CMD-CAPS: bound the fan-out BEFORE anything is inspected or executed.
  // Every caller reaches this function (HTTP commands controller, MCP replay,
  // Durable-Object scheduler, sync push) and none of them size-checks the list,
  // so the cap lives here rather than at one boundary.
  if (rawCommands.length > TRANSACTION_MAX_COMMANDS) {
    return failTransaction({
      code: 'VALIDATION_ERROR',
      message: `Transaction commands exceeds maximum of ${TRANSACTION_MAX_COMMANDS}`,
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

  // Aggregate target budget, enforced before authorization/execution: subs
  // are individually capped but fan out multiplicatively otherwise.
  let aggregateTargets = 0
  for (const sub of commands) {
    aggregateTargets += transactionSubTargetCount(sub)
    if (aggregateTargets > TRANSACTION_MAX_TARGET_IDS) break
  }
  if (aggregateTargets > TRANSACTION_MAX_TARGET_IDS) {
    return failTransaction({
      code: 'VALIDATION_ERROR',
      message: `Transaction aggregate targets exceeds maximum of ${TRANSACTION_MAX_TARGET_IDS}`,
    })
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
    //
    // D5: the parent's preview intent is contagious — every sub of a previewed
    // transaction runs `executeSingleCommand`'s dry-run pathway, which computes
    // a diff and persists nothing. It is one-way: a sub cannot switch the
    // parent's preview off, and `dryRun` is deliberately NOT written into
    // `commands` (verified against the receipt above, and hashed from
    // `payload.commands` by every minter), so the parent/sub-form receipt hash
    // is unchanged. A sub's own `dryRun` survives untouched when the parent is
    // executing, because the D3 saga pin relies on it short-circuiting.
    const enrichedEnvelope: CommandEnvelope = {
      ...subEnvelope,
      transactionId,
      idempotencyKey: idempotencyKey
        ? `${idempotencyKey}:${index}`
        : subEnvelope.idempotencyKey,
      previewReceipt: undefined,
      dryRun: previewRequested ? true : subEnvelope.dryRun,
    }

    const result = await executeSingleCommand(ctx, enrichedEnvelope)
    subResults.push(result)

    // Only 'success' advances an executing saga: a 'dry_run' sub persists
    // nothing, so counting it as success would report a transaction that
    // mutated nothing. Under an explicit parent preview 'dry_run' IS the
    // expected outcome — anything else is a real failure of the plan.
    const terminal = result.status === 'success' || (previewRequested && result.status === 'dry_run')
    if (!terminal) {
      allSucceeded = false
      break // Stop executing remaining commands on first non-terminal outcome
    }
  }

  // A previewed transaction that ran every sub to a non-mutating outcome is
  // neither 'success' (nothing was applied) nor 'failed' (nothing went wrong).
  const previewed =
    previewRequested && allSucceeded && subResults.every((r) => r.status === 'dry_run')
  const status: 'success' | 'failed' | 'dry_run' = previewed
    ? 'dry_run'
    : allSucceeded
      ? 'success'
      : 'failed'

  // Flatten the per-sub previews into the transaction diff so the caller sees
  // the whole plan. Index-prefixed like bulkUpdate's `[entryId].field`
  // convention, so equal field names from different subs stay attributable.
  const aggregatedDiff: Record<string, unknown>[] = []
  for (const [index, result] of subResults.entries()) {
    for (const entry of result.diff ?? []) {
      aggregatedDiff.push({ ...entry, field: `[${index}].${String(entry.field ?? '')}` })
    }
  }

  // Mint the execution receipt over the PARENT envelope — the same primary
  // staging shape `verifyTransactionReceiptSafely` tries first, so the later
  // `dryRun: false` replay of this exact plan verifies. `canonicalizeCommandEnvelopes`
  // ignores `dryRun`/`previewReceipt`, so the flag flip cannot diverge the hash.
  let previewReceiptId: string | undefined
  if (previewed) {
    try {
      const receipt = await createPreviewReceipt({
        commands: [envelope],
        userId: envelope.actor.userId,
        tenantId: receiptTenantScope ?? undefined,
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

  // Record the transaction itself as a processed command
  // (compensating action note: sub-command effects persist; see saga comment above)
  try {
    await recordCommand(
      ctx.db,
      transactionId,
      envelope,
      status,
      tenantScope,
      {
        subResults: subResults as unknown as Record<string, unknown>[],
        totalCommands: commands.length,
        completedCommands: subResults.filter((r) => r.status === 'success').length,
        failedCommands: subResults.filter((r) => r.status === 'failed').length,
        ...(previewed
          ? { diff: aggregatedDiff as unknown as Record<string, unknown>, previewReceipt: previewReceiptId }
          : {}),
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

  if (previewed) {
    incrementMetric('command_runs_total', { type: 'transaction', status: 'dry_run' })
  }

  // Consume transaction preview receipt upon overall success. A preview never
  // spends the receipt it was asked to produce — the caller still needs it to
  // execute the reviewed plan.
  if (status === 'success') {
    await consumeReceiptSafely(envelope.previewReceipt, ctx.kv, ctx.tenantScope ?? tenantScope)
  }

  return finalize({
    commandId: transactionId,
    type: 'transaction',
    status,
    data: {
      subResults: subResults as unknown as Record<string, unknown>[],
      totalCommands: commands.length,
      completedCommands: subResults.filter((r) => r.status === 'success').length,
      failedCommands: subResults.filter((r) => r.status === 'failed').length,
    },
    diff: previewed ? aggregatedDiff : undefined,
    previewReceipt: previewReceiptId,
    error: allSucceeded
      ? undefined
      : {
          code: 'TRANSACTION_FAILED',
          message: previewRequested
            ? `Transaction preview failed: ${subResults.filter((r) => r.status === 'failed').length} command(s) were rejected. Nothing was applied — this was a preview.`
            : `Transaction failed: ${subResults.filter((r) => r.status !== 'success').length} command(s) did not complete successfully. Note: D1 does not support rollback — completed sub-commands were persisted.`,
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
  // Global-mount normalization: HTTP/MCP/sync/AI boundaries on the global
  // mount have no tenantCtx and materialize tenantScope as undefined.
  // Entry/collection repositories fail closed on undefined, which broke
  // every global-partition engine write. The partition name is 'global',
  // matching the asset/webhook defaults. Tenant-mounted callers always
  // carry a real tenant id, so they are unaffected. actorTenantId is
  // deliberately NOT normalized: it means "the actor's tenant", which
  // stays absent on the global mount.
  if (!ctx.tenantScope) {
    ctx.tenantScope = 'global'
  }
  // Executor-side RBAC: authenticated-principal envelopes ('admin'/'ai'/'sync')
  // must hold a mutation ability regardless of which surface invoked the
  // engine. Machine sources and userId-less system flows stay exempt.
  const authorization = await authorizeCommandExecution(ctx, envelope)
  if (!authorization.allowed) {
    return forbiddenCommandResult(ctx, envelope, authorization.message)
  }

  if (envelope.type === 'transaction') {
    return handleTransaction(ctx, envelope)
  }

  return executeSingleCommand(ctx, envelope)
}
