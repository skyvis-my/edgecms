import { and, asc, eq, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { assetVariants, assets, r2GcOutbox } from '@/database/schema/assets.schema'
import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'

export type R2GcRow = typeof r2GcOutbox.$inferSelect

/** R5 P2 #44 (SAAS parity): distinguish 'sweep inconclusive' (claim
 * outage — owed deletes unattempted) from an idle outbox (zero deletes). */
export function isR2GcSweepInconclusive(result: unknown): boolean {
  return (
    typeof result === 'object' &&
    result !== null &&
    (result as { inconclusive?: unknown }).inconclusive === true
  )
}

const R2_GC_RETRY_DELAY_MS = 5 * 60 * 1000
/** R7 P1 (MAIN parity): retry delay ceiling. */
const R2_GC_MAX_RETRY_DELAY_MS = 6 * 60 * 60 * 1000
const R2_GC_BACKOFF_MULTIPLIER = 2
/**
 * R7 P1 (MAIN parity): attempts ceiling before a key is terminally
 * 'abandoned' (plain TEXT status, no migration). Paired with exponential
 * backoff (5/10/20/40m) so a short R2 outage cannot burn the budget.
 */
export const R2_GC_MAX_ATTEMPTS = 5
/** Base lease for a claimed batch (written into nextAttemptAt; 60s + 5s/row). */
export const R2_GC_CLAIM_LEASE_MS = 60_000
export const R2_GC_PER_ROW_LEASE_MS = 5_000
/** Terminal states no sweeper may claim. */
export const R2_GC_TERMINAL_STATUSES = ['sent', 'abandoned'] as const
/** Only 'sent' rows are prunable; 'abandoned' is owed-work evidence, never deleted. */
export const R2_GC_PRUNABLE_STATUSES = ['sent'] as const
export const R2_GC_TERMINAL_RETENTION_MS = 24 * 60 * 60 * 1000

export function r2GcBatchLeaseMs(limit: number): number {
  const rows = Number.isFinite(limit) ? Math.max(1, Math.trunc(limit)) : 1
  return R2_GC_CLAIM_LEASE_MS + (rows - 1) * R2_GC_PER_ROW_LEASE_MS
}

/**
 * Claim fence token (MAIN parity): the lease timestamp claimPending wrote
 * into nextAttemptAt. string = eq fence, null = IS NULL fence,
 * undefined = unfenced legacy caller (never from sweep code).
 */
export type R2GcClaimToken = string | null

/** R5 P2 #32 (MAIN parity): rows per INSERT chunk (7 cols x 12 = 84 bound params). */
export const R2_GC_INTENT_MIN_AGE_MS = 10 * 60 * 1000

export const R2_GC_ENQUEUE_CHUNK_SIZE = 12
/** R8 P1#8 (MAIN parity): live-ref / claim-token re-read chunk size. */
const R2_GC_LIVE_REF_CHUNK_SIZE = 50

function retryDelayMs(failuresSoFar: number): number {
  const exponent = Math.max(0, Math.floor(failuresSoFar))
  return Math.min(
    R2_GC_MAX_RETRY_DELAY_MS,
    R2_GC_RETRY_DELAY_MS * R2_GC_BACKOFF_MULTIPLIER ** Math.min(exponent, 10)
  )
}

function backoffIso(failuresSoFar = 0): string {
  return new Date(Date.now() + retryDelayMs(failuresSoFar)).toISOString()
}

export const r2GcRepository = {
  async enqueueKeys(
    db: Database,
    tenantId: string,
    keys: string[],
    // R6 P1 parity (MAIN): deferred claim — pre-put upload intents stay
    // unclaimable until the grace window passes, so a sweep cannot race
    // the row commit that follows the enqueue.
    options?: { notBefore?: string }
  ): Promise<boolean> {
    const uniqueKeys = [...new Set(keys)].filter((k) => k.length > 0)
    if (uniqueKeys.length === 0) return true
    if (typeof (db as unknown as { insert?: unknown }).insert !== 'function') return false
    const now = new Date().toISOString()
    // R5 P2 #32 (MAIN parity): chunk inserts at R2_GC_ENQUEUE_CHUNK_SIZE so a
    // bulk delete enqueues thousands of keys without one statement blowing
    // D1's bound-parameter limit (the old single INSERT failed wholesale
    // past ~140 keys, silently downgrading durability to rollback-only).
    for (let offset = 0; offset < uniqueKeys.length; offset += R2_GC_ENQUEUE_CHUNK_SIZE) {
      const chunkKeys = uniqueKeys.slice(offset, offset + R2_GC_ENQUEUE_CHUNK_SIZE)
      const rows = chunkKeys.map((objectKey) => ({
        id: crypto.randomUUID(),
        tenantId,
        objectKey,
        status: 'pending',
        attempts: 0,
        nextAttemptAt: (options?.notBefore ?? null) as string | null,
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
          onConflictDoUpdate?: (args: unknown) => Promise<unknown>
        } & PromiseLike<unknown>
        if (pending && typeof pending.onConflictDoUpdate === 'function') {
          // R9 P2-25 (MAIN enqueueChunk parity): revive only resumable rows.
          // - cancelled: clean budget at the proposed deferral.
          // - pending: keep attempts (no budget theft) and never pull a
          //   lease/backoff nextAttemptAt earlier than already scheduled.
          // - sent: only with a deferral (a new upload intent legitimately
          //   re-queues it); without one 'sent' stays terminal history.
          // - abandoned: never touched.
          // Target stays object_key-only: the forks' schema has a global
          // unique on object_key (MAIN's composite (tenant_id, object_key)
          // index is migration-gated there).
          const notBefore = options?.notBefore ?? null
          const resumableStatuses: string[] = ['pending', 'cancelled']
          if (notBefore !== null) resumableStatuses.push('sent')
          const upsert = pending.onConflictDoUpdate({
            target: r2GcOutbox.objectKey,
            set: {
              status: 'pending',
              createdAt: sql`CASE WHEN ${r2GcOutbox.status} = 'sent' THEN ${now} ELSE ${r2GcOutbox.createdAt} END`,
              attempts: sql`CASE WHEN ${r2GcOutbox.status} = 'cancelled' OR ${r2GcOutbox.status} = 'sent' THEN 0 ELSE ${r2GcOutbox.attempts} END`,
              nextAttemptAt: sql`CASE
                WHEN ${r2GcOutbox.status} = 'cancelled' THEN ${notBefore}
                WHEN ${r2GcOutbox.status} = 'sent' THEN ${notBefore}
                WHEN ${notBefore} IS NULL THEN ${r2GcOutbox.nextAttemptAt}
                WHEN ${r2GcOutbox.nextAttemptAt} IS NULL THEN ${notBefore}
                WHEN ${r2GcOutbox.nextAttemptAt} < ${notBefore} THEN ${notBefore}
                ELSE ${r2GcOutbox.nextAttemptAt}
              END`,
            },
            setWhere: inArray(r2GcOutbox.status, resumableStatuses),
          }) as unknown as
            | { returning?: (args?: unknown) => Promise<unknown> }
            | undefined
          if (upsert && typeof upsert.returning === 'function') {
            const returned = await upsert.returning({ id: r2GcOutbox.id })
            // Rows the setWhere excluded (abandoned, or sent without a
            // deferral) match nothing: claiming durability for them would
            // silently leak the delete. Honest false -> caller fallback.
            if (!Array.isArray(returned) || returned.length !== rows.length) return false
          } else {
            await upsert
          }
        } else if (pending && typeof pending.onConflictDoNothing === 'function') {
          await pending.onConflictDoNothing({ target: r2GcOutbox.objectKey })
        } else {
          await pending
        }
      } catch (err) {
        if (err instanceof Error && /unique|SQLITE_CONSTRAINT/i.test(err.message)) continue
        logger.warn('r2_gc_enqueue_failed', {
          tenantId,
          count: uniqueKeys.length,
          persistedBefore: offset,
          error: err instanceof Error ? err.message : String(err),
        })
        return false
      }
    }
    return true
  },

  /**
   * R7 P2 (MAIN parity): requeue long-abandoned rows. 'abandoned' rows are
   * never pruned (only record of an owed delete) but were never retried
   * either — a key abandoned during an R2 outage stayed billed forever.
   * Rows abandoned at least `olderThanDays` ago (by created_at — no
   * updated_at column) return to 'pending' with a fresh attempt budget;
   * deletes are idempotent and the sweep live-row guard still runs first.
   */
  async requeueStaleAbandoned(
    db: Database,
    opts: { tenantId?: string; olderThanDays?: number; limit?: number } = {}
  ): Promise<number> {
    if (typeof (db as unknown as { select?: unknown }).select !== 'function') return 0
    if (typeof (db as unknown as { update?: unknown }).update !== 'function') return 0
    const olderThanDays = Math.min(365, Math.max(1, Math.floor(opts.olderThanDays ?? 7) || 7))
    const limit = Math.min(100, Math.max(1, Math.floor(opts.limit ?? 100) || 100))
    const cutoff = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000).toISOString()
    const conditions = and(
      eq(r2GcOutbox.status, 'abandoned'),
      lt(r2GcOutbox.createdAt, cutoff),
      ...(opts.tenantId ? [eq(r2GcOutbox.tenantId, opts.tenantId)] : [])
    )
    const chain = db
      .select({ id: r2GcOutbox.id })
      .from(r2GcOutbox)
      .where(conditions)
      .orderBy(asc(r2GcOutbox.createdAt))
      .limit(limit) as unknown as {
      all?: () => Promise<Array<{ id: string }>>
    } & PromiseLike<Array<{ id: string }>>
    const stale = (typeof chain.all === 'function' ? await chain.all() : await chain) as Array<{ id: string }>
    const ids = stale.map((row) => row.id).filter((id) => typeof id === 'string')
    if (ids.length === 0) return 0
    // R34 P2-8: chunk the UPDATE — 100 ids blew the D1 bind ceiling and
    // wedged requeue permanently on the same oldest 100 after an outage.
    for (let i = 0; i < ids.length; i += 50) {
      await db
        .update(r2GcOutbox)
        .set({ status: 'pending', attempts: 0, nextAttemptAt: null })
        .where(inArray(r2GcOutbox.id, ids.slice(i, i + 50)))
    }
    incrementMetric('r2_gc_abandoned_requeued_total', {})
    logger.info('r2_gc_abandoned_requeued', {
      tenantId: opts.tenantId ?? 'unscoped',
      count: ids.length,
      olderThanDays,
    })
    return ids.length
  },

  /**
   * Current claim tokens (nextAttemptAt) for a batch of (tenant, key) rows,
   * re-read immediately before sweep deletes. One select per tenant scope
   * (same grouping as the live-reference guard). Keys absent from the map
   * could not be read on this driver (mock fallback: proceed).
   */
  async findClaimTokens(
    db: Database,
    rows: { tenantId: string | null; objectKey: string }[]
  ): Promise<Map<string, string | null>> {
    const tokens = new Map<string, string | null>()
    if (typeof (db as unknown as { select?: unknown }).select !== 'function') return tokens
    const byScope = new Map<string, string[]>()
    for (const row of rows) {
      const scope = row.tenantId ?? 'global'
      const bucket = byScope.get(scope)
      if (bucket) bucket.push(row.objectKey)
      else byScope.set(scope, [row.objectKey])
    }
    for (const [scope, keys] of byScope) {
      for (let i = 0; i < keys.length; i += R2_GC_LIVE_REF_CHUNK_SIZE) {
        const chunk = keys.slice(i, i + R2_GC_LIVE_REF_CHUNK_SIZE)
        try {
          const found = await db
            .select({ objectKey: r2GcOutbox.objectKey, nextAttemptAt: r2GcOutbox.nextAttemptAt, status: r2GcOutbox.status })
            .from(r2GcOutbox)
            .where(and(eq(r2GcOutbox.tenantId, scope), inArray(r2GcOutbox.objectKey, chunk)))
          for (const row of found) {
            tokens.set(`${scope}\0${row.objectKey}`, row.status === 'pending' ? (row.nextAttemptAt ?? null) : null)
          }
        } catch {
          // Unreadable driver: leave keys absent (caller proceeds, mock path).
        }
      }
    }
    return tokens
  },

  async claimPending(db: Database, rawLimit = 50, tenantId?: string): Promise<R2GcRow[]> {
    // R34 P3: repo-edge clamp (callers passed unbounded limits into .limit()).
    let limit = Math.min(100, Math.max(1, Math.floor(rawLimit) || 50))
    if (typeof (db as unknown as { select?: unknown }).select !== 'function') return []
    // R4 P2: bound the claim at the repository edge — a caller-supplied
    // limit must never fetch the whole outbox into memory (the chained
    // fallback slices AFTER fetch, so the bound has to be applied here).
    limit = Math.min(100, Math.max(1, Math.floor(limit) || 50))
    const now = new Date().toISOString()
    const conditions = and(
      eq(r2GcOutbox.status, 'pending'),
      or(isNull(r2GcOutbox.nextAttemptAt), lte(r2GcOutbox.nextAttemptAt, now)),
      ...(tenantId ? [eq(r2GcOutbox.tenantId, tenantId)] : [])
    )
    // R7 P1 (MAIN parity): atomic lease — UPDATE pushes nextAttemptAt past
    // the due predicate, so overlapping sweeps (cron unscoped + POST /gc
    // tenant-scoped) can never hold the same key twice. Expired leases
    // are simply reclaimed. Capability-probed; partial drivers fall
    // through to the legacy SELECT below.
    if (typeof (db as unknown as { update?: unknown }).update === 'function') {
      try {
        const dueRows = db
          .select({ id: r2GcOutbox.id })
          .from(r2GcOutbox)
          .where(conditions)
          .orderBy(asc(r2GcOutbox.createdAt))
          .limit(limit)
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
    const chain = db
      .select()
      .from(r2GcOutbox)
      .where(conditions) as unknown as {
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

  async markSentByKey(
    db: Database,
    objectKey: string,
    tenantId?: string,
    claimToken?: R2GcClaimToken
  ): Promise<void> {
    await applyGcUpdate(db, objectKey, tenantId, { status: 'sent', nextAttemptAt: null }, claimToken)
  },

  async markFailedByKey(
    db: Database,
    objectKey: string,
    tenantId?: string,
    claimToken?: R2GcClaimToken
  ): Promise<void> {
    // R7 P1 (MAIN parity): enforce the attempt ceiling here (hardDelete
    // marks failures directly too) — at MAX_ATTEMPTS the row goes
    // terminally 'abandoned' and stops occupying the head of every batch.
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
      { status: 'pending', nextAttemptAt: backoffIso(attempts ?? 0) },
      claimToken
    )
  },

  /**
   * R7 P1 (MAIN parity): delete 'sent' rows older than the retention
   * window so the ledger stops growing without bound. 'abandoned' rows
   * are never pruned (owed-work evidence). Capped per call.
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
        ? ((await (found.limit as (n: number) => PromiseLike<Array<{ id: string }>>)(limit)) as Array<{ id: string }>)
        : ((await found) as Array<{ id: string }>)
    const ids = (Array.isArray(rows) ? rows : [])
      .map((row) => row?.id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
    if (ids.length === 0) return 0
    // R32 P2 (AST-A05): chunk the prune delete (MAIN parity).
    for (let pruneOffset = 0; pruneOffset < ids.length; pruneOffset += 50) {
      const del = (db as unknown as {
        delete: (table: typeof r2GcOutbox) => { where: (cond: unknown) => Promise<unknown> }
      }).delete(r2GcOutbox)
      await del.where(inArray(r2GcOutbox.id, ids.slice(pruneOffset, pruneOffset + 50)))
    }
    logger.info('r2_gc_pruned', { pruned: ids.length })
    return ids.length
  },
  /**
   * Retire pending intents for keys whose deletion was aborted (hardDelete
   * compensation). Tenant-predicated; only 'pending' rows are cancelled.
   */
  async cancelKeys(db: Database, tenantId: string, keys: string[]): Promise<number> {
    const uniqueKeys = [...new Set(keys)].filter((k) => k.length > 0)
    if (uniqueKeys.length === 0) return 0
    // R33 P2 (#5): chunk like MAIN — one inArray over many keys blew the D1
    // bind ceiling and the throw was swallowed at call sites.
    let cancelled = 0
    for (let i = 0; i < uniqueKeys.length; i += R2_GC_LIVE_REF_CHUNK_SIZE) {
      const chunk = uniqueKeys.slice(i, i + R2_GC_LIVE_REF_CHUNK_SIZE)
      const rows = await db
        .update(r2GcOutbox)
        .set({ status: 'cancelled' })
        .where(
          and(
            eq(r2GcOutbox.tenantId, tenantId),
            eq(r2GcOutbox.status, 'pending'),
            inArray(r2GcOutbox.objectKey, chunk)
          )
        )
        .returning({ id: r2GcOutbox.id })
      cancelled += rows.length
    }
    return cancelled
  },

  /**
   * Which of `keys` are still referenced by a LIVE asset in this tenant
   * scope? Fail-closed (MAIN parity): any read failure throws so the sweep
   * inconclusive-retries instead of deleting possibly-live objects.
   */
  async findKeysReferencedByLiveAssets(
    db: Database,
    tenantId: string,
    keys: string[]
  ): Promise<Set<string>> {
    const uniqueKeys = [...new Set(keys)].filter((k) => k.length > 0)
    const referenced = new Set<string>()
    if (uniqueKeys.length === 0) return referenced
    if (typeof (db as unknown as { select?: unknown }).select !== 'function') {
      throw new Error('r2_gc live-reference probe unsupported: driver without select')
    }
    for (let i = 0; i < uniqueKeys.length; i += 50) {
      const chunk = uniqueKeys.slice(i, i + 50)
      const originals = await db
        .select({ key: assets.originalKey })
        .from(assets)
        .where(
          and(
            eq(assets.tenantId, tenantId),
            isNull(assets.deletedAt),
            inArray(assets.originalKey, chunk)
          )
        )
      for (const row of originals) referenced.add(row.key)
      const liveAssetIds = db
        .select({ id: assets.id })
        .from(assets)
        .where(and(eq(assets.tenantId, tenantId), isNull(assets.deletedAt)))
      const variants = await db
        .select({ key: assetVariants.objectKey })
        .from(assetVariants)
        .where(
          and(
            inArray(assetVariants.objectKey, chunk),
            sql`${assetVariants.assetId} IN (${liveAssetIds})`
          )
        )
      for (const row of variants) referenced.add(row.key)
    }
    return referenced
  },
}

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
    )(r2GcOutbox).set({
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

export async function sweepR2GcOutbox(
  db: Database,
  r2: Pick<R2Bucket, 'delete'>,
  opts: { limit?: number; tenantId?: string } = {}
): Promise<{ deleted: number; failed: number; inconclusive?: boolean; reason?: string }> {
  const limit = Math.min(100, Math.max(1, Math.floor(opts.limit ?? 50) || 50))
  // R7 P1 (MAIN parity): prune aged 'sent' rows BEFORE the claim so an
  // idle tenant still drains its ledger and this sweep's own completions
  // stay inside the retention window.
  // R8 P2: contained like the requeue below — a prune (housekeeping)
  // failure must never abort owed deletes; warn and continue the sweep.
  try {
    await r2GcRepository.pruneTerminalRows(db, { tenantId: opts.tenantId })
  } catch (err) {
    logger.warn('r2_gc_prune_inconclusive', {
      tenantId: opts.tenantId ?? 'all',
      error: err instanceof Error ? err.message : String(err),
      note: 'terminal rows were not reclaimed this pass; the owed-delete sweep continues',
    })
  }
  // R7 P2 (MAIN parity): requeue long-abandoned keys before claiming.
  // Contained: a requeue failure must never abort owed deletes.
  try {
    await r2GcRepository.requeueStaleAbandoned(db, { tenantId: opts.tenantId })
  } catch (err) {
    logger.warn('r2_gc_abandoned_requeue_failed', {
      tenantId: opts.tenantId ?? 'unscoped',
      error: err instanceof Error ? err.message : String(err),
      note: 'abandoned rows were not requeued this pass; the owed-delete sweep continues',
    })
  }
  let rows: R2GcRow[]
  try {
    rows = await r2GcRepository.claimPending(db, limit, opts.tenantId)
  } catch (err) {
    // Inconclusive, never the idle shape: a D1 outage mid-claim must not
    // read as an empty outbox (MAIN parity).
    logger.error('r2_gc_claim_failed', { error: err instanceof Error ? err.message : String(err) })
    return {
      deleted: 0,
      failed: 0,
      inconclusive: true,
      reason: 'r2_gc claim failed; owed deletes were neither attempted nor confirmed absent',
    }
  }
  if (rows.length === 0) return { deleted: 0, failed: 0 }

  // Live-reference guard (MAIN parity): a stale intent must never delete an
  // object a live asset row now references (deterministic re-upload).
  let liveKeys: Set<string>
  try {
    liveKeys = new Set<string>()
    const byScope = new Map<string, string[]>()
    for (const row of rows) {
      const scope = row.tenantId ?? 'global'
      const bucket = byScope.get(scope)
      if (bucket) bucket.push(row.objectKey)
      else byScope.set(scope, [row.objectKey])
    }
    for (const [scope, keys] of byScope) {
      const referenced = await r2GcRepository.findKeysReferencedByLiveAssets(db, scope, keys)
      for (const key of referenced) liveKeys.add(`${scope}\0${key}`)
    }
  } catch (err) {
    logger.error('r2_gc_live_reference_guard_failed', {
      claimed: rows.length,
      error: err instanceof Error ? err.message : String(err),
    })
    return {
      deleted: 0,
      failed: 0,
      inconclusive: true,
      reason: 'r2_gc live-reference guard failed; claimed keys were neither deleted nor confirmed unreferenced',
    }
  }
  const deletable = rows.filter((row) => !liveKeys.has(`${row.tenantId ?? 'global'}\0${row.objectKey}`))
  if (liveKeys.size > 0) {
    logger.error('r2_gc_intent_for_live_asset', {
      keys: rows.length - deletable.length,
      reason:
        'pending r2_gc_outbox intent names a key still referenced by a live asset row; NOT deleted, intent retired as cancelled',
    })
    const doomedByScope = new Map<string, string[]>()
    for (const row of rows) {
      if (!liveKeys.has(`${row.tenantId ?? 'global'}\0${row.objectKey}`)) continue
      const scope = row.tenantId ?? 'global'
      const bucket = doomedByScope.get(scope)
      if (bucket) bucket.push(row.objectKey)
      else doomedByScope.set(scope, [row.objectKey])
    }
    for (const [scope, scopedKeys] of doomedByScope) {
      await r2GcRepository.cancelKeys(db, scope, scopedKeys).catch(() => 0)
    }
  }
  rows = deletable
  if (rows.length === 0) return { deleted: 0, failed: 0 }
  // R8 P1#8 (MAIN parity): lease fence BEFORE any delete — re-read claim
  // tokens; a confirm/deferral that landed after our claim moved the token
  // (or cancelled the row) and the stale holder must not delete.
  const currentTokens = await r2GcRepository.findClaimTokens(db, rows)
  const outcomes = await Promise.allSettled(
    rows.map(async (row) => {
      if (row.nextAttemptAt !== null && row.nextAttemptAt !== undefined) {
        const scopedKey = `${row.tenantId ?? 'global'}\0${row.objectKey}`
        const currentToken = currentTokens.get(scopedKey)
        if (currentTokens.has(scopedKey) && currentToken !== row.nextAttemptAt) {
          logger.warn('r2_gc_delete_skipped_lease_moved', {
            tenantId: row.tenantId ?? 'unscoped',
            objectKey: row.objectKey,
          })
          return 'skipped' as const
        }
      }
      await r2.delete(row.objectKey)
      // R7 P1 (MAIN parity): fence on (tenant, lease token) so a stale
      // holder cannot spend the current owner's retry budget.
      await r2GcRepository.markSentByKey(
        db,
        row.objectKey,
        row.tenantId ?? undefined,
        row.nextAttemptAt ?? null
      )
      return 'deleted' as const
    })
  )
  let deleted = 0
  for (let i = 0; i < outcomes.length; i++) {
    const outcome = outcomes[i]
    if (outcome?.status === 'fulfilled' && outcome.value === 'deleted') {
      deleted++
    } else if (outcome?.status === 'fulfilled') {
      // 'skipped' by the lease fence — neither deleted nor failed.
    } else {
      const row = rows[i]!
      await r2GcRepository.markFailedByKey(
        db,
        row.objectKey,
        row.tenantId ?? undefined,
        row.nextAttemptAt ?? null
      )
    }
  }
  const failed = outcomes.filter((o) => o.status === 'rejected').length
  if (failed > 0) {
    logger.warn('r2_gc_sweep_failed', { failed, claimed: rows.length })
  }
  return { deleted, failed }
}
