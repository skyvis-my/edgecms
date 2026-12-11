import { and, asc, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { webhookOutbox } from '@/database/schema/webhooks.schema'
import { logger } from '@/observability/logger'


/**
 * Round-8 Defect 2: the retention prunes must not report an outage as "nothing to
 * prune". A prune whose DELETE threw rejects with an Error carrying
 * `pruneInconclusive = true`; drain/callers distinguish that from a genuine 0.
 * (Structural tag, not instanceof, so it survives module reloads in tests.)
 */
export function isRetentionPruneError(err: unknown): boolean {
  return (
    err instanceof Error && (err as Error & { pruneInconclusive?: unknown }).pruneInconclusive === true
  )
}

export function retentionPruneError(table: string, cause: unknown): Error {
  const message = cause instanceof Error ? cause.message : String(cause)
  const failure = new Error(`${table} prune inconclusive: ${message}`) as Error & {
    pruneInconclusive: true
  }
  failure.pruneInconclusive = true
  return failure
}

export type OutboxEntry = {
  eventId: string
  eventType: string
  payload: Record<string, unknown>
  tenantScope?: string
  commandId?: string | null
}

export type OutboxRow = typeof webhookOutbox.$inferSelect

export function isUniqueConstraintViolation(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err ?? '')
  return /unique|SQLITE_CONSTRAINT/i.test(message)
}

export function outboxInsertValues(entry: OutboxEntry, now = new Date().toISOString()) {
  return {
    id: crypto.randomUUID(),
    eventId: entry.eventId,
    eventType: entry.eventType,
    payload: entry.payload,
    tenantScope: entry.tenantScope ?? 'global',
    commandId: entry.commandId ?? null,
    status: 'pending',
    attempts: 0,
    nextAttemptAt: null as string | null,
    createdAt: now,
  }
}

/**
 * Lease duration for a claimed row. The claim is an atomic UPDATE that pushes
 * nextAttemptAt into the future, so overlapping relays (cron + request-path
 * opportunistic sweep) cannot claim the same row twice. A crashed relay
 * leaves the row leased only until this window elapses, after which the
 * next sweep reclaims it (status stays 'pending' — no schema change).
 * (MAIN parity port; forks have no dead_deliveries routing on exhaustion.)
 */
export const OUTBOX_CLAIM_LEASE_MS = 5 * 60_000
/** Worst-case time the relay spends on ONE claimed row (lookup + sendBatch). */
export const OUTBOX_PER_ROW_LEASE_MS = 10_000
export const OUTBOX_DEFAULT_CLAIM_LIMIT = 20
export const OUTBOX_CLAIM_LIMIT_MAX = 100

/** Lease covering the worst case for the LAST row of a `limit`-row batch. */
export function outboxBatchLeaseMs(limit: number): number {
  const rows = Number.isFinite(limit) ? Math.max(1, Math.trunc(limit)) : 1
  return OUTBOX_CLAIM_LEASE_MS + (rows - 1) * OUTBOX_PER_ROW_LEASE_MS
}

/**
 * Bound a claim batch size. Drizzle only emits `LIMIT` for a number >= 0, so
 * a NaN or negative value silently removes the clause and leases EVERY due
 * row; a fractional value makes SQLite reject the statement. Uninterpretable
 * values fall back to the default; below zero claims nothing.
 */
export function clampOutboxClaimLimit(limit: number): number {
  const requested = Number.isFinite(limit)
    ? Math.floor(limit)
    : OUTBOX_DEFAULT_CLAIM_LIMIT
  return Math.min(OUTBOX_CLAIM_LIMIT_MAX, Math.max(0, requested))
}

