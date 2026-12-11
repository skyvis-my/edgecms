import { and, eq, lt } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { auditLog, changeLog, processedCommands } from '@/database/schema'
import { logger } from '@/observability/logger'
import type { CommandEnvelope } from '@edgecms/schemas/commands'

type AuditEntry = {
  entityType: string
  entityId: string
  action: string
  changes?: Record<string, unknown>
}

/**
 * audit_log has NO reader anywhere (no controller, no admin surface — see
 * append-only-retention.service.ts), yet handlers stored the FULL entry row
 * (data JSON included) in `changes` on every command. Trim to identity
 * fields at insert: same row count, a fraction of the bytes. Returns null
 * when nothing summary-shaped remains.
 */
export function trimAuditChanges(
  changes: Record<string, unknown> | undefined | null
): Record<string, unknown> | null {
  if (!changes || typeof changes !== 'object') return null
  const summary: Record<string, unknown> = {}
  for (const key of ['id', 'version', 'status', 'slug']) {
    if (changes[key] !== undefined) summary[key] = changes[key]
  }
  return Object.keys(summary).length > 0 ? summary : null
}

/**
 * Staleness lease for a `pending` idempotency reservation (R6-E-W).
 *
 * R6-D made `reserveCommandSlot` a plain INSERT, so mutual exclusion is real --
 * and a `pending` row left behind by a crashed invocation now wedges its key
 * permanently: every legitimate retry answers CONCURRENT_REQUEST forever. A
 * retry may take the slot over only after it has held it longer than ANY live
 * execution can, i.e. longer than the longest legitimate single-command run.
 *
 * Arithmetic, from the platform ceilings this repo codes against:
 * - One command execution (handler + terminalization) lives entirely inside one
 *   Worker invocation. `apps/api/wrangler.toml` sets no `[limits] max_duration`,
 *   so the default Cloudflare request wall-clock cap (30 s) applies; the
 *   platform's configurable hard ceiling is `max_duration: 300000` = 5 minutes.
 * - The repo budgets to stay inside that: RETENTION_PRUNE_BUDGET.deadlineMs is a
 *   20_000 ms in-invocation hard stop sized "to finish before the Worker
 *   invocation is killed" (runtime/cron-sweeps.ts:44-51), and the batch caps
 *   (TRANSACTION_MAX_COMMANDS = MAX_PUSH_COMMANDS = 100, engine.ts:176-191)
 *   exist so one mutation unit of sequential D1 round-trips fits one invocation.
 * - 5 minutes is therefore >= any possible invocation lifetime: a `pending` row
 *   older than this cannot belong to a still-running execution. It also matches
 *   the repo's two existing reclaim leases for the identical
 *   "crashed claimer's lease expires and is reclaimed" property:
 *   SCHEDULE_INTENT_CLAIM_LEASE_MS and OUTBOX_CLAIM_LEASE_MS are both 5 minutes.
 *
 * Tradeoff, stated plainly: smaller and a slow-but-alive execution can be
 * double-run (the stolen holder's terminalization is not fenced -- see
 * `takeOverStaleCommandSlot`); larger and a wedged key stays wedged longer
 * (worst case: retries see CONCURRENT_REQUEST for up to this long after a
 * crash). 5 minutes buys the platform's own outer bound on double-run risk
 * while self-healing wedges inside one cron generation.
 */
export const COMMAND_IDEMPOTENCY_STALE_LEASE_MS = 5 * 60_000

