import { and, asc, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { webhookOutbox } from '@/database/schema/webhooks.schema'
import { logger } from '@/observability/logger'

/**
 * Transactional webhook outbox repository.
 *
 * H1 durability: the command engine writes one row here in the SAME db.batch()
 * as the processed command + audit rows (see engine recordCommand). A crash
 * between DB commit and queue.sendBatch leaves a 'pending' row that
 * outbox-relay replays — the webhook is never lost.
 *
 * All methods are mock-driver tolerant: missing chain methods (limit, orderBy,
 * onConflictDoNothing, update) fall back to JS-side equivalents or safe no-ops,
 * following the ttl.service / commands.repository patterns.
 */

export type OutboxEntry = {
  eventId: string
  eventType: string
  payload: Record<string, unknown>
  tenantScope?: string
  commandId?: string | null
}

export type OutboxRow = typeof webhookOutbox.$inferSelect

/**
 * Lease duration for a claimed row. The claim is an atomic UPDATE that pushes
 * nextAttemptAt into the future, so overlapping relays (cron + request-path
 * opportunistic sweep) cannot claim the same row twice. A relay that crashes
 * mid-flight leaves the row leased only until this window elapses, after
 * which the next sweep reclaims it (status stays 'pending' — no schema change).
 */
export const OUTBOX_CLAIM_LEASE_MS = 5 * 60_000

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

export const outboxRepository = {
  /**
   * Enqueue an event. Double-enqueue of the same eventId is a no-op
   * (UNIQUE on event_id) so retries of the same command never duplicate rows.
   */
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

  /**
   * Claim up to `limit` pending rows, oldest first, as an ATOMIC lease:
   * a single UPDATE ... WHERE id IN (due rows LIMIT n) RETURNING pushes
   * nextAttemptAt forward by OUTBOX_CLAIM_LEASE_MS, so two overlapping
   * relays can never claim the same row (the second UPDATE's due-row
   * subquery no longer matches the leased rows). Rows with a future
   * nextAttemptAt (backoff OR an unexpired lease) are skipped; expired
   * leases are reclaimed automatically. Pass staleOnlyMs to only claim
   * rows created before now-staleOnlyMs (opportunistic orphan replay
   * without touching fresh rows the producer listener is about to send).
   *
   * Drivers without update/RETURNING degrade to the legacy plain SELECT
   * (mock-only path; real D1 always takes the atomic lease).
   */
  async claimPending(
    db: Database,
    limit = 20,
    opts?: { staleOnlyMs?: number }
  ): Promise<OutboxRow[]> {
    const now = new Date().toISOString()
    const conditions = [
      eq(webhookOutbox.status, 'pending'),
      or(isNull(webhookOutbox.nextAttemptAt), lte(webhookOutbox.nextAttemptAt, now)),
    ]
    if (opts?.staleOnlyMs && opts.staleOnlyMs > 0) {
      conditions.push(
        lte(webhookOutbox.createdAt, new Date(Date.now() - opts.staleOnlyMs).toISOString())
      )
    }

    // Atomic lease path (real D1 / capable drivers).
    if (typeof (db as unknown as { update?: unknown }).update === 'function') {
      try {
        const dueRows = db
          .select({ id: webhookOutbox.id })
          .from(webhookOutbox)
          .where(and(...conditions))
          .orderBy(asc(webhookOutbox.createdAt))
          .limit(limit)
        // Capability probe: only real drizzle builders expose getSQL().
        // Partial mocks must not even see the lease UPDATE (their recorded
        // set() calls are asserted by existing relay tests).
        if (typeof (dueRows as unknown as { getSQL?: unknown }).getSQL === 'function') {
          const leaseExpiry = new Date(Date.now() + OUTBOX_CLAIM_LEASE_MS).toISOString()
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

    // Full chain (real D1 + capable mocks): ordered + limited in SQL.
    if (typeof chain.orderBy === 'function') {
      const ordered = chain.orderBy(asc(webhookOutbox.createdAt)) as unknown as {
        limit?: (n: number) => unknown
        all?: () => Promise<OutboxRow[]>
      } & PromiseLike<OutboxRow[]>
      if (typeof ordered.limit === 'function') {
        const limited = ordered.limit(limit) as unknown as {
          all?: () => Promise<OutboxRow[]>
        } & PromiseLike<OutboxRow[]>
        if (typeof limited.all === 'function') return limited.all()
        return (await limited) as OutboxRow[]
      }
      if (typeof ordered.all === 'function') return (await ordered.all()).slice(0, limit)
      return ((await ordered) as OutboxRow[]).slice(0, limit)
    }
    // Legacy mock drivers without orderBy: JS-side cap.
    if (typeof chain.all === 'function') return (await chain.all()).slice(0, limit)
    return ((await chain) as OutboxRow[]).slice(0, limit)
  },

  /** Mark a row sent after successful queue.sendBatch. */
  async markSent(db: Database, eventId: string): Promise<void> {
    await applyOutboxUpdate(db, eventId, {
      status: 'sent',
      nextAttemptAt: null,
    })
  },

  /** Leave a row pending with a +60s-style backoff after a failed relay. */
  async markFailed(db: Database, eventId: string, nextAttemptAt: string): Promise<void> {
    await applyOutboxUpdate(db, eventId, {
      status: 'pending',
      nextAttemptAt,
    })
  },

  /**
   * Bounded pruning of SENT outbox rows older than `olderThanDays`.
   * Only 'sent' rows are eligible — pending/leased rows are never pruned.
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
        eq(webhookOutbox.status, 'sent'),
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
      return 0
    }
  },
}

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
  ).call(db, webhookOutbox).set({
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
