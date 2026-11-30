import { and, asc, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { r2GcOutbox } from '@/database/schema/assets.schema'
import { logger } from '@/observability/logger'

/** Row type inferred from the r2_gc_outbox table. */
export type R2GcRow = typeof r2GcOutbox.$inferSelect

export const R2_GC_RETRY_DELAY_MS = 5 * 60 * 1000

/**
 * Attempts a key gets before GC gives up on it. `status` is a plain TEXT
 * column with no CHECK constraint (0030:2-9, preserved by the 0036 rebuild),
 * so 'abandoned' is a legal terminal value without a migration.
 */
export const R2_GC_MAX_ATTEMPTS = 5

/** Terminal states: no sweeper may claim them, and they are prune candidates. */
export const R2_GC_TERMINAL_STATUSES = ['sent', 'abandoned'] as const

/**
 * How long a terminal row stays in the ledger before pruning. Not zero on
 * purpose: 'sent' is the audit trail proving an object was reclaimed, and
 * abandoned rows are the only remaining evidence of a key GC could never
 * delete. Rows younger than this are never deleted by any code path.
 */
export const R2_GC_TERMINAL_RETENTION_MS = 24 * 60 * 60 * 1000

function backoffIso(): string {
  return new Date(Date.now() + R2_GC_RETRY_DELAY_MS).toISOString()
}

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
   * cannot persist (caller falls back to direct best-effort deletes).
   */
  async enqueueKeys(db: Database, tenantId: string, keys: string[]): Promise<boolean> {
    const uniqueKeys = [...new Set(keys)].filter((k) => k.length > 0)
    if (uniqueKeys.length === 0) return true
    if (typeof (db as unknown as { insert?: unknown }).insert !== 'function') return false
    const now = new Date().toISOString()
    const rows = uniqueKeys.map((objectKey) => ({
      id: crypto.randomUUID(),
      tenantId,
      objectKey,
      status: 'pending',
      attempts: 0,
      nextAttemptAt: null as string | null,
      createdAt: now,
    }))
    try {
      const insert = db.insert(r2GcOutbox) as unknown as {
        values?: (rows: unknown) => unknown
        onConflictDoNothing?: (args: unknown) => Promise<unknown>
      } & PromiseLike<unknown>
      if (typeof insert?.values !== 'function') return false
      const pending = insert.values(rows) as unknown as {
        onConflictDoNothing?: (args: unknown) => Promise<unknown>
      } & PromiseLike<unknown>
      if (pending && typeof pending.onConflictDoNothing === 'function') {
        // Composite target mirrors UNIQUE(tenant_id, object_key) (0036). The
        // old object_key-only target both relied on a globally-unique column
        // and silently swallowed a second tenant's row on collision.
        await pending.onConflictDoNothing({
          target: [r2GcOutbox.tenantId, r2GcOutbox.objectKey],
        })
        return true
      }
      await pending
      return true
    } catch (err) {
      // Concurrent enqueue of the same key is benign; anything else fails open
      // (caller still attempts the direct delete) but is logged.
      if (err instanceof Error && /unique|SQLITE_CONSTRAINT/i.test(err.message)) return true
      logger.warn('r2_gc_enqueue_failed', {
        tenantId,
        count: uniqueKeys.length,
        error: err instanceof Error ? err.message : String(err),
      })
      return false
    }
  },

  /**
   * Claim up to `limit` due pending rows, oldest first. When `tenantId` is
   * provided, claims are scoped to that tenant so one tenant's GC trigger
   * never deletes another tenant's queued keys.
   */
  async claimPending(db: Database, limit = 50, tenantId?: string): Promise<R2GcRow[]> {
    if (typeof (db as unknown as { select?: unknown }).select !== 'function') return []
    const now = new Date().toISOString()
    const chain = db
      .select()
      .from(r2GcOutbox)
      .where(
        and(
          eq(r2GcOutbox.status, 'pending'),
          or(isNull(r2GcOutbox.nextAttemptAt), lte(r2GcOutbox.nextAttemptAt, now)),
          ...(tenantId ? [eq(r2GcOutbox.tenantId, tenantId)] : [])
        )
      ) as unknown as {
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
   */
  async markSentByKey(db: Database, objectKey: string, tenantId?: string): Promise<void> {
    await applyGcUpdate(db, objectKey, tenantId, { status: 'sent', nextAttemptAt: null })
  },

  /**
   * Leave a key pending with a +5min backoff after a failed r2.delete — until
   * it hits `R2_GC_MAX_ATTEMPTS`, at which point the row becomes terminally
   * 'abandoned' and stops being claimable.
   *
   * The ceiling is enforced HERE rather than in the sweep because
   * `assets.service.ts:532` marks failures directly from hardDelete: a caller
   * could not be made to honor it without editing that file. The current
   * attempt count is read first (the row is the source of truth, and the
   * increment in `applyGcUpdate` stays a single atomic statement), so a caller
   * that lost track of its own counter cannot reset a key's retry budget.
   */
  async markFailedByKey(db: Database, objectKey: string, tenantId?: string): Promise<void> {
    const attempts = await readAttempts(db, objectKey, tenantId)
    if (attempts !== null && attempts + 1 >= R2_GC_MAX_ATTEMPTS) {
      await applyGcUpdate(db, objectKey, tenantId, { status: 'abandoned', nextAttemptAt: null })
      logger.warn('r2_gc_abandoned', {
        objectKey,
        tenantId: tenantId ?? 'unscoped',
        attempts: attempts + 1,
        ceiling: R2_GC_MAX_ATTEMPTS,
        reason: 'attempt ceiling reached; the key is no longer retried and will be pruned',
      })
      return
    }
    await applyGcUpdate(db, objectKey, tenantId, { status: 'pending', nextAttemptAt: backoffIso() })
  },

  /**
   * Delete terminal ('sent' / 'abandoned') rows older than the retention
   * window. This is what stops the ledger growing without bound: a successful
   * GC used to leave its row in the table forever.
   *
   * Pending rows are never touched regardless of age — an old queued delete is
   * still owed work, not history. Selection is capped so one sweep cannot issue
   * an unbounded DELETE, and ids are what gets deleted (a re-read between
   * select and delete only risks re-queuing a fresh row, never dropping one).
   * Returns the number of rows removed; degrades to 0 on partial drivers.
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
            inArray(r2GcOutbox.status, [...R2_GC_TERMINAL_STATUSES]),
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
      return 0
    }
  },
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
  tenantId: string | undefined
): Promise<number | null> {
  if (typeof (db as unknown as { select?: unknown }).select !== 'function') return null
  try {
    const chain = db
      .select({ attempts: r2GcOutbox.attempts })
      .from(r2GcOutbox)
      .where(
        and(
          eq(r2GcOutbox.objectKey, objectKey),
          ...(tenantId !== undefined ? [eq(r2GcOutbox.tenantId, tenantId)] : [])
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

async function applyGcUpdate(
  db: Database,
  objectKey: string,
  tenantId: string | undefined,
  patch: { status: string; nextAttemptAt: string | null }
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
          ...(tenantId !== undefined ? [eq(r2GcOutbox.tenantId, tenantId)] : [])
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
 * Sweep pending R2 deletes: claim due rows, r2.delete each (idempotent),
 * mark sent/failed. Returns counts. Never throws (r2 client errors are
 * per-key failures).
 */
export async function sweepR2GcOutbox(
  db: Database,
  r2: Pick<R2Bucket, 'delete'>,
  opts: { limit?: number; tenantId?: string } = {}
): Promise<{ deleted: number; failed: number }> {
  const limit = Math.min(100, Math.max(1, Math.floor(opts.limit ?? 50) || 50))
  // Housekeeping runs BEFORE the claim so an idle tenant still drains its
  // ledger (a tenant that deletes nothing would otherwise keep terminal rows
  // forever), and so rows this sweep is about to mark 'sent' are inside the
  // retention window and survive it. The returned shape is deliberately
  // unchanged: `assets.service.ts:611` and the committed suite both pin
  // `{ deleted, failed }`, and prune counts are logged, not surfaced.
  await r2GcRepository.pruneTerminalRows(db, { tenantId: opts.tenantId })
  let rows: R2GcRow[]
  try {
    rows = await r2GcRepository.claimPending(db, limit, opts.tenantId)
  } catch (err) {
    logger.warn('r2_gc_claim_failed', { error: err instanceof Error ? err.message : String(err) })
    return { deleted: 0, failed: 0 }
  }
  if (rows.length === 0) return { deleted: 0, failed: 0 }
  const outcomes = await Promise.allSettled(
    rows.map(async (row) => {
      await r2.delete(row.objectKey)
      // tenant_id is NOT NULL on claimed rows — the update is always
      // tenant-predicate-scoped here, never relying on key shape.
      await r2GcRepository.markSentByKey(db, row.objectKey, row.tenantId)
    })
  )
  let deleted = 0
  for (let i = 0; i < outcomes.length; i++) {
    if (outcomes[i]?.status === 'fulfilled') {
      deleted++
    } else {
      await r2GcRepository.markFailedByKey(db, rows[i]!.objectKey, rows[i]!.tenantId)
    }
  }
  const failed = outcomes.length - deleted
  if (failed > 0) {
    logger.warn('r2_gc_sweep_failed', { failed, claimed: rows.length })
  }
  return { deleted, failed }
}