export const commandsRepository = {
  /**
   * Look up a processed command. When the caller has a tenant scope the
   * predicate must carry it: `id` alone is a caller-supplied idempotency key,
   * so an unscoped read would hand back another tenant's stored result and
   * command metadata. A null/undefined scope means the global namespace, whose
   * ids carry no tenant prefix and therefore cannot collide with a scoped row.
   */
  async findById(db: Database, commandId: string, tenantScope?: string | null) {
    const rows = await db
      .select()
      .from(processedCommands)
      .where(
        tenantScope
          ? and(eq(processedCommands.id, commandId), eq(processedCommands.tenantScope, tenantScope))
          : eq(processedCommands.id, commandId)
      )
      .limit(1)
    return rows[0] ?? null
  },

  /**
   * Reserve an idempotency slot BEFORE any handler runs. This is the exclusive
   * claim half of the ledger protocol; `insertProcessedCommand` below is the
   * terminal (finalization) half.
   *
   * Mutual exclusion comes from the primary key: the id is derived from
   * (tenantScope, idempotencyKey) by the engine, and this is a PLAIN INSERT with
   * no conflict clause. Two concurrent reservations of the same slot therefore
   * cannot both succeed — the loser gets a driver constraint error
   * (`SQLITE_CONSTRAINT` / "UNIQUE constraint failed: processed_commands.id")
   * thrown out of this call, which is what makes the collision handling in
   * `engine.ts` reachable. The id carries the tenant prefix, so different tenants
   * reusing one key still reserve independently.
   *
   * It must stay an INSERT. `ON CONFLICT DO UPDATE` on this path makes a
   * conflicting write *succeed*, so the caller has no signal that it lost the
   * race and the double-submitted mutation runs twice. (That was the previous
   * behaviour: reservation and finalization shared one upsert path, and the
   * "collision" branch in the engine was dead code.)
   *
   * Any other D1 failure propagates as a throw too. Distinguishing "another
   * request holds the slot" from "the ledger is unhealthy" is the caller's job --
   * see the `isUniqueConstraintViolation` classification at the engine call
   * sites, where the availability trade-off is recorded. Because exclusion is
   * real, a `pending` row orphaned by a crash wedges the key; the recovery path
   * for that is `takeOverStaleCommandSlot` below, not a conflict clause here.
   */
  async reserveCommandSlot(params: {
    db: Database
    commandId: string
    envelope: CommandEnvelope
    tenantScope: string | null
    executedAt: string
  }): Promise<void> {
    const { db, commandId, envelope, tenantScope, executedAt } = params

    await db.insert(processedCommands).values({
      id: commandId,
      commandType: envelope.type,
      payload: envelope.payload,
      actor: envelope.actor,
      result: null,
      status: 'pending',
      tenantScope,
      executedAt,
    })
  },

  /**
   * True when a `pending` row's `executedAt` is older than the takeover lease.
   * An unparseable stamp is treated as NOT stale (fail toward R6-D's
   * CONCURRENT_REQUEST guarantee rather than toward a takeover).
   */
  isCommandSlotStale(executedAt: string | null | undefined, nowMs = Date.now()): boolean {
    if (typeof executedAt !== 'string') return false
    const heldMs = Date.parse(executedAt)
    return Number.isFinite(heldMs) ? nowMs - heldMs >= COMMAND_IDEMPOTENCY_STALE_LEASE_MS : false
  },

  /**
   * Take over an ABANDONED `pending` reservation as one atomic CAS (R6-E-W).
   * Call only after `reserveCommandSlot`'s INSERT conflicted and a re-read
   * showed a `pending` row older than COMMAND_IDEMPOTENCY_STALE_LEASE_MS.
   *
   * Shape copied from `schedule-intents.repository.ts` claimPending/applyIntentUpdate:
   * the row's CURRENT `executedAt` value is the claim token, and the takeover is
   * a single `UPDATE ... WHERE id = ? AND status = 'pending' AND executedAt = ?`
   * (+ the staleness bound and the scope predicate, so terminal rows and fresh
   * reservations are excluded INSIDE the statement, not by the caller's honor
   * system) with `RETURNING id` to learn whether this caller won.
   *
   * Why it is mutually exclusive: SQLite serializes the two UPDATEs; whichever
   * runs first rewrites `executedAt` to a fresh stamp, so the second one's
   * `executedAt = <old token>` predicate matches zero rows and it loses. The
   * new stamp is deliberately >= 1 ms in the future relative to the old one
   * (`new Date().toISOString()` moves every millisecond), so a token cannot
   * survive its own takeover. A read-then-blind-write (`findById` then
   * `update ... WHERE id = ?`) would let BOTH claimers see the stale row and
   * both write -- exactly the race R6-D closed -- which is why this method has
   * no fallback path: drivers that cannot express the fenced UPDATE (no
   * `update`, no `where`, no `returning`) decline the takeover and the caller
   * keeps the CONCURRENT_REQUEST answer.
   *
   * What it does NOT fence: the ORIGINAL (stolen) holder. Its handler already
   * ran or is running; when it wakes, `insertProcessedCommand`'s guard only
   * protects terminal->terminal writes, and this row is 'pending' again, so its
   * terminalization is accepted and can overwrite the new holder's state. The
   * only defense against double-running a live execution is the lease arithmetic
   * above -- the row must be older than any possible invocation.
   *
   * Returns true iff THIS caller's UPDATE matched the row (exactly one winner).
   */
  async takeOverStaleCommandSlot(params: {
    db: Database
    commandId: string
    tenantScope: string | null
    staleExecutedAt: string
  }): Promise<boolean> {
    const { db, commandId, tenantScope, staleExecutedAt } = params
    const updateFn = (db as unknown as { update?: unknown }).update
    if (typeof updateFn !== 'function') return false
    const cutoff = new Date(Date.now() - COMMAND_IDEMPOTENCY_STALE_LEASE_MS).toISOString()
    try {
      const setChain = (
        updateFn as (table: typeof processedCommands) => {
          set: (values: Record<string, unknown>) => unknown
        }
      ).call(db, processedCommands).set({
        // Re-lease, do not resolve: the taker is a NEW pending holder whose
        // handler has not run yet. `result: null` clears any residue a
        // non-reserve writer may have left on the pending row.
        status: 'pending',
        result: null,
        executedAt: new Date().toISOString(),
      }) as unknown as { where?: (cond: unknown) => unknown }
      if (!setChain || typeof setChain.where !== 'function') return false
      const whereChain = setChain.where(
        and(
          eq(processedCommands.id, commandId),
          // Terminal rows are NEVER taken over: 'success' | 'failed' |
          // 'dry_run' mean the command reached an outcome; re-executing could
          // double-publish content.
          eq(processedCommands.status, 'pending'),
          // The fence: only the reader of THIS token can swap it out.
          eq(processedCommands.executedAt, staleExecutedAt),
          // Staleness is decided by the statement, not the caller: ISO-8601 UTC
          // strings sort lexicographically (the same comparison
          // clearStalePendingLedger relies on).
          lt(processedCommands.executedAt, cutoff),
          // Defense in depth mirroring findById's scoping discipline; the PK
          // already embeds the scope, so this only pins id-derivation drift.
          ...(tenantScope ? [eq(processedCommands.tenantScope, tenantScope)] : [])
        )
      ) as unknown as {
        returning?: (cols: { id: typeof processedCommands.id }) => Promise<Array<{ id: string }>>
      }
      // Match count IS the verdict: no RETURNING support means the CAS cannot
      // be proven, so decline rather than blind-write.
      if (typeof whereChain.returning !== 'function') return false
      const updated = await whereChain.returning({ id: processedCommands.id })
      return Array.isArray(updated) && updated.length === 1
    } catch (error) {
      logger.error('command_stale_slot_takeover_write_failed', {
        commandId,
        tenantScope,
        staleExecutedAt,
        error: error instanceof Error ? error.message : String(error),
      })
      return false
    }
  },

  /**
   * Finalize a command slot with its outcome. Pair with `reserveCommandSlot` for
   * an idempotency-keyed command: this command already holds the 'pending' row,
   * so the write here is an upsert guarded by the pending->terminal rule below.
   * `status: 'pending'` remains accepted for callers that write the row directly
   * (the ledger row for an unkeyed command is created here), but reserving a slot
   * must go through `reserveCommandSlot`, which conflicts instead of overwriting.
   */
  async insertProcessedCommand(params: {
    db: Database
    commandId: string
    envelope: CommandEnvelope
    status: 'success' | 'failed' | 'dry_run' | 'pending'
    tenantScope: string | null
    result?: Record<string, unknown> | null
    executedAt: string
  }) {
    const { db, commandId, envelope, status, tenantScope, result, executedAt } = params

    const insertBuilder = db.insert(processedCommands).values({
      id: commandId,
      commandType: envelope.type,
      payload: envelope.payload,
      actor: envelope.actor,
      result: result ?? null,
      status,
      tenantScope,
      executedAt,
    })

    if (typeof (insertBuilder as unknown as { onConflictDoUpdate?: unknown }).onConflictDoUpdate === 'function') {
      // Pending->terminal guard: only allow overwriting a 'pending' reservation.
      // Drizzle sqlite onConflictDoUpdate has no WHERE support, so enforce in code:
      // never overwrite a terminal (success/failed/dry_run) outcome with another terminal state.
      // A failed lookup is NOT evidence of absence: treating it as null here would
      // let ON CONFLICT DO UPDATE replace a recorded success with the retry's
      // outcome, so the one invariant the ledger keeps under a duplicate execution
      // survives by skipping the write instead.
      let existing: { status: string } | null | undefined
      try {
        existing = await this.findById(db, commandId, tenantScope)
      } catch (error) {
        logger.error('processed_command_lookup_failed_keeping_ledger', {
          commandId,
          attemptedStatus: status,
          error: error instanceof Error ? error.message : String(error),
        })
        return
      }
      if (existing && existing.status !== 'pending' && status !== existing.status) {
        // Keep the first terminal outcome (idempotent replay returns it via checkIdempotency).
        return
      }
      await (insertBuilder as unknown as { onConflictDoUpdate: (args: unknown) => Promise<unknown> }).onConflictDoUpdate({
        target: processedCommands.id,
        set: {
          status,
          result: result ?? null,
          executedAt,
        },
      })
    } else {
      await insertBuilder
    }
  },

  async insertAuditEntries(params: {
    db: Database
    commandId: string
    entries: AuditEntry[]
    timestamp: string
  }) {
    const { db, commandId, entries, timestamp } = params
    if (entries.length === 0) return

    await db.insert(auditLog).values(
      entries.map((entry) => ({
        id: crypto.randomUUID(),
        commandId,
        entityType: entry.entityType,
        entityId: entry.entityId,
        action: entry.action,
        changes: trimAuditChanges(entry.changes),
        timestamp,
      }))
    )
  },

  async insertChangeLogEntries(params: {
    db: Database
    commandId: string | null
    entries: AuditEntry[]
    tenantScope: string | null
    timestamp: string
  }) {
    const { db, commandId, entries, tenantScope, timestamp } = params
    if (entries.length === 0) return

    await db.insert(changeLog).values(
      entries.map((entry) => ({
        id: crypto.randomUUID(),
        entityType: entry.entityType,
        entityId: entry.entityId,
        commandId,
        changeType: entry.action,
        tenantScope,
        payload: entry.changes ?? null,
        timestamp,
      }))
    )
  },
}
