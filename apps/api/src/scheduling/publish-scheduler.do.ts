
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { executeCommand } from '@/commands/engine'
import { entries } from '@/database/schema/entries.schema'
import type { Env } from '@/env'
import { kvService } from '@/cache/kv.service'
import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'

export type PendingTransition = {
  entryId: string
  transitionType: 'publish' | 'unpublish'
  scheduledAt: string // ISO 8601 timestamp
  collectionSlug?: string
  locales?: string[]
  tenantScope?: string
  /** Epoch millis of scheduledAt, stamped on first sort (additive; legacy rows lack it). */
  dueMs?: number
  /** Failed execution attempts so far (absent until the first failure). */
  retryCount?: number
  /** Earliest time a failed transition may be retried (backoff gate). */
  nextRetryAt?: string
  /** JSON byte length measured when first packed (MAIN shard-budget parity). */
  serializedBytes?: number
}

const QUEUE_STORAGE_KEY = 'pending_transitions'

/** Ticket 8 (MAIN DO parity, bounded port): sharded queue storage + bounded retry. */
const QUEUE_META_KEY = 'pending_transitions_meta'
const QUEUE_SHARD_PREFIX = 'pending_transitions_shard_'
const QUEUE_SHARD_BYTE_BUDGET = 64 * 1024
const QUEUE_SHARD_ENTRY_LIMIT = 200
const TRANSITION_MAX_RETRIES = 10
const TRANSITION_BASE_BACKOFF_MS = 30_000
const TRANSITION_MAX_BACKOFF_MS = 5 * 60_000

type QueueShardMeta = { shards: number }

const textEncoder = new TextEncoder()

function byteLength(value: unknown): number {
  const json = JSON.stringify(value)
  return json === undefined ? 0 : textEncoder.encode(json).length
}

function shardKey(index: number): string {
  return `${QUEUE_SHARD_PREFIX}${String(index).padStart(4, '0')}`
}

function shardCountOf(value: unknown): number {
  const shards = (value as QueueShardMeta | undefined)?.shards
  return typeof shards === 'number' && Number.isFinite(shards) ? Math.max(0, Math.trunc(shards)) : 0
}

/** Packs a queue into values that each stay under the DO per-value size cap. */
function packQueueShards(queue: PendingTransition[]): PendingTransition[][] {
  const shards: PendingTransition[][] = []
  let current: PendingTransition[] = []
  let currentBytes = 2 // "[]"

  for (const transition of queue) {
    if (typeof transition.serializedBytes !== 'number' || transition.serializedBytes <= 0) {
      transition.serializedBytes = byteLength(transition)
    }
    const entryBytes = transition.serializedBytes + 1 // + JSON array separator
    if (entryBytes > QUEUE_SHARD_BYTE_BUDGET) {
      logger.error('scheduler_transition_exceeds_shard_budget', {
        entryId: transition.entryId,
        transitionType: transition.transitionType,
        bytes: entryBytes,
      })
    }
    if (
      current.length > 0 &&
      (current.length >= QUEUE_SHARD_ENTRY_LIMIT ||
        currentBytes + entryBytes > QUEUE_SHARD_BYTE_BUDGET)
    ) {
      shards.push(current)
      current = []
      currentBytes = 2
    }
    current.push(transition)
    currentBytes += entryBytes
  }

  if (current.length > 0) shards.push(current)
  return shards
}

function transitionBackoffMs(retryCount: number): number {
  return Math.min(TRANSITION_MAX_BACKOFF_MS, TRANSITION_BASE_BACKOFF_MS * 2 ** (retryCount - 1))
}

