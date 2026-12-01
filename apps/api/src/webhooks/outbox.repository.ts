import { and, asc, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { webhookOutbox } from '@/database/schema/webhooks.schema'
import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'
import { recordDeadDelivery } from './dead-letter.repository'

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

/**
 * Lease duration for a claimed row. The claim is an atomic UPDATE that pushes
 * nextAttemptAt into the future, so overlapping relays (cron + request-path
 * opportunistic sweep) cannot claim the same row twice. A relay that crashes
 * mid-flight leaves the row leased only until this window elapses, after
 * which the next sweep reclaims it (status stays 'pending' — no schema change).
 */
export const OUTBOX_CLAIM_LEASE_MS = 5 * 60_000

/**
 * Worst-case time the relay spends on ONE claimed row (subscription lookup +
 * queue.sendBatch) — see outbox-relay.ts walking the batch sequentially.
 */
export const OUTBOX_PER_ROW_LEASE_MS = 10_000

/**
 * Relay budget for a row. applyOutboxUpdate() counts every markSent/markFailed
 * and nothing else decrements it, so past this ceiling the row stops joining
 * the relay path and is recorded in dead_deliveries instead — otherwise a row
 * that can never be sent is re-claimed on every sweep forever.
 */
export const MAX_OUTBOX_ATTEMPTS = 10

/**
 * Lease for a whole claim batch. One fixed deadline for the entire batch meant
 * rows near the end were still unprocessed once their lease expired, so an
 * overlapping sweep re-claimed and re-sent them. The deadline must therefore
 * cover the worst case for the LAST row of a `limit`-row batch.
 */
export function outboxBatchLeaseMs(limit: number): number {
  const rows = Number.isFinite(limit) ? Math.max(1, Math.trunc(limit)) : 1
  return OUTBOX_CLAIM_LEASE_MS + (rows - 1) * OUTBOX_PER_ROW_LEASE_MS
}

/**
 * Default / ceiling for one relay claim batch. `relayOutbox` budgets 20 rows on
 * the request path and 50 on the cron path, so 100 leaves headroom while still
 * bounding what a single Worker invocation can push onto the queue.
 */
export const OUTBOX_DEFAULT_CLAIM_LIMIT = 20
export const OUTBOX_CLAIM_LIMIT_MAX = 100

/**
 * Bound a claim batch size. Drizzle only emits `LIMIT` for a number `>= 0`
 * (drizzle-orm/sqlite-core/dialect.js:213), so a NaN or negative value silently
 * removes the clause and leases EVERY due row in the table — and a fractional
 * value makes SQLite reject the statement outright. A value that cannot be
 * interpreted falls back to the default; anything below zero claims nothing
 * (`limit: 0` is how the light retention pass says "do not relay").
 */
export function clampOutboxClaimLimit(limit: number): number {
  const requested = Number.isFinite(limit)
    ? Math.floor(limit)
    : OUTBOX_DEFAULT_CLAIM_LIMIT
  return Math.min(OUTBOX_CLAIM_LIMIT_MAX, Math.max(0, requested))
}

/**
 * Dead-letter discriminator for an exhausted OUTBOX row.
 *
 * An outbox dead row is NOT a queue message: it holds the ORIGINAL event and
 * the tenant scope, because the message shape (webhookId, url, retry config)
 * belongs to the subscriptions that exist AT RELAY TIME, not at failure time.
 * The tag is what lets `redriveDeadDeliveries` tell an intent apart from a
 * consumer-written queue-message row instead of casting a payload to a type it
 * was never (see dead-letter.repository).
 */
export const OUTBOX_DEAD_LETTER_KIND = 'outbox_intent'

/** Reconstructed outbox intent, as stored in dead_deliveries.payload. */
export type OutboxDeadLetterIntent = {
  eventId: string
  eventType: string
  tenantScope: string
  commandId: string | null
  event: Record<string, unknown>
}

/**
 * Single source of truth for the dead-letter payload of an exhausted row. The
 * redrive path reads this same shape back through
 * `parseOutboxDeadLetterIntent`, so the two halves cannot drift.
 */
export function outboxDeadLetterPayload(row: OutboxRow) {
  return {
    kind: OUTBOX_DEAD_LETTER_KIND,
    outboxEventId: row.eventId,
    eventType: row.eventType,
    tenantId: row.tenantScope,
    commandId: row.commandId ?? null,
    reason: 'outbox_attempts_exhausted',
    event: row.payload,
  }
}

/**
 * True when a dead-letter payload CLAIMS to be an outbox intent. Kept apart
 * from `parseOutboxDeadLetterIntent` so a tagged-but-malformed row is still
 * routed to the intent branch instead of being mistaken for a queue message.
 */
export function isOutboxDeadLetterPayload(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false
  const raw = payload as Record<string, unknown>
  return raw.kind === OUTBOX_DEAD_LETTER_KIND ||
    (raw.kind === undefined && raw.reason === 'outbox_attempts_exhausted')
}

/**
 * Read an intent back out of a dead-letter payload. Returns null for anything
 * that is not a complete, well-typed intent (including a plain
 * `WebhookQueueMessage`, which has no `kind`) — callers must then keep the row.
 * Fail closed: a partially-shaped intent must never be rebuilt into a queueable
 * row, because the rebuild would be invented rather than recovered.
 */
export function parseOutboxDeadLetterIntent(payload: unknown): OutboxDeadLetterIntent | null {
  if (!isOutboxDeadLetterPayload(payload)) return null
  const raw = payload as Record<string, unknown>
  const eventId = typeof raw.outboxEventId === 'string' ? raw.outboxEventId.trim() : ''
  const eventType = typeof raw.eventType === 'string' ? raw.eventType.trim() : ''
  const tenantScope = typeof raw.tenantId === 'string' ? raw.tenantId.trim() : ''
  const event = raw.event
  if (!eventId || !eventType || !tenantScope) return null
  if (!event || typeof event !== 'object' || Array.isArray(event)) return null
  const commandId = typeof raw.commandId === 'string' && raw.commandId.trim().length > 0
    ? raw.commandId.trim()
    : null
  return { eventId, eventType, tenantScope, commandId, event: event as Record<string, unknown> }
}

/** Raw D1 binding behind a Drizzle instance (needed by the dead-letter SQL). */
function rawD1(db: Database): D1Database | undefined {
  const client =
    (db as unknown as { $client?: unknown }).$client ??
    (db as unknown as { session?: { client?: unknown } }).session?.client
  return typeof (client as D1Database | undefined)?.prepare === 'function'
    ? (client as D1Database)
    : undefined
}

/**
 * Record an exhausted relay row in dead_deliveries. The payload keeps the
 * original outbox intent (event id, type, tenant, event body) for operators;
 * it is an audit/recovery record, not a ready-made queue message.
 */
async function deadLetterOutboxRow(db: Database, row: OutboxRow): Promise<boolean> {
  return recordDeadDelivery(rawD1(db), {
    payload: outboxDeadLetterPayload(row),
    error: `Outbox relay exhausted after ${row.attempts} relay attempts`,
    attempts: row.attempts,
  })
}

/**
 * W3 ceiling gate: split claimed rows into relayable vs exhausted, dead-lettering
 * the exhausted ones and taking them out of the pending set permanently.
 */
async function routeExhausted(db: Database, rows: OutboxRow[]): Promise<OutboxRow[]> {
  const relayable: OutboxRow[] = []
  for (const row of rows) {
    if ((row.attempts ?? 0) < MAX_OUTBOX_ATTEMPTS) {
      relayable.push(row)
      continue
    }
    if (await deadLetterOutboxRow(db, row)) {
      await applyOutboxUpdate(db, row.eventId, { status: 'failed', nextAttemptAt: null })
    }
  }
  return relayable
}

export function isUniqueConstraintViolation(err: unknown): boolean {
  let cause = err
  while (cause instanceof Error) {
    if (/UNIQUE constraint|SQLITE_CONSTRAINT_UNIQUE/i.test(cause.message)) return true
    cause = cause.cause
  }
  return typeof cause === 'string' && /UNIQUE constraint|SQLITE_CONSTRAINT_UNIQUE/i.test(cause)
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
   * nextAttemptAt forward by outboxBatchLeaseMs(claimLimit), so two overlapping
   * relays can never claim the same row (the second UPDATE's due-row
   * subquery no longer matches the leased rows). The batch, not the single
   * row, sets the lease: the relay walks rows sequentially, so a fixed
   * per-batch deadline left late rows re-claimable while still queued.
   * Rows with a future
   * nextAttemptAt (backoff OR an unexpired lease) are skipped; expired
   * leases are reclaimed automatically. Pass staleOnlyMs to only claim
   * rows created before now-staleOnlyMs (opportunistic orphan replay
   * without touching fresh rows the producer listener is about to send).
   *
   * Rows at or past MAX_OUTBOX_ATTEMPTS are NOT returned: they are marked
   * terminal ('failed') and recorded in dead_deliveries, which is what stops a
   * permanently failing row from relaying on every sweep forever.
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

    // Atomic lease path (real D1 / capable drivers).
    if (typeof (db as unknown as { update?: unknown }).update === 'function') {
      try {
        const dueRows = db
          .select({ id: webhookOutbox.id })
          .from(webhookOutbox)
          .where(and(...conditions))
          .orderBy(asc(webhookOutbox.createdAt))
          .limit(claimLimit)
        // Capability probe: only real drizzle builders expose getSQL().
        // Partial mocks must not even see the lease UPDATE (their recorded
        // set() calls are asserted by existing relay tests).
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
              return routeExhausted(db, leased)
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
        const limited = ordered.limit(claimLimit) as unknown as {
          all?: () => Promise<OutboxRow[]>
        } & PromiseLike<OutboxRow[]>
        if (typeof limited.all === 'function') return routeExhausted(db, await limited.all())
        return routeExhausted(db, (await limited) as OutboxRow[])
      }
      if (typeof ordered.all === 'function') {
        return routeExhausted(db, (await ordered.all()).slice(0, claimLimit))
      }
      return routeExhausted(db, ((await ordered) as OutboxRow[]).slice(0, claimLimit))
    }
    // Legacy mock drivers without orderBy: JS-side cap.
    if (typeof chain.all === 'function') {
      return routeExhausted(db, (await chain.all()).slice(0, claimLimit))
    }
    return routeExhausted(db, ((await chain) as OutboxRow[]).slice(0, claimLimit))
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
   * Restore an exhausted (or already-pruned) outbox row so the relay picks the
   * event up again with a FRESH relay budget. This is the only honest redrive
   * for an outbox intent: the queue message is rebuilt at relay time from the
   * subscriptions that exist then, instead of a dead payload being cast into a
   * shape it never had.
   *
   * Returns true ONLY when the row is proven 'pending' afterwards. Callers must
   * keep the dead-letter record until then — deleting it first would destroy the
   * only evidence that the event is owed.
   */
  async requeueForRedrive(
    db: Database,
    intent: OutboxDeadLetterIntent | null
  ): Promise<boolean> {
    if (!intent) return false
    if (typeof (db as unknown as { select?: unknown }).select !== 'function') {
      logger.warn('webhook_outbox_redrive_unsupported', { eventId: intent.eventId })
      return false
    }
    const before = await readOutboxStatus(db, intent.eventId)
    // Already pending (e.g. a duplicate dead row): nothing to restore.
    if (before === 'pending') return true
    try {
      if (before === null) await insertRequeuedRow(db, intent)
      else await reopenOutboxRow(db, intent)
    } catch (err) {
      logger.warn('webhook_outbox_redrive_failed', {
        eventId: intent.eventId,
        error: err instanceof Error ? err.message : String(err),
      })
      return false
    }
    const after = await readOutboxStatus(db, intent.eventId)
    if (after !== 'pending') {
      incrementMetric('webhook_outbox_redrive_unproven_total', {})
      logger.warn('webhook_outbox_redrive_unproven', {
        eventId: intent.eventId,
        status: after ?? 'missing',
      })
      return false
    }
    logger.info('webhook_outbox_redriven', {
      eventId: intent.eventId,
      recreated: before === null,
    })
    return true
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
  },
}

/** Status of one outbox row by event id, or null when there is no such row. */
async function readOutboxStatus(db: Database, eventId: string): Promise<string | null> {
  try {
    const chain = db
      .select({ status: webhookOutbox.status })
      .from(webhookOutbox)
      .where(eq(webhookOutbox.eventId, eventId))
      .limit(1) as unknown as { all?: () => Promise<Array<{ status?: unknown }>> } & PromiseLike<
      Array<{ status?: unknown }>
    >
    const rows = typeof chain?.all === 'function' ? await chain.all() : await chain
    const first = Array.isArray(rows) ? rows[0] : undefined
    return typeof first?.status === 'string' ? first.status : null
  } catch (err) {
    logger.warn('webhook_outbox_redrive_read_failed', {
      eventId,
      error: err instanceof Error ? err.message : String(err),
    })
    return null
  }
}

/** Reopen a terminal row: pending, zeroed budget, original payload kept intact. */
async function reopenOutboxRow(db: Database, intent: OutboxDeadLetterIntent): Promise<void> {
  const chain = db.update(webhookOutbox).set({
    status: 'pending',
    attempts: 0,
    nextAttemptAt: null,
    eventType: intent.eventType,
    tenantScope: intent.tenantScope,
    payload: intent.event,
  }) as unknown as {
    where: (cond: unknown) => PromiseLike<unknown> | unknown
  }
  await chain.where(eq(webhookOutbox.eventId, intent.eventId))
}

/**
 * Rebuild a row the retention prune already removed. A UNIQUE collision means
 * the event id came back in the meantime (concurrent redrive), which is the
 * outcome we wanted anyway.
 */
async function insertRequeuedRow(db: Database, intent: OutboxDeadLetterIntent): Promise<void> {
  const values = outboxInsertValues({
    eventId: intent.eventId,
    eventType: intent.eventType,
    payload: intent.event,
    tenantScope: intent.tenantScope,
    commandId: intent.commandId,
  })
  const builder = db.insert(webhookOutbox).values(values) as unknown as {
    onConflictDoNothing?: (args: unknown) => PromiseLike<unknown> | unknown
  } & PromiseLike<unknown>
  if (typeof builder.onConflictDoNothing === 'function') {
    await builder.onConflictDoNothing({ target: webhookOutbox.eventId })
    return
  }
  try {
    await builder
  } catch (err) {
    if (isUniqueConstraintViolation(err)) return
    throw err
  }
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
