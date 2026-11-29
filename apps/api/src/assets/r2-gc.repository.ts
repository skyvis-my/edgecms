import { and, asc, eq, isNull, lte, or, sql } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { r2GcOutbox } from '@/database/schema/assets.schema'
import { logger } from '@/observability/logger'

/** Row type inferred from the r2_gc_outbox table. */
export type R2GcRow = typeof r2GcOutbox.$inferSelect

export const R2_GC_RETRY_DELAY_MS = 5 * 60 * 1000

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
   * Mark a key deleted after successful r2.delete. ALWAYS pass the row's
   * tenantId: from 0036 on, (tenant, key) is the uniqueness unit, and an
   * objectKey-only update can touch another tenant's row if keys ever
   * collide. Without tenantId this falls back to key-only matching, which
   * is safe only while keys stay tenant-prefixed by construction
   * (r2-keys.ts) — callers holding a tenant boundary must pass tenantId.
   */
  async markSentByKey(db: Database, objectKey: string, tenantId?: string): Promise<void> {
    await applyGcUpdate(db, objectKey, tenantId, { status: 'sent', nextAttemptAt: null })
  },

  /** Leave a key pending with a +5min backoff after a failed r2.delete. */
  async markFailedByKey(db: Database, objectKey: string, tenantId?: string): Promise<void> {
    await applyGcUpdate(db, objectKey, tenantId, { status: 'pending', nextAttemptAt: backoffIso() })
  },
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