function parseMs(value: string | undefined): number | null {
  if (typeof value !== 'string' || value.length === 0) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

/**
 * Execution-time authority (ticket 39, ported from MAIN): the schedule row
 * in D1 is the only authority to execute a transition. Before executeCommand,
 * re-read the entry and ABORT (terminal no-op, logged+metered, never
 * requeued) when the row no longer authorizes the transition — a
 * cancel/reschedule that committed after arming (including through a lost
 * /remove) must not be published over. Timestamp comparison is epoch-millis.
 *
 * Fail-closed split (MAIN W5-08 shape): a capable binding whose read THROWS
 * yields 'unknown' and executeTransition throws (alarm requeues with bounded
 * backoff). Pass-throughs: a structurally incapable binding (no prepare —
 * the engine fails on the same binding in prod) and a missing entry row
 * (engine ENTRY_NOT_FOUND retries to exhaustion; sweeper owns teardown).
 */
type ScheduleAuthority = {
  decision: 'authorized' | 'aborted' | 'unknown'
  entryStatus: string | null
  entryTimestamp: string | null
}

function entryAuthorizesTransition(
  row: { status: string; publishAt: string | null; unpublishAt: string | null },
  transition: PendingTransition
): boolean {
  const expectedMs = parseMs(transition.scheduledAt)
  if (expectedMs === null) return false
  const requiredStatus = transition.transitionType === 'publish' ? 'scheduled' : 'published'
  const liveTimestamp =
    transition.transitionType === 'publish' ? row.publishAt : row.unpublishAt
  const liveMs = parseMs(liveTimestamp ?? undefined)
  return row.status === requiredStatus && liveMs !== null && liveMs === expectedMs
}

/** Earliest time a transition may execute: schedule time gated by retry backoff. */
function effectiveDueTime(transition: PendingTransition): number {
  const scheduled = parseMs(transition.scheduledAt)
  if (scheduled === null) return Number.NaN
  if (!transition.nextRetryAt) return scheduled
  const retry = parseMs(transition.nextRetryAt)
  return retry === null ? scheduled : Math.max(scheduled, retry)
}

export class PublishScheduler {
  constructor(
    private state: DurableObjectState,
    private env: Env
  ) {}

  /**
   * Ticket 42: deferred work registered through the shim executionCtx
   * during `executeTransition` (RAG indexing/teardown scheduled by the
   * publish/unpublish handlers). DurableObjectState exposes no `waitUntil`,
   * so without this drain the work detached onto a bare promise the
   * runtime may kill when the alarm invocation returns.
   */
  private pendingDeferredWork: Promise<unknown>[] = []

  private async drainDeferredWork(): Promise<void> {
    const pending = this.pendingDeferredWork.splice(0)
    if (pending.length === 0) return
    await Promise.allSettled(pending)
  }

  private async getQueue(): Promise<PendingTransition[]> {
    const shardCount = shardCountOf(await this.state.storage.get<QueueShardMeta>(QUEUE_META_KEY))

    if (shardCount === 0) {
      const queue = await this.state.storage.get<PendingTransition[]>(QUEUE_STORAGE_KEY)
      return Array.isArray(queue) ? queue : []
    }

    const keys: string[] = []
    for (let index = 0; index < shardCount; index++) keys.push(shardKey(index))
    const shards = await Promise.all(
      keys.map((key) => this.state.storage.get<PendingTransition[]>(key))
    )

    const queue: PendingTransition[] = []
    for (const shard of shards) {
      if (Array.isArray(shard)) queue.push(...shard)
    }
    return queue
  }

  private async saveQueue(queue: PendingTransition[]): Promise<void> {
    const previousShards = shardCountOf(
      await this.state.storage.get<QueueShardMeta>(QUEUE_META_KEY)
    )
    const shards = packQueueShards(queue)
    const chunked = shards.length > 1

    if (chunked) {
      let index = 0
      for (const shard of shards) {
        await this.state.storage.put(shardKey(index), shard)
        index++
      }
      await this.state.storage.put(QUEUE_META_KEY, { shards: shards.length })
      await this.state.storage.delete(QUEUE_STORAGE_KEY)
    } else {
      await this.state.storage.put(QUEUE_STORAGE_KEY, queue)
      await this.state.storage.delete(QUEUE_META_KEY)
    }

    const retainedShards = chunked ? shards.length : 0
    for (let index = retainedShards; index < previousShards; index++) {
      await this.state.storage.delete(shardKey(index))
    }
  }

  private sortQueue(queue: PendingTransition[]): PendingTransition[] {
    // Decorate-sort-undecorate: parse each scheduledAt once (or reuse the
    // stamped dueMs) instead of two Date parses per comparison. Unparsable
    // rows sort last (they can never arm an alarm anyway).
    const decorated = queue.map((transition) => {
      let dueMs =
        typeof transition.dueMs === 'number' && Number.isFinite(transition.dueMs)
          ? transition.dueMs
          : null
      if (dueMs === null) {
        const parsed = Date.parse(transition.scheduledAt)
        dueMs = Number.isFinite(parsed) ? parsed : null
        if (dueMs !== null) transition.dueMs = dueMs
      }
      return { transition, dueMs: dueMs ?? Number.POSITIVE_INFINITY }
    })
    decorated.sort((a, b) => a.dueMs - b.dueMs)
    return decorated.map((entry) => entry.transition)
  }

  private async scheduleNextAlarm(queue: PendingTransition[]): Promise<void> {
    if (queue.length === 0) {
      await this.state.storage.deleteAlarm()
      return
    }

    // Ticket 8: arm at the earliest EFFECTIVE due time (retry backoff
    // included), not merely queue head's scheduledAt.
    let earliest = Number.POSITIVE_INFINITY
    for (const transition of queue) {
      const due = effectiveDueTime(transition)
      if (Number.isFinite(due) && due < earliest) earliest = due
    }
    if (!Number.isFinite(earliest)) {
      await this.state.storage.deleteAlarm()
      return
    }

    await this.state.storage.setAlarm(earliest)
  }

  async addPendingTransition(
    entryId: string,
    transitionType: 'publish' | 'unpublish',
    scheduledAt: string,
    metadata?: { collectionSlug?: string; locales?: string[]; tenantScope?: string }
  ): Promise<void> {
    const queue = await this.getQueue()

    const filteredQueue = queue.filter(
      (t) => !(t.entryId === entryId && t.transitionType === transitionType)
    )

    filteredQueue.push({
      entryId,
      transitionType,
      scheduledAt,
      collectionSlug: metadata?.collectionSlug,
      locales: metadata?.locales,
      tenantScope: metadata?.tenantScope,
    })

    const sortedQueue = this.sortQueue(filteredQueue)

    await this.saveQueue(sortedQueue)

    await this.scheduleNextAlarm(sortedQueue)
  }

  async removePendingTransition(
    entryId: string,
    transitionType: 'publish' | 'unpublish'
  ): Promise<void> {
    const queue = await this.getQueue()

    const filteredQueue = queue.filter(
      (t) => !(t.entryId === entryId && t.transitionType === transitionType)
    )

    if (filteredQueue.length !== queue.length) await this.saveQueue(filteredQueue)

    await this.scheduleNextAlarm(filteredQueue)
  }

  async alarm(): Promise<void> {
    const now = new Date()
    const queue = await this.getQueue()

    const dueTransitions: PendingTransition[] = []

    for (const transition of queue) {
      if (effectiveDueTime(transition) <= now.getTime()) {
        dueTransitions.push(transition)
      }
    }

    // Merge-at-save (ticket 39): outcomes are collected, then applied to a
    // FRESH re-read of storage. Adds/removes that landed during the batch
    // survive (a saveQueue of the snapshot's remainder would clobber a
    // concurrent /add); an abort mid-batch leaves storage untouched, so the
    // next alarm re-runs the batch and the retry-count idempotency key
    // replays safely. A processed item is matched back into storage by
    // (entryId, type, scheduledAt, retryCount) so a same-key RE-arm with a
    // new timestamp is never dropped by the merge.
    const outcomes = new Map<string, PendingTransition | null>()
    const outcomeKey = (t: PendingTransition) =>
      `${t.entryId}|${t.transitionType}|${t.scheduledAt}|${String(t.retryCount ?? 0)}`

    for (const transition of dueTransitions) {
      try {
        // Per-item presence re-check: a /remove that landed mid-batch (while
        // an earlier item was executing) must stop this item from firing —
        // the snapshot due list is stale by the time we reach it. Storage is
        // only rewritten at the end of the batch, so absence means a
        // concurrent remove (or a concurrent alarm already consumed it;
        // the idempotency key protects that path either way).
        const storedNow = await this.getQueue()
        if (!storedNow.some((item) => outcomeKey(item) === outcomeKey(transition))) {
          outcomes.set(outcomeKey(transition), null)
          continue
        }
        await this.executeTransition(transition)
        // Ticket 42: await deferred work (RAG index/teardown) registered
        // during this transition before the alarm invocation can return
        // and the runtime drops the isolate. allSettled — a deferred
        // failure must not fail or requeue the committed transition.
        await this.drainDeferredWork()
        outcomes.set(outcomeKey(transition), null)
      } catch (err) {
        // Ticket 8: a failed transition is requeued with bounded backoff
        // instead of being silently dropped — the intent was already marked
        // done at arm time, so this DO queue is the only retry record.
        const retryCount = (transition.retryCount ?? 0) + 1
        logger.error('scheduler_transition_failed', {
          transitionType: transition.transitionType,
          entryId: transition.entryId,
          error: err instanceof Error ? err.message : String(err),
          retryCount,
        })
        if (retryCount >= TRANSITION_MAX_RETRIES) {
          incrementMetric('scheduler_transition_exhausted_total', {})
          logger.error('scheduler_transition_exhausted', {
            transitionType: transition.transitionType,
            entryId: transition.entryId,
            scheduledAt: transition.scheduledAt,
            retryCount,
            tenantScope: transition.tenantScope,
            collectionSlug: transition.collectionSlug,
          })
          outcomes.set(outcomeKey(transition), null)
          continue
        }
        outcomes.set(outcomeKey(transition), {
          ...transition,
          retryCount,
          nextRetryAt: new Date(now.getTime() + transitionBackoffMs(retryCount)).toISOString(),
        })
      }
    }

    const stored = await this.getQueue()
    const merged: PendingTransition[] = []
    const consumed = new Set<string>()
    for (const item of stored) {
      const key = outcomeKey(item)
      if (outcomes.has(key) && !consumed.has(key)) {
        consumed.add(key)
        const replacement = outcomes.get(key)
        if (replacement) merged.push(replacement)
        continue
      }
      merged.push(item)
    }
    // Outcomes whose item vanished from storage mid-batch (concurrent
    // /remove of a not-yet-executed item): a retry replacement must not
    // resurrect a cancelled transition — drop it. Executed/aborted items
    // are likewise gone. Nothing to append.

    const sorted = this.sortQueue(merged)
    await this.saveQueue(sorted)

    await this.scheduleNextAlarm(sorted)
  }

  /** Re-read the entry row and decide whether it still authorizes this transition. Never throws. */
  private async readScheduleAuthority(
    db: ReturnType<typeof drizzle>,
    transition: PendingTransition
  ): Promise<ScheduleAuthority> {
    const unknown: ScheduleAuthority = {
      decision: 'unknown',
      entryStatus: null,
      entryTimestamp: null,
    }
    if (typeof (this.env.DB as unknown as { prepare?: unknown })?.prepare !== 'function') {
      return { decision: 'authorized', entryStatus: null, entryTimestamp: null }
    }
    try {
      const row = await db
        .select({
          status: entries.status,
          publishAt: entries.publishAt,
          unpublishAt: entries.unpublishAt,
        })
        .from(entries)
        .where(eq(entries.id, transition.entryId))
        .get()
      if (!row) {
        return { decision: 'authorized', entryStatus: null, entryTimestamp: null }
      }
      const entryTimestamp =
        transition.transitionType === 'publish' ? row.publishAt : row.unpublishAt
      return {
        decision: entryAuthorizesTransition(row, transition) ? 'authorized' : 'aborted',
        entryStatus: row.status,
        entryTimestamp,
      }
    } catch (err) {
      logger.warn('scheduler_transition_authority_read_failed', {
        entryId: transition.entryId,
        transitionType: transition.transitionType,
        scheduledAt: transition.scheduledAt,
        tenantScope: transition.tenantScope,
        error: err instanceof Error ? err.message : String(err),
      })
      return unknown
    }
  }

  private async executeTransition(transition: PendingTransition): Promise<void> {
    const db = drizzle(this.env.DB)

    const authority = await this.readScheduleAuthority(db, transition)
    if (authority.decision === 'aborted') {
      logger.warn('scheduler_transition_stale_aborted', {
        entryId: transition.entryId,
        transitionType: transition.transitionType,
        scheduledAt: transition.scheduledAt,
        reason: 'entry_not_authorized',
        entryStatus: authority.entryStatus,
        entryTimestamp: authority.entryTimestamp,
        tenantScope: transition.tenantScope,
        collectionSlug: transition.collectionSlug,
      })
      incrementMetric('scheduler_transition_aborted_stale_total', {
        transition_type: transition.transitionType,
      })
      return
    }

    if (authority.decision === 'unknown') {
      // Fail-closed: executing blind could publish over a concurrent cancel.
      // Throwing routes through the alarm's bounded requeue.
      logger.warn('scheduler_transition_authority_unknown', {
        entryId: transition.entryId,
        transitionType: transition.transitionType,
        scheduledAt: transition.scheduledAt,
        tenantScope: transition.tenantScope,
        collectionSlug: transition.collectionSlug,
      })
      incrementMetric('scheduler_transition_authority_unknown_total', {
        transition_type: transition.transitionType,
      })
      throw new Error('schedule_authority_unknown')
    }

    const commandType = transition.transitionType === 'publish' ? 'publishNow' : 'unpublishNow'

    const result = await executeCommand(
      {
        db,
        actor: {
          userId: 'system',
          source: 'scheduler' as const,
        },
        kv: this.env.CACHE,
        env: this.env,
        tenantScope: transition.tenantScope?.trim() || 'global',
        syncChannel: transition.tenantScope?.trim() || 'global',
        // Ticket 42: collect deferred work (RAG index/teardown) so alarm()
        // can drain it before returning instead of detaching it onto a
        // bare promise the runtime may kill on eviction.
        executionCtx: {
          waitUntil: (promise: Promise<unknown>) => {
            this.pendingDeferredWork.push(promise)
          },
        },
      },
      {
        type: commandType,
        payload: {
          entryId: transition.entryId,
        },
        actor: {
          userId: 'system',
          source: 'scheduler',
        },
        timestamp: new Date().toISOString(),
        // Attempt number in the key: without it a re-queued retry replays
        // the cached FAILED ledger row and never executes (ticket 39).
        idempotencyKey: `sched_${transition.entryId}_${transition.scheduledAt}_${transition.transitionType}_${String(transition.retryCount ?? 0).padStart(2, '0')}`,
      }
    )

    // Ticket 8: a failed command result must throw so alarm() requeues with
    // backoff — swallowing it drops the scheduled publish/unpublish forever.
    if (result.status === 'failed') {
      throw new Error(
        `${result.error?.code ?? 'COMMAND_FAILED'}: ${
          result.error?.message ?? 'scheduled transition command failed'
        }`
      )
    }

    if (transition.collectionSlug) {
      const locales = transition.locales && transition.locales.length > 0 ? transition.locales : ['en']
      // P3-8: the command already committed; a KV bump failure must not
      // convert the success into an exhausted retry loop.
      try {
        await Promise.all(
          locales.map((locale) =>
            kvService.incrementVersion(
              this.env.CACHE,
              transition.collectionSlug as string,
              locale,
              transition.tenantScope?.trim() || 'global'
            )
          )
        )
      } catch (err) {
        logger.error('scheduler_kv_version_bump_failed', {
          entryId: transition.entryId,
          collectionSlug: transition.collectionSlug,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)

    if (url.pathname === '/add' && request.method === 'POST') {
      const body = (await request.json()) as {
        entryId: string
        transitionType: 'publish' | 'unpublish'
        scheduledAt: string
        collectionSlug?: string
        locales?: string[]
        tenantScope?: string
      }

      await this.addPendingTransition(body.entryId, body.transitionType, body.scheduledAt, {
        collectionSlug: body.collectionSlug,
        locales: body.locales,
        tenantScope: body.tenantScope,
      })

      return new Response(JSON.stringify({ success: true }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }

    if (url.pathname === '/remove' && request.method === 'POST') {
      const body = (await request.json()) as {
        entryId: string
        transitionType: 'publish' | 'unpublish'
      }

      await this.removePendingTransition(body.entryId, body.transitionType)

      return new Response(JSON.stringify({ success: true }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }

    if (url.pathname === '/queue' && request.method === 'GET') {
      const queue = await this.getQueue()

      return new Response(JSON.stringify({ queue }), {
        headers: { 'Content-Type': 'application/json' },
      })
    }

    return new Response('Not Found', { status: 404 })
  }
}