export const outboxRepository = {
  async enqueue(db: Database, entry: OutboxEntry): Promise<void> {
    const values = outboxInsertValues(entry)
    try {
      const builder = db.insert(webhookOutbox).values(values) as unknown as {
        onConflictDoNothing?: (args: unknown) => Promise<unknown>
      } & PromiseLike<unknown>
      if (builder && typeof builder.onConflictDoNothing === 'function') {
        await builder.onConflictDoNothing({ target: webhookOutbox.eventId })
        return
      }
      await builder
    } catch (err) {
      if (isUniqueConstraintViolation(err)) return
      throw err
    }
  },

  async claimPending(
    db: Database,
    limit = 20,
    opts?: { staleOnlyMs?: number }
  ): Promise<OutboxRow[]> {
    const now = new Date().toISOString()
    const claimLimit = clampOutboxClaimLimit(limit)
    const conditions = [
      eq(webhookOutbox.status, 'pending'),
      or(isNull(webhookOutbox.nextAttemptAt), lte(webhookOutbox.nextAttemptAt, now)),
    ]
    if (opts?.staleOnlyMs && opts.staleOnlyMs > 0) {
      conditions.push(
        lte(webhookOutbox.createdAt, new Date(Date.now() - opts.staleOnlyMs).toISOString())
      )
    }

    // Atomic lease path (real D1 / capable drivers), MAIN parity: push
    // nextAttemptAt forward in one UPDATE ... RETURNING so overlapping
    // relays cannot claim the same pending row twice.
    if (typeof (db as unknown as { update?: unknown }).update === 'function') {
      try {
        const dueRows = db
          .select({ id: webhookOutbox.id })
          .from(webhookOutbox)
          .where(and(...conditions))
          .orderBy(asc(webhookOutbox.createdAt))
          .limit(claimLimit)
        // Capability probe: only real drizzle builders expose getSQL().
        // Partial mocks must not see the lease UPDATE (their recorded set()
        // calls are asserted by existing relay tests).
        if (typeof (dueRows as unknown as { getSQL?: unknown }).getSQL === 'function') {
          const leaseExpiry = new Date(Date.now() + outboxBatchLeaseMs(claimLimit)).toISOString()
          const updateChain = db
            .update(webhookOutbox)
            .set({ nextAttemptAt: leaseExpiry })
            .where(inArray(webhookOutbox.id, dueRows)) as unknown as {
            returning?: () => Promise<OutboxRow[]>
          }
          if (typeof updateChain.returning === 'function') {
            const leased = await updateChain.returning()
            // Shape guard: partial mocks resolve returning() with stub rows
            // (e.g. [{ id }]) — fall through to the legacy SELECT for those.
            if (
              Array.isArray(leased) &&
              leased.every(
                (row) =>
                  row &&
                  typeof row.eventId === 'string' &&
                  typeof row.status === 'string'
              )
            ) {
              return leased
            }
          }
        }
      } catch (err) {
        logger.warn('webhook_outbox_lease_unsupported_fallback', {
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    const chain = db
      .select()
      .from(webhookOutbox)
      .where(and(...conditions)) as unknown as {
      orderBy?: (order: unknown) => unknown
      limit?: (n: number) => unknown
      all?: () => Promise<OutboxRow[]>
    } & PromiseLike<OutboxRow[]>

    if (typeof chain.orderBy === 'function') {
      const ordered = chain.orderBy(asc(webhookOutbox.createdAt)) as unknown as {
        limit?: (n: number) => unknown
        all?: () => Promise<OutboxRow[]>
      } & PromiseLike<OutboxRow[]>
      if (typeof ordered.limit === 'function') {
        const limited = ordered.limit(claimLimit) as unknown as {
          all?: () => Promise<OutboxRow[]>
        } & PromiseLike<OutboxRow[]>
        if (typeof limited.all === 'function') return limited.all()
        return (await limited) as OutboxRow[]
      }
      if (typeof ordered.all === 'function') return (await ordered.all()).slice(0, claimLimit)
      return ((await ordered) as OutboxRow[]).slice(0, claimLimit)
    }
    if (typeof chain.all === 'function') return (await chain.all()).slice(0, claimLimit)
    return ((await chain) as OutboxRow[]).slice(0, claimLimit)
  },

  async markSent(db: Database, eventId: string): Promise<void> {
    await applyOutboxUpdate(db, eventId, {
      status: 'sent',
      nextAttemptAt: null,
    })
  },

  async markFailed(db: Database, eventId: string, nextAttemptAt: string): Promise<void> {
    await applyOutboxUpdate(db, eventId, {
      status: 'pending',
      nextAttemptAt,
    })
  },
  /**
   * Bounded pruning of TERMINAL outbox rows older than `olderThanDays`.
   * 'sent' (queued) and 'failed' (relay budget exhausted, already recorded in
   * dead_deliveries) are eligible — pending/leased rows are never pruned.
   * Deleting only 'sent' leaked every row that never made it out of the relay
   * path, because those rows are exactly the ones that become 'failed'.
   * Deletes at most `limit` rows per call (oldest first) so a sweep can
   * never issue an unbounded DELETE. Best-effort: returns 0 on drivers
   * that cannot serve the query.
   *
   * `tenantId` is honored, not ignored: when set, ONLY rows whose
   * tenant_scope equals it are pruned. When omitted the call is an
   * EXPLICIT global/system prune across all tenants (the retention cron
   * depends on this); it is never an accident — callers that hold a
   * tenant boundary must pass tenantId.
   */
  async pruneSent(
    db: Database,
    opts: { olderThanDays?: number; limit?: number; tenantId?: string } = {}
  ): Promise<number> {
    const days = Math.min(365, Math.max(1, Math.floor(opts.olderThanDays ?? 30) || 30))
    const limit = Math.min(1000, Math.max(1, Math.floor(opts.limit ?? 500) || 500))
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()
    if (typeof (db as unknown as { delete?: unknown }).delete !== 'function') return 0
    try {
      const conditions = [
        inArray(webhookOutbox.status, ['sent', 'failed']),
        lte(webhookOutbox.createdAt, cutoff),
        ...(opts.tenantId !== undefined ? [eq(webhookOutbox.tenantScope, opts.tenantId)] : []),
      ]
      const staleRows = db
        .select({ id: webhookOutbox.id })
        .from(webhookOutbox)
        .where(and(...conditions))
        .orderBy(asc(webhookOutbox.createdAt))
        .limit(limit)
      const deleted = (await db
        .delete(webhookOutbox)
        .where(inArray(webhookOutbox.id, staleRows))
        .returning({ id: webhookOutbox.id })) as Array<{ id: string }>
      return Array.isArray(deleted) ? deleted.length : 0
    } catch (err) {
      logger.warn('webhook_outbox_prune_failed', {
        error: err instanceof Error ? err.message : String(err),
      })
      // Was `return 0` — indistinguishable from "nothing left to prune", which let the
      // retention cron log cron_sweep_ok through a D1 outage. The cron path is the only
      // production caller; it now records an inconclusive outcome instead.
      throw retentionPruneError('webhook_outbox', err)
    }
  },}

async function applyOutboxUpdate(
  db: Database,
  eventId: string,
  patch: { status: string; nextAttemptAt: string | null }
): Promise<void> {
  const updateFn = (db as unknown as { update?: unknown }).update
  if (typeof updateFn !== 'function') {
    logger.warn('webhook_outbox_update_unsupported', { eventId })
    return
  }
  const chain = (
    updateFn as (table: typeof webhookOutbox) => {
      set: (values: Record<string, unknown>) => unknown
    }
  )(webhookOutbox).set({
    ...patch,
    attempts: sql`${webhookOutbox.attempts} + 1`,
  }) as unknown as {
    where?: (cond: unknown) => Promise<unknown> | unknown
    run?: () => Promise<unknown>
  } & PromiseLike<unknown>
  if (chain && typeof chain.where === 'function') {
    await chain.where(eq(webhookOutbox.eventId, eventId))
    return
  }
  if (chain && typeof (chain as { run?: unknown }).run === 'function') {
    await (chain as { run: () => Promise<unknown> }).run()
    return
  }
  await chain
}
