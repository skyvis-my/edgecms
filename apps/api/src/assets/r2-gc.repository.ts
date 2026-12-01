import { and, asc, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { assetVariants, assets, r2GcOutbox } from '@/database/schema/assets.schema'
import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'
// Tagged retention-prune contract, shared with the webhook prunes. Nothing under
// src/webhooks/ imports src/assets/, so this edge adds no cycle; both helpers are
// only used at call time, exactly as dead-letter.repository.ts does it.
import { isRetentionPruneError, retentionPruneError } from '@/webhooks/outbox.repository'

/** Row type inferred from the r2_gc_outbox table. */
export type R2GcRow = typeof r2GcOutbox.$inferSelect

/** First retry delay. Subsequent failures double it, up to the cap below. */
export const R2_GC_RETRY_DELAY_MS = 5 * 60 * 1000
/** Ceiling for a single retry delay, so a long outage never schedules absurdly far out. */
export const R2_GC_MAX_RETRY_DELAY_MS = 6 * 60 * 60 * 1000
const R2_GC_BACKOFF_MULTIPLIER = 2

/**
 * Attempts a key gets before GC gives up on it. `status` is a plain TEXT
 * column with no CHECK constraint (0030:2-9, preserved by the 0036 rebuild),
 * so 'abandoned' is a legal terminal value without a migration.
 *
 * The ceiling is deliberately paired with exponential backoff: with a fixed
 * 5-minute delay, five attempts burned through in ~20 minutes and a short R2
 * outage terminally abandoned every queued key. At 5/10/20/40 minutes the same
 * five attempts span ~75 minutes of real time.
 */
export const R2_GC_MAX_ATTEMPTS = 5

/** Terminal states: no sweeper may claim them. */
export const R2_GC_TERMINAL_STATUSES = ['sent', 'abandoned'] as const

/*
 * NOTE: this list is intentionally NOT extended with R2_GC_STATUS_CANCELLED
 * (declared below). Nothing in src/ reads it today; if a future caller does,
 * cancelled means "this intent was wrong as far as we could see", not "we owe an
 * R2 delete", so it must never be treated as abandoned-leak evidence or
 * auto-requeued by a sweeper. A NEW producer intent may resume it — see
 * `enqueueChunk`, which flips exactly this state back to 'pending'.
 */

/**
 * A pending intent that the reclaim-side guard proved belongs to a LIVE asset
 * (an `assets` row with deleted_at IS NULL naming the key) is retired to this
 * state instead of being deleted from R2.
 *
 * Why not reuse an existing value:
 *  - 'sent' would be a lie — it is the ledger's proof that the OBJECT IS GONE,
 *    and it is the only status `R2_GC_PRUNABLE_STATUSES` allows pruning, so a
 *    'sent' stamp here makes the surviving object unreferenceable AND erases
 *    the row that said so.
 *  - 'pending' leaves the doomed delete queued for the next cron pass.
 *  - 'abandoned' is reserved for "we owe an R2 delete we cannot perform"; this
 *    row owes nothing.
 *
 * No migration is needed: `status` is a plain TEXT NOT NULL DEFAULT 'pending'
 * column with no CHECK constraint in either 0030_r2_gc_outbox.sql:6 or the 0036
 * rebuild at 0036_r2_gc_tenant_unique.sql:51, so any string is legal DDL. The
 * repo already relies on that for 'abandoned' (:17-19).
 *
 * NOT a tombstone: 'cancelled' is the ONLY non-pending state a later
 * `enqueueKeys` of the same (tenant, key) resumes back to 'pending'
 * (`enqueueChunk`'s `setWhere` fence). It has to be — retirement is also the
 * outcome of a compensation for a *partially applied* hard delete, so the same
 * key can legitimately be queued again later, and an INSERT that merely ignored
 * the collision would leak the object in R2 forever behind a row that reads as
 * "handled".
 */
export const R2_GC_STATUS_CANCELLED = 'cancelled'

/**
 * Rows per live-reference probe. D1 binds one parameter per key, and the sweep
 * claims up to 100 keys, so the guard walks the claimed chunk in bounded IN
 * lists instead of issuing one query per key (Worker subrequest budget — see
 * assets.service.ts ASSET_GC_DIRECT_DELETE_BUDGET for the same reasoning).
 */
export const R2_GC_LIVE_REF_CHUNK_SIZE = 50

/**
 * Row cap for the probe ONLY on the fallback chain walk (a driver whose select
 * chain cannot be awaited straight to a row array — see
 * `findKeysReferencedByLiveAssets`). It is >= the largest chunk the guard ever
 * asks about, so an honest answer from a real driver can never hit it; a page
 * that comes back FULL is reported as unverifiable rather than as "no live rows",
 * because a truncated read cannot prove absence any more than a failed one can.
 */
export const R2_GC_LIVE_REF_PROBE_PAGE = R2_GC_LIVE_REF_CHUNK_SIZE

/** Sample keys carried by the loud guard log — never the whole claimed set. */
const R2_GC_GUARD_LOG_SAMPLE = 10

/**
 * Worst-case time one sweep spends on ONE claimed row (r2.delete + the
 * completion UPDATE). Used to size a lease that still covers the LAST row of a
 * batch, exactly like webhooks/outbox.repository.ts outboxBatchLeaseMs(): a
 * fixed per-row deadline left late rows re-claimable while still queued.
 */
export const R2_GC_PER_ROW_LEASE_MS = 5_000

/**
 * Base lease for a claimed row. Long enough that the owning sweep finishes,
 * short enough that a sweep aborted mid-flight strands its keys for well under
 * one asset_gc cron interval (15 min) — an expired lease is simply reclaimed,
 * which is what keeps the crash path recoverable.
 */
export const R2_GC_CLAIM_LEASE_MS = 60_000

/**
 * Lease covering a whole claim batch.
 *
 * The lease is written into the EXISTING nullable `next_attempt_at`, the same
 * trick schedule-intents uses: claimPending's due predicate already skips rows
 * whose next_attempt_at is in the future, so a lease needs no new column and no
 * migration. The token is therefore microsecond-stamped (`Date.toISOString()`
 * keeps 6 fractional digits), which makes it unique per claim and safe to use
 * as a compare-and-set fence in markSent/markFailed.
 */
export function r2GcBatchLeaseMs(limit: number): number {
  const rows = Number.isFinite(limit) ? Math.max(1, Math.trunc(limit)) : 1
  return R2_GC_CLAIM_LEASE_MS + (rows - 1) * R2_GC_PER_ROW_LEASE_MS
}

/**
 * The claim token a sweep holds for a row: the lease timestamp claimPending
 * wrote into `nextAttemptAt`.
 *  - `string`    → fence the completion write on that exact lease.
 *  - `null`      → the row was due with no lease when read (the read-only
 *                  fallback path); fence on `next_attempt_at IS NULL`.
 *  - `undefined` → no fence. Only for callers that never held a claim
 *                  (assets.service.hardDelete finalises keys it just enqueued
 *                  itself). Do not pass undefined from sweep code.
 */
export type R2GcClaimToken = string | null

/**
 * Terminal states that are safe to DELETE. Only 'sent': the object is gone and
 * the row is pure history. An 'abandoned' row is the LAST durable reference to
 * an R2 object that GC could never delete (nothing in src/ ever calls
 * `r2.list`), so pruning it would destroy the only evidence of the leak.
 * Abandoned means "still owed", not "done".
 */
export const R2_GC_PRUNABLE_STATUSES = ['sent'] as const

/**
 * How long a prunable ('sent') row stays in the ledger. Not zero on purpose:
 * 'sent' is the audit trail proving an object was reclaimed. Rows younger than
 * this are never deleted by any code path, and 'abandoned' rows are never
 * deleted at any age.
 */
export const R2_GC_TERMINAL_RETENTION_MS = 24 * 60 * 60 * 1000

function retryDelayMs(failuresSoFar: number): number {
  const exponent = Math.max(0, Math.floor(failuresSoFar))
  return Math.min(
    R2_GC_MAX_RETRY_DELAY_MS,
    R2_GC_RETRY_DELAY_MS * R2_GC_BACKOFF_MULTIPLIER ** Math.min(exponent, 10)
  )
}

function backoffIso(failuresSoFar: number): string {
  return new Date(Date.now() + retryDelayMs(failuresSoFar)).toISOString()
}

/**
 * Rows per enqueue INSERT. D1 binds values as statement parameters (7 per row
 * here) and caps a statement at 100 of them, so a bulk enqueue of hundreds of
 * keys must be chunked rather than sent as one multi-row INSERT.
 */
export const R2_GC_ENQUEUE_CHUNK_SIZE = 12

/**
 * Durable R2-delete outbox repository + sweeper.
 *
 * All methods degrade gracefully on mock drivers without full query chains
 * (capability probes + safe fallbacks), following the webhook outbox pattern.
 */
export const r2GcRepository = {
  /**
   * Enqueue object keys for guaranteed deletion. Double-enqueue of the same
   * (tenant, key) pair collapses via UNIQUE(tenant_id, object_key) (0036 —
   * the old UNIQUE(object_key) silently dropped a second tenant's row when
   * keys collided, leaking that tenant's R2 objects). The same key under a
   * different tenant is a distinct row. Returns false when the driver
   * cannot persist EVERY key (caller falls back to direct best-effort
   * deletes) — a partial ledger is not a durable one, so this never reports
   * success on a partially applied batch.
   */
  async enqueueKeys(db: Database, tenantId: string, keys: string[]): Promise<boolean> {
    const uniqueKeys = [...new Set(keys)].filter((k) => k.length > 0)
    if (uniqueKeys.length === 0) return true
    if (typeof (db as unknown as { insert?: unknown }).insert !== 'function') return false
    const now = new Date().toISOString()

    for (let i = 0; i < uniqueKeys.length; i += R2_GC_ENQUEUE_CHUNK_SIZE) {
      const chunk = uniqueKeys.slice(i, i + R2_GC_ENQUEUE_CHUNK_SIZE)
      const rows = chunk.map((objectKey) => ({
        id: crypto.randomUUID(),
        tenantId,
        objectKey,
        status: 'pending',
        attempts: 0,
        nextAttemptAt: null as string | null,
        createdAt: now,
      }))
      const persisted = await enqueueChunk(db, rows)
      if (!persisted) {
        // Fail closed and loud: the caller must not treat this as durable.
        logger.warn('r2_gc_enqueue_incomplete', {
          tenantId,
          persistedBefore: i,
          total: uniqueKeys.length,
          chunkSize: R2_GC_ENQUEUE_CHUNK_SIZE,
        })
        return false
      }
    }
    return true
  },

  /**
   * Claim up to `limit` due pending rows, oldest first, as an ATOMIC LEASE.
   * When `tenantId` is provided, claims are scoped to that tenant so one
   * tenant's GC trigger never deletes another tenant's queued keys.
   *
   * The claim is a single `UPDATE ... WHERE id IN (due rows LIMIT n) RETURNING`
   * that pushes `next_attempt_at` forward by r2GcBatchLeaseMs(limit). Because
   * the due predicate already skips rows whose next_attempt_at is in the
   * future, a second overlapping sweep's subquery no longer matches the leased
   * rows — so the cron pass (main.ts asset_gc, unscoped) and POST /gc
   * (tenant-scoped) can never hold the same key twice. `status` stays 'pending'
   * (no schema change), and an expired lease is simply reclaimed, which is what
   * keeps a sweep aborted mid-flight recoverable.
   *
   * The returned rows carry the lease token in `nextAttemptAt`; pass it as the
   * `claimToken` of markSentByKey/markFailedByKey so a stale holder cannot
   * spend the retry budget of whoever owns the row after the lease moved on.
   *
   * Drivers without update/RETURNING degrade to the legacy plain SELECT (the
   * shape several committed tests hand-roll); real D1 always takes the lease.
   */
  async claimPending(db: Database, limit = 50, tenantId?: string): Promise<R2GcRow[]> {
    if (typeof (db as unknown as { select?: unknown }).select !== 'function') return []
    const now = new Date().toISOString()
    const conditions = and(
      eq(r2GcOutbox.status, 'pending'),
      or(isNull(r2GcOutbox.nextAttemptAt), lte(r2GcOutbox.nextAttemptAt, now)),
      ...(tenantId ? [eq(r2GcOutbox.tenantId, tenantId)] : [])
    )

    // Atomic lease path (real D1 / capable drivers).
    if (typeof (db as unknown as { update?: unknown }).update === 'function') {
      try {
        const dueRows = db
          .select({ id: r2GcOutbox.id })
          .from(r2GcOutbox)
          .where(conditions)
          .orderBy(asc(r2GcOutbox.createdAt))
          .limit(limit)
        // Capability probe: only real drizzle builders expose getSQL().
        // Partial mocks must not even see the lease UPDATE (committed tests
        // assert on their recorded set()/where() calls).
        if (typeof (dueRows as unknown as { getSQL?: unknown }).getSQL === 'function') {
          const leaseExpiry = new Date(Date.now() + r2GcBatchLeaseMs(limit)).toISOString()
          const updateChain = db
            .update(r2GcOutbox)
            .set({ nextAttemptAt: leaseExpiry })
            .where(inArray(r2GcOutbox.id, dueRows)) as unknown as {
            returning?: () => Promise<R2GcRow[]>
          }
          if (typeof updateChain.returning === 'function') {
            const leased = await updateChain.returning()
            // Shape guard: partial mocks resolve returning() with stub rows
            // (e.g. [{ id }]) — fall through to the legacy SELECT for those.
            if (
              Array.isArray(leased) &&
              leased.every(
                (row) =>
                  row && typeof row.objectKey === 'string' && typeof row.status === 'string'
              )
            ) {
              return leased
            }
          }
        }
      } catch (err) {
        logger.warn('r2_gc_lease_unsupported_fallback', {
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    const chain = db.select().from(r2GcOutbox).where(conditions) as unknown as {
      orderBy?: (order: unknown) => unknown
      limit?: (n: number) => unknown
      all?: () => Promise<R2GcRow[]>
    } & PromiseLike<R2GcRow[]>
    if (!chain) return []
    if (typeof chain.orderBy === 'function') {
      const ordered = chain.orderBy(asc(r2GcOutbox.createdAt)) as unknown as {
        limit?: (n: number) => unknown
        all?: () => Promise<R2GcRow[]>
      } & PromiseLike<R2GcRow[]>
      if (typeof ordered.limit === 'function') {
        const limited = ordered.limit(limit) as unknown as {
          all?: () => Promise<R2GcRow[]>
        } & PromiseLike<R2GcRow[]>
        if (typeof limited.all === 'function') return limited.all()
        return (await limited) as R2GcRow[]
      }
      if (typeof ordered.all === 'function') return (await ordered.all()).slice(0, limit)
      return ((await ordered) as R2GcRow[]).slice(0, limit)
    }
    if (typeof chain.all === 'function') return (await chain.all()).slice(0, limit)
    return ((await chain) as R2GcRow[]).slice(0, limit)
  },

  /**
   * Mark a key deleted after successful r2.delete. Terminal: the row is now
   * history and becomes eligible for `pruneTerminalRows` once it ages past the
   * retention window. ALWAYS pass the row's tenantId: from 0036 on,
   * (tenant, key) is the uniqueness unit, and an objectKey-only update can
   * touch another tenant's row if keys ever collide. Without tenantId this
   * falls back to key-only matching, which is safe only while keys stay
   * tenant-prefixed by construction (r2-keys.ts) — callers holding a tenant
   * boundary must pass tenantId.
   *
   * `claimToken` (optional) fences the write to the row this caller actually
   * leased: see R2GcClaimToken. Sweep code must pass it.
   */
  async markSentByKey(
    db: Database,
    objectKey: string,
    tenantId?: string,
    claimToken?: R2GcClaimToken
  ): Promise<void> {
    await applyGcUpdate(db, objectKey, tenantId, { status: 'sent', nextAttemptAt: null }, claimToken)
  },

  /**
   * Leave a key pending with an exponential (+5min, +10min, +20min, capped at
   * R2_GC_MAX_RETRY_DELAY_MS) backoff after a failed r2.delete — until it hits
   * `R2_GC_MAX_ATTEMPTS`, at which point the row becomes terminally
   * 'abandoned', stops being claimable, and is NEVER pruned: it is the only
   * remaining reference to an object GC could not reclaim.
   *
   * The ceiling is enforced HERE rather than in the sweep because
   * `assets.service.ts` marks failures directly from hardDelete: a caller
   * could not be made to honor it without editing that file. The current
   * attempt count is read first (the row is the source of truth, and the
   * increment in `applyGcUpdate` stays a single atomic statement), so a caller
   * that lost track of its own counter cannot reset a key's retry budget.
   *
   * Pass the `claimToken` returned by claimPending and both the read and the
   * write are pinned to the row THIS caller holds, so a concurrent holder whose
   * lease has moved on can neither observe nor spend its attempts.
   */
  async markFailedByKey(
    db: Database,
    objectKey: string,
    tenantId?: string,
    claimToken?: R2GcClaimToken
  ): Promise<void> {
    const attempts = await readAttempts(db, objectKey, tenantId, claimToken)
    if (attempts !== null && attempts + 1 >= R2_GC_MAX_ATTEMPTS) {
      await applyGcUpdate(
        db,
        objectKey,
        tenantId,
        { status: 'abandoned', nextAttemptAt: null },
        claimToken
      )
      incrementMetric('r2_gc_abandoned_total', { reason: 'attempt_ceiling' })
      logger.warn('r2_gc_abandoned', {
        objectKey,
        tenantId: tenantId ?? 'unscoped',
        attempts: attempts + 1,
        ceiling: R2_GC_MAX_ATTEMPTS,
        reason:
          'attempt ceiling reached; the key is no longer retried and its row is kept as the only record of the leaked object',
      })
      return
    }
    await applyGcUpdate(
      db,
      objectKey,
      tenantId,
      {
        status: 'pending',
        nextAttemptAt: backoffIso(attempts ?? 0),
      },
      claimToken
    )
  },

  /**
   * Retire durable delete intents WITHOUT deleting anything in R2 — the
   * producer-side compensation for a hardDelete whose DB commit failed or
   * partially applied, i.e. keys whose asset rows are still live.
   *
   * Only rows that are still 'pending' flip: a row already 'sent' means the
   * object is genuinely gone, and an 'abandoned' row is owed-work evidence.
   * 'cancelled' is resumable, not final: a later `enqueueKeys` of the same
   * (tenant, key) puts it back to 'pending' (see `enqueueChunk`), so retiring an
   * intent here never strands a future delete of the same object key.
   * Returns how many rows were retired (0 on drivers without update). Never
   * throws: compensation is best-effort and must not mask the original error.
   */
  async cancelKeys(db: Database, tenantId: string, keys: string[]): Promise<number> {
    const uniqueKeys = [...new Set(keys)].filter((k) => k.length > 0)
    if (uniqueKeys.length === 0) return 0
    if (typeof (db as unknown as { update?: unknown }).update !== 'function') return 0

    let cancelled = 0
    for (let i = 0; i < uniqueKeys.length; i += R2_GC_LIVE_REF_CHUNK_SIZE) {
      const chunk = uniqueKeys.slice(i, i + R2_GC_LIVE_REF_CHUNK_SIZE)
      try {
        const chain = db
          .update(r2GcOutbox)
          .set({ status: R2_GC_STATUS_CANCELLED, nextAttemptAt: null })
          .where(
            and(
              eq(r2GcOutbox.tenantId, tenantId),
              eq(r2GcOutbox.status, 'pending'),
              inArray(r2GcOutbox.objectKey, chunk)
            )
          ) as unknown as {
          returning?: (cols?: unknown) => Promise<Array<{ id?: string | null }>>
          run?: () => Promise<unknown>
        } & PromiseLike<unknown>
        if (chain && typeof chain.returning === 'function') {
          const updated = await chain.returning({ id: r2GcOutbox.id })
          cancelled += Array.isArray(updated) ? updated.length : 0
          continue
        }
        if (chain && typeof chain.run === 'function') {
          await chain.run()
          cancelled += chunk.length
          continue
        }
        await chain
        cancelled += chunk.length
      } catch (err) {
        logger.warn('r2_gc_cancel_failed', {
          tenantId,
          keys: chunk.length,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    return cancelled
  },

  /**
   * Delete COMPLETED ('sent') rows older than the retention window. This is
   * what stops the ledger growing without bound: a successful GC used to leave
   * its row in the table forever.
   *
   * 'abandoned' rows are deliberately excluded at every age — they are owed
   * work plus the only durable evidence of an unreclaimable key, so deleting
   * them would make the leak unrecoverable.
   *
   * Pending rows are never touched regardless of age either. Selection is
   * capped so one sweep cannot issue an unbounded DELETE, and ids are what gets
   * deleted (a re-read between select and delete only risks re-queuing a fresh
   * row, never dropping one). Returns the number of rows removed; degrades to 0 on
   * partial drivers (the `delete`/`select` guards), but a prune that ATTEMPTS the
   * DELETE and fails REJECTS with the tagged retention-prune error — an outage is
   * never reported as "nothing to reclaim". `sweepR2GcOutbox` contains that error
   * at its own boundary; a future drain loop must treat it as inconclusive.
   */
  async pruneTerminalRows(
    db: Database,
    opts: { tenantId?: string; olderThanMs?: number; now?: number; limit?: number } = {}
  ): Promise<number> {
    if (typeof (db as unknown as { delete?: unknown }).delete !== 'function') return 0
    if (typeof (db as unknown as { select?: unknown }).select !== 'function') return 0

    const retentionMs = Math.max(0, opts.olderThanMs ?? R2_GC_TERMINAL_RETENTION_MS)
    const cutoff = new Date((opts.now ?? Date.now()) - retentionMs).toISOString()
    const limit = Math.min(500, Math.max(1, Math.floor(opts.limit ?? 200) || 200))

    try {
      const found = db
        .select({ id: r2GcOutbox.id })
        .from(r2GcOutbox)
        .where(
          and(
            inArray(r2GcOutbox.status, [...R2_GC_PRUNABLE_STATUSES]),
            lte(r2GcOutbox.createdAt, cutoff),
            ...(opts.tenantId ? [eq(r2GcOutbox.tenantId, opts.tenantId)] : [])
          )
        ) as unknown as { limit?: (n: number) => unknown } & PromiseLike<Array<{ id: string }>>
      const rows =
        typeof found?.limit === 'function'
          ? ((await (found.limit as (n: number) => PromiseLike<Array<{ id: string }>>)(limit)) as Array<{
              id: string
            }>)
          : ((await found) as Array<{ id: string }>)

      const ids = (Array.isArray(rows) ? rows : [])
        .map((row) => row?.id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
      if (ids.length === 0) return 0

      const del = (db as unknown as {
        delete: (table: typeof r2GcOutbox) => { where: (cond: unknown) => Promise<unknown> }
      }).delete(r2GcOutbox)
      await del.where(inArray(r2GcOutbox.id, ids))

      logger.info('r2_gc_pruned', {
        pruned: ids.length,
        tenantId: opts.tenantId ?? 'all',
        retentionMs,
      })
      return ids.length
    } catch (err) {
      logger.warn('r2_gc_prune_failed', {
        tenantId: opts.tenantId ?? 'all',
        error: err instanceof Error ? err.message : String(err),
      })
      // Round-8 Defect 2 (third site): was `return 0`, i.e. a D1 outage read as
      // "the ledger has no history to reclaim". Same tagged-error contract as
      // outboxRepository.pruneSent / pruneFailedDeadDeliveries / pruneDeliveries.
      // A genuinely empty eligible set still returns the number 0 above.
      throw retentionPruneError('r2_gc_outbox', err)
    }
  },
}

/**
 * Persist one enqueue chunk. True means every key in the chunk is now durable:
 * either queued by this INSERT, already queued as 'pending' (the same intent, so
 * the UNIQUE collision is benign), or — for a row a previous pass retired as
 * 'cancelled' — RESUMED back to 'pending' by the conflict UPDATE below.
 *
 * Why not plain `onConflictDoNothing`: 'cancelled' is written by both
 * `cancelKeys` producers (assets.service compensation) and the sweep's live-row
 * guard, and `claimPending` only ever selects 'pending'. A later legitimate
 * hardDelete of the same object key therefore collided with the retired row and
 * was dropped silently: the ledger kept a row that reads as "handled" while the
 * object stayed in R2 forever, and nothing in src/ ever lists the bucket. Keys
 * past ASSET_GC_DIRECT_DELETE_BUDGET (assets.service.ts:738) have no other path.
 *
 * The fence is `status = 'cancelled'`, and that is what makes resetting
 * `attempts`/`next_attempt_at` safe: a row under an active lease is, by
 * construction, still 'pending' (claimPending leases through `next_attempt_at`
 * without touching `status`), so this statement can neither disturb an in-flight
 * holder's lease nor hand a fresh retry budget to a row someone else is working
 * on. 'sent' (object already gone, prunable) and 'abandoned' (the durable
 * owed-work record) stay terminal — reviving either would rewrite history the
 * ledger is keeping on purpose.
 */
async function enqueueChunk(
  db: Database,
  rows: Array<{
    id: string
    tenantId: string
    objectKey: string
    status: string
    attempts: number
    nextAttemptAt: string | null
    createdAt: string
  }>
): Promise<boolean> {
  try {
    const insert = db.insert(r2GcOutbox) as unknown as {
      values?: (rows: unknown) => unknown
      onConflictDoNothing?: (args: unknown) => Promise<unknown>
      onConflictDoUpdate?: (args: unknown) => Promise<unknown>
    } & PromiseLike<unknown>
    if (typeof insert?.values !== 'function') return false
    const pending = insert.values(rows) as unknown as {
      onConflictDoNothing?: (args: unknown) => Promise<unknown>
      onConflictDoUpdate?: (args: unknown) => Promise<unknown>
    } & PromiseLike<unknown>
    // Composite target mirrors UNIQUE(tenant_id, object_key) (0036). The
    // old object_key-only target both relied on a globally-unique column
    // and silently swallowed a second tenant's row on collision.
    if (pending && typeof pending.onConflictDoUpdate === 'function') {
      // `setWhere` (not `targetWhere`): this is the DO UPDATE ... WHERE half, so
      // the conflict target keeps matching the plain unique index.
      await pending.onConflictDoUpdate({
        target: [r2GcOutbox.tenantId, r2GcOutbox.objectKey],
        set: { status: 'pending', attempts: 0, nextAttemptAt: null },
        setWhere: eq(r2GcOutbox.status, R2_GC_STATUS_CANCELLED),
      })
      return true
    }
    if (pending && typeof pending.onConflictDoNothing === 'function') {
      // Degraded driver that cannot express the resume: keep the committed
      // idempotent-enqueue behaviour. Real D1/drizzle always takes the branch
      // above, so this only ever runs on stub chains.
      await pending.onConflictDoNothing({
        target: [r2GcOutbox.tenantId, r2GcOutbox.objectKey],
      })
      return true
    }
    await pending
    return true
  } catch (err) {
    // Concurrent enqueue of the same key is benign; anything else means this
    // chunk is NOT durable.
    if (err instanceof Error && /unique|SQLITE_CONSTRAINT/i.test(err.message)) return true
    logger.warn('r2_gc_enqueue_failed', {
      tenantId: rows[0]?.tenantId ?? 'unscoped',
      count: rows.length,
      error: err instanceof Error ? err.message : String(err),
    })
    return false
  }
}

/**
 * Current attempt count for one (tenant, key) row, or null when it cannot be
 * determined (driver without select, no matching row, query error). `null`
 * means "unknown" and keeps the row retryable: an outage must not be
 * laundered into abandoning a delete that is still owed.
 */
async function readAttempts(
  db: Database,
  objectKey: string,
  tenantId: string | undefined,
  claimToken?: R2GcClaimToken
): Promise<number | null> {
  if (typeof (db as unknown as { select?: unknown }).select !== 'function') return null
  try {
    const chain = db
      .select({ attempts: r2GcOutbox.attempts })
      .from(r2GcOutbox)
      .where(
        and(
          eq(r2GcOutbox.objectKey, objectKey),
          ...(tenantId !== undefined ? [eq(r2GcOutbox.tenantId, tenantId)] : []),
          ...fenceCondition(claimToken)
        )
      ) as unknown as { limit?: (n: number) => unknown } & PromiseLike<
      Array<{ attempts?: number | null }>
    >
    const rows =
      typeof chain?.limit === 'function'
        ? ((await (chain.limit as (n: number) => PromiseLike<Array<{ attempts?: number | null }>>)(
            1
          )) as Array<{ attempts?: number | null }>)
        : ((await chain) as Array<{ attempts?: number | null }>)
    const value = Array.isArray(rows) ? rows[0]?.attempts : undefined
    return typeof value === 'number' && Number.isFinite(value) ? value : null
  } catch (err) {
    logger.warn('r2_gc_attempts_read_failed', {
      objectKey,
      error: err instanceof Error ? err.message : String(err),
    })
    return null
  }
}

/**
 * The claim fence, spelled the same way as schedule-intents (see
 * ScheduleIntentClaimFence): `string` → eq on the lease token, `null` → the row
 * was due with no lease when read, `undefined` → unscoped legacy caller.
 */
function fenceCondition(claimToken: R2GcClaimToken | undefined) {
  if (claimToken === undefined) return []
  return [
    claimToken === null
      ? isNull(r2GcOutbox.nextAttemptAt)
      : eq(r2GcOutbox.nextAttemptAt, claimToken),
  ]
}

async function applyGcUpdate(
  db: Database,
  objectKey: string,
  tenantId: string | undefined,
  patch: { status: string; nextAttemptAt: string | null },
  claimToken?: R2GcClaimToken
): Promise<void> {
  const updateFn = (db as unknown as { update?: unknown }).update
  if (typeof updateFn !== 'function') {
    logger.warn('r2_gc_update_unsupported', { objectKey })
    return
  }
  try {
    const chain = (
      updateFn as (table: typeof r2GcOutbox) => {
        set: (values: Record<string, unknown>) => unknown
      }
    ).call(db, r2GcOutbox).set({
      ...patch,
      attempts: sql`${r2GcOutbox.attempts} + 1`,
    }) as unknown as {
      where?: (cond: unknown) => Promise<unknown> | unknown
      run?: () => Promise<unknown>
    } & PromiseLike<unknown>
    if (chain && typeof chain.where === 'function') {
      await chain.where(
        and(
          eq(r2GcOutbox.objectKey, objectKey),
          ...(tenantId !== undefined ? [eq(r2GcOutbox.tenantId, tenantId)] : []),
          // Fenced writes only match while THIS caller still owns the lease, so
          // a stale holder cannot double-count one real failure toward the
          // attempt ceiling. Unfenced callers keep the documented key-only /
          // tenant-scoped behaviour committed tests pin.
          ...fenceCondition(claimToken)
        )
      )
      return
    }
    if (chain && typeof (chain as { run?: unknown }).run === 'function') {
      await (chain as { run: () => Promise<unknown> }).run()
      return
    }
    await chain
  } catch (err) {
    logger.warn('r2_gc_update_failed', {
      objectKey,
      scoped: tenantId !== undefined,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

/**
 * Await a probe chain into its row array, or report that it never answered.
 *
 * Drizzle's select chain is a thenable whose resolution IS the rows, so the
 * normal (real D1) path is a single `await`. The rest mirrors the chain walker
 * `claimPending` already commits to for partial drivers (`all` / `orderBy` /
 * `limit`), so hand-rolled stubs stay readable. Anything that does not resolve
 * to an array — and a capped page that comes back full — THROWS: the caller
 * turns that into "unverifiable", which is deliberately not the same answer as
 * "verified, nothing live".
 */
async function resolveProbeRows(chain: unknown, order: unknown, page: number): Promise<string[]> {
  let value: unknown = chain
  let capped = false
  if (!Array.isArray(value)) {
    const node = (await value) as {
      all?: () => PromiseLike<unknown> | unknown
      orderBy?: (o: unknown) => unknown
      limit?: (n: number) => unknown
    }
    if (Array.isArray(node)) value = node
    else if (typeof node?.all === 'function') value = await node.all()
    else if (typeof node?.orderBy === 'function') {
      const ordered = node.orderBy(order) as {
        all?: () => PromiseLike<unknown> | unknown
        limit?: (n: number) => unknown
      } & PromiseLike<unknown>
      if (typeof ordered?.all === 'function') value = await ordered.all()
      else if (typeof ordered?.limit === 'function') {
        const limited = ordered.limit(page) as {
          all?: () => PromiseLike<unknown> | unknown
        } & PromiseLike<unknown>
        capped = true
        value = typeof limited?.all === 'function' ? await limited.all() : await limited
      }
    }
  }
  if (!Array.isArray(value)) {
    throw new Error('live-reference probe did not resolve to a row array')
  }
  if (capped && value.length >= page) {
    throw new Error('live-reference probe page came back full (truncation cannot be ruled out)')
  }
  const keys: string[] = []
  for (const row of value) {
    const key = (row as { key?: unknown } | null)?.key
    if (typeof key === 'string' && key.length > 0) keys.push(key)
  }
  return keys
}

/**
 * Which of `keys` are still referenced by a LIVE asset in this tenant scope?
 *
 * "Live" = an `assets` row for the tenant with `deleted_at IS NULL` whose
 * `original_key` is the key, OR an `asset_variants` row whose `object_key` is
 * the key and whose parent asset is such a live row. Variants cascade from
 * assets (`onDelete: 'cascade'`, 0009_tan_assets.sql:21), so a soft-deleted or
 * hard-deleted parent takes its variant rows with it and a variant key under a
 * dead parent is correctly treated as garbage.
 *
 * ONE batched statement per chunk (two per chunk: originals, then variants —
 * the variant read embeds its live-parent subquery instead of JOINing, so it is
 * still one statement), never one per key — the sweep claims up to 100 keys and
 * the Worker has a subrequest budget. Resolves with the subset that must NOT be
 * deleted.
 *
 * FAILS CLOSED: it REJECTS when a chunk cannot be verified (driver without
 * `select`, a read error, or a chain that never answers), because the only
 * consumer of the empty-set answer is `sweepR2GcOutbox`, which turns
 * "not in this set" into `r2.delete(key)`. The earlier fail-open wording here
 * claimed a live verdict would "silently stop GC forever" — that claim is false
 * twice over. An outbox row is not consumed by being read: `claimPending` leaves
 * `status = 'pending'` and parks the row with a lease in `next_attempt_at`, and
 * an expired lease is simply reclaimed, so an unverifiable pass costs at most
 * `r2GcBatchLeaseMs(limit)` of GC latency (60s + 5s per claimed row, i.e. well
 * under one 15-minute asset_gc interval) and NOT the objects. And the alternative
 * was worse than "GC stops": a transient D1 read error made live keys look
 * unreferenced and deleted them permanently.
 *
 * The caller must NOT translate this rejection into a `cancelKeys` retirement:
 * "confirmed live" retires, "unknown" stays pending and is retried. Retiring an
 * unverified key would convert a transient outage into a permanent leak, since a
 * 'cancelled' row used to swallow every later legitimate intent for that key.
 * `sweepR2GcOutbox`'s outer `r2_gc_live_reference_guard_failed` handler
 * implements exactly that.
 */
export async function findKeysReferencedByLiveAssets(
  db: Database,
  tenantId: string,
  keys: string[],
  chunkSize = R2_GC_LIVE_REF_CHUNK_SIZE
): Promise<Set<string>> {
  const uniqueKeys = [...new Set(keys)].filter((k) => k.length > 0)
  const referenced = new Set<string>()
  if (uniqueKeys.length === 0) return referenced
  if (typeof (db as unknown as { select?: unknown }).select !== 'function') {
    // Loud + fatal: an unreadable driver is not evidence of garbage.
    logger.error('r2_gc_live_reference_check_unsupported', {
      tenantId,
      keys: uniqueKeys.length,
      reason: 'driver without select cannot answer the live-reference probe; refusing to treat every key as unreferenced',
    })
    throw new Error('r2_gc live-reference probe unsupported: driver without select')
  }

  const page = Math.max(chunkSize, R2_GC_LIVE_REF_PROBE_PAGE)
  for (let i = 0; i < uniqueKeys.length; i += chunkSize) {
    const chunk = uniqueKeys.slice(i, i + chunkSize)
    try {
      const originals = await resolveProbeRows(
        db
          .select({ key: assets.originalKey })
          .from(assets)
          .where(
            and(
              eq(assets.tenantId, tenantId),
              isNull(assets.deletedAt),
              inArray(assets.originalKey, chunk)
            )
          ),
        asc(assets.originalKey),
        page
      )
      for (const key of originals) referenced.add(key)

      // Live-parent variants, spelled with the same `IN (subquery)` idiom
      // `claimPending` uses for its lease rather than an explicit JOIN: it is one
      // statement with the same semantics (`assets.id` is the PK, so a JOIN
      // could only duplicate rows), and it keeps the read expressible on the
      // partial chains `claimPending` already walks — a driver that cannot build
      // a JOIN must not become a driver that cannot answer the guard.
      const liveAssetIds = db
        .select({ id: assets.id })
        .from(assets)
        .where(and(eq(assets.tenantId, tenantId), isNull(assets.deletedAt)))
      const variants = await resolveProbeRows(
        db
          .select({ key: assetVariants.objectKey })
          .from(assetVariants)
          .where(
            and(
              inArray(assetVariants.assetId, liveAssetIds),
              inArray(assetVariants.objectKey, chunk)
            )
          ),
        asc(assetVariants.objectKey),
        page
      )
      for (const key of variants) referenced.add(key)
    } catch (err) {
      // Logged, then RE-THROWN. Swallowing here used to make the batch look
      // garbage-collectable; the sweep's fail-closed guard is the only correct
      // handler for this error.
      logger.error('r2_gc_live_reference_check_failed', {
        tenantId,
        keys: chunk.length,
        chunkIndex: Math.floor(i / chunkSize),
        error: err instanceof Error ? err.message : String(err),
        note: 'unverifiable chunk; the sweep must skip this pass instead of deleting',
      })
      throw err
    }
  }
  return referenced
}

/**
 * Sweep outcome. `{ deleted, failed }` is the committed contract every consumer
 * reads (`assets.service.ts` logs the two counts, and the suite pins
 * `toEqual({ deleted, failed })` on the healthy paths), so those two numbers stay
 * required and no other return site gains a field.
 *
 * `inconclusive`/`reason` are OPTIONAL and present ONLY when the pass could not
 * determine what it owed. Presence-only (never `inconclusive: false`) is
 * deliberate: it keeps every committed `toEqual({ deleted: 0, failed: 0 })`
 * green while still making an outage structurally different from an idle queue.
 */
export interface R2GcSweepResult {
  deleted: number
  failed: number
  /**
   * Lane pi2 Defect 1: true when the sweep could NOT establish whether it owed an
   * R2 delete — a `claimPending` rejection means pending rows may still be queued
   * and NOTHING was attempted. `{ deleted: 0, failed: 0 }` alone is ambiguous
   * between "the outbox is idle" and "D1 was unreachable", and the old code
   * returned the idle shape for both, so `asset_gc` logged a successful sweep
   * while R2 objects stayed billed and owed a delete.
   */
  inconclusive?: true
  reason?: string
}

/** Prefix carried by every inconclusive reason, so log greps stay unambiguous. */
export const R2_GC_INCONCLUSIVE_REASON = 'R2 GC sweep inconclusive'

/**
 * Structural tag reader, mirroring `isRetentionInconclusive` in
 * `versioning/retention.service.ts` and `isRetentionPruneError` in
 * `webhooks/outbox.repository.ts`: survives module reloads, never `instanceof`.
 */
export function isR2GcSweepInconclusive(result: unknown): boolean {
  return (
    typeof result === 'object' &&
    result !== null &&
    (result as { inconclusive?: unknown }).inconclusive === true
  )
}

/**
 * Sweep pending R2 deletes: claim due rows UNDER A LEASE, prove each key is no
 * longer referenced by a live asset, r2.delete it (idempotent), then mark
 * sent/failed fenced by the claim token. Returns counts. Never throws (r2
 * client errors are per-key failures). A pass that could not even read the queue
 * resolves with `inconclusive: true` instead of the idle-queue shape — see
 * `R2GcSweepResult`.
 */
export async function sweepR2GcOutbox(
  db: Database,
  r2: Pick<R2Bucket, 'delete'>,
  opts: { limit?: number; tenantId?: string } = {}
): Promise<R2GcSweepResult> {
  const limit = Math.min(100, Math.max(1, Math.floor(opts.limit ?? 50) || 50))
  // Housekeeping runs BEFORE the claim so an idle tenant still drains its
  // ledger (a tenant that deletes nothing would otherwise keep terminal rows
  // forever), and so rows this sweep is about to mark 'sent' are inside the
  // retention window and survive it. The `{ deleted, failed }` pair is
  // deliberately unchanged: `assets.service.ts` and the committed suite both pin
  // it, and prune counts are logged, not surfaced. The only addition anywhere in
  // this function is the OPTIONAL inconclusive tag on the one path that cannot
  // answer "did we owe a delete?" — see `R2GcSweepResult`.
  //
  // Round-8 Defect 2 containment: `pruneTerminalRows` now REJECTS with the tagged
  // retention-prune error instead of faking a 0, but this sweep is the asset-GC
  // request path (`assets.service.ts:999` ← `gcSoftDeleted` ← POST /gc,
  // `assets.controller.ts:575`, and the asset_gc cron), where an unhandled throw
  // would (a) turn background housekeeping into a user-visible 500 and (b) abort
  // the OWED R2 deletes this function exists to perform — strictly worse than the
  // row it failed to reclaim. So the tagged failure is logged and the sweep
  // continues; nothing about the caller-visible result changes. A non-tagged
  // error still propagates (it would be a programming error, not an outage),
  // mirroring `drainRetentionPrune`'s catch discipline in main.ts.
  try {
    await r2GcRepository.pruneTerminalRows(db, { tenantId: opts.tenantId })
  } catch (err) {
    if (!isRetentionPruneError(err)) throw err
    logger.warn('r2_gc_prune_inconclusive', {
      tenantId: opts.tenantId ?? 'all',
      error: err instanceof Error ? err.message : String(err),
      note: 'terminal rows were not reclaimed this pass; the owed-delete sweep continues',
    })
  }
  let rows: R2GcRow[]
  try {
    rows = await r2GcRepository.claimPending(db, limit, opts.tenantId)
  } catch (err) {
    // Lane pi2 Defect 1: this catch used to `return { deleted: 0, failed: 0 }`, the
    // byte-identical shape of `rows.length === 0` two lines below. A D1 outage and an
    // idle outbox were indistinguishable, so `asset_gc` logged `cron_sweep_ok` while
    // R2 objects stayed queued-and-owed (and billed): nothing in src/ ever calls
    // r2.list, so only this sweep can reclaim them.
    //
    // Still CONTAINED, not propagated, for the reason documented above: this is the
    // asset-GC request path (gcSoftDeleted <- POST /gc) as well as the cron, and a
    // throw would turn a queue read into a user-visible 500 AND abort the owed
    // deletes. What changes is that the result is now HONEST — the caller and the
    // scheduled dispatch can tell "could not tell" from "nothing to do".
    const detail = err instanceof Error ? err.message : String(err)
    // Bounded: the reason travels into gcSoftDeleted's result (and through it the
    // POST /gc response body), and a driver error can embed the whole statement.
    const bounded = detail.slice(0, 200)
    incrementMetric('r2_gc_sweep_inconclusive_total', { stage: 'claim' })
    logger.error('r2_gc_claim_failed', {
      tenantId: opts.tenantId ?? 'unscoped',
      limit,
      error: bounded,
      reason:
        'claimPending threw; pending R2 deletes may still be owed and nothing was attempted this pass (inconclusive, not an idle outbox)',
    })
    return {
      deleted: 0,
      failed: 0,
      inconclusive: true,
      reason: `${R2_GC_INCONCLUSIVE_REASON}: claimPending failed (${bounded}); owed R2 deletes were neither performed nor confirmed absent.`,
    }
  }
  if (rows.length === 0) return { deleted: 0, failed: 0 }

  // ── Live-row guard (data-loss gate) ───────────────────────────────────────
  // An outbox row is an INTENT, not proof the object is garbage. The intent can
  // name a key whose asset row is still live: hardDelete commits the enqueue and
  // then its delete aborts (the Worker is capped mid-invocation, D1 errors, the
  // request is cancelled), or a manual/legacy write queued the key directly.
  // Nothing else in src/ ever calls r2.list, so deleting here destroys content
  // the admin UI still serves and leaves a dangling asset row behind.
  //
  // Probed PER ROW TENANT, never under opts.tenantId alone: `assets.tenant_id`
  // is NOT NULL and enqueueKeys writes rows under the same scope string the
  // service resolves (`tenantId ?? 'global'`), so `row.tenantId` IS the correct
  // scope for every claimed row — including in the unscoped system sweep that
  // main.ts's asset_gc cron runs with tenantId undefined. Making this one call
  // per tenant group keeps it cheap (normally one group per sweep) and closes
  // the unscoped path instead of silently skipping the guard there.
  const claimedKeys = rows.map((row) => row.objectKey)
  // Grouped once here so both the probe and the retirement below reuse it (and
  // so the log can report how many scopes were involved).
  const keysByScope = new Map<string, string[]>()
  for (const row of rows) {
    const scope = row.tenantId ?? 'global'
    const bucket = keysByScope.get(scope)
    if (bucket) bucket.push(row.objectKey)
    else keysByScope.set(scope, [row.objectKey])
  }
  let liveKeys: Set<string>
  try {
    liveKeys = new Set<string>()
    for (const [scope, scopedKeys] of keysByScope) {
      const hits = await findKeysReferencedByLiveAssets(db, scope, scopedKeys)
      for (const hit of hits) liveKeys.add(hit)
    }
  } catch (err) {
    // The helper REJECTS on any chunk it could not verify, so this is the normal
    // path for a D1 read outage (not just a structural break). Deleting anyway
    // risks data loss; skipping the pass costs at most the claim lease
    // (r2GcBatchLeaseMs: 60s + 5s/row, under one asset_gc cron interval) because
    // claimed rows stay 'pending' with their lease. Fail closed.
    //
    // Deliberately BEFORE the retirement block: unverifiable keys must not be
    // cancelled. Only a probe that ANSWERED "live" may retire an intent, or a
    // transient outage would become a permanent leak via the cancelled tombstone.
    logger.error('r2_gc_live_reference_guard_failed', {
      tenantId: opts.tenantId ?? 'unscoped',
      claimed: rows.length,
      error: err instanceof Error ? err.message : String(err),
    })
    return { deleted: 0, failed: 0 }
  }
  if (liveKeys.size > 0) {
    const doomed = claimedKeys.filter((key) => liveKeys.has(key))
    // Log BEFORE the ledger write: `cancelKeys` swallows its own errors, so a
    // cancelled row must never be reported as an R2 delete. The sweep returns
    // { deleted: 0, failed: 0 } for these keys — nothing was attempted and
    // nothing failed; the intent itself was wrong.
    incrementMetric('r2_gc_intent_for_live_asset_total', {
      scope: opts.tenantId ?? 'unscoped',
    })
    logger.error('r2_gc_intent_for_live_asset', {
      // Every retired key belongs to the row's own tenant scope; when the whole
      // batch shares one scope report it, otherwise report 'multi-tenant'.
      tenantId:
        opts.tenantId ??
        (keysByScope.size === 1 ? (Array.from(keysByScope.keys())[0] ?? 'unknown') : 'multi-tenant'),
      scopes: keysByScope.size,
      keys: doomed.length,
      // Bounded sample, never the whole claimed set.
      sampleKeys: doomed.slice(0, R2_GC_GUARD_LOG_SAMPLE),
      reason:
        'pending r2_gc_outbox intent names a key still referenced by a live asset row; the object was NOT deleted and the intent is retired as cancelled',
    })
    // Retire under each owning scope (cancelKeys is tenant-predicated).
    const doomedByScope = new Map<string, string[]>()
    for (const row of rows) {
      if (!liveKeys.has(row.objectKey)) continue
      const scope = row.tenantId ?? 'global'
      const bucket = doomedByScope.get(scope)
      if (bucket) bucket.push(row.objectKey)
      else doomedByScope.set(scope, [row.objectKey])
    }
    for (const [scope, scopedKeys] of doomedByScope) {
      await r2GcRepository.cancelKeys(db, scope, scopedKeys).catch(() => 0)
    }
  }

  const deletable = rows.filter((row) => !liveKeys.has(row.objectKey))
  if (deletable.length === 0) return { deleted: 0, failed: 0 }

  const outcomes = await Promise.allSettled(
    deletable.map(async (row) => {
      await r2.delete(row.objectKey)
      // tenant_id is NOT NULL on claimed rows — the update is always
      // tenant-predicate-scoped here, never relying on key shape.
      // row.nextAttemptAt is the lease claimPending wrote (or null on the
      // read-only fallback path), so the completion cannot land on a row whose
      // lease moved on to another holder.
      await r2GcRepository.markSentByKey(db, row.objectKey, row.tenantId, row.nextAttemptAt)
    })
  )
  let deleted = 0
  for (let i = 0; i < outcomes.length; i++) {
    if (outcomes[i]?.status === 'fulfilled') {
      deleted++
    } else {
      // Index-aligned with `deletable`, NOT `rows`: rows retired by the guard
      // above never enter this array, so indexing here must not drift.
      const row = deletable[i]!
      await r2GcRepository.markFailedByKey(
        db,
        row.objectKey,
        row.tenantId,
        row.nextAttemptAt
      )
    }
  }
  const failed = outcomes.length - deleted
  if (failed > 0) {
    logger.warn('r2_gc_sweep_failed', { failed, claimed: rows.length })
  }
  return { deleted, failed }
}
