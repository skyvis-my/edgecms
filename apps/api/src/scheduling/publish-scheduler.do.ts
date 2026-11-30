/**
 * Publish Scheduler Durable Object
 *
 * Implements alarm-based exact-time publish/unpublish transitions.
 * Maintains a sorted queue of pending transitions and uses Durable Object alarms
 * to fire at precise timestamps rather than polling with cron.
 */

import { drizzle } from 'drizzle-orm/d1'
import { executeCommand } from '@/commands/engine'
import type { Env } from '@/env'
import { kvService } from '@/cache/kv.service'
import { logger } from '@/observability/logger'

/**
 * A single pending transition in the queue.
 */
export type PendingTransition = {
  entryId: string
  transitionType: 'publish' | 'unpublish'
  scheduledAt: string // ISO 8601 timestamp
  collectionSlug?: string
  locales?: string[]
  tenantScope?: string
  /** Failed execution attempts so far (absent until the first failure). */
  retryCount?: number
  /** Earliest time a failed transition may be retried (backoff gate). */
  nextRetryAt?: string
}

/**
 * Storage key for the pending transitions queue in DO storage.
 *
 * Queues that fit a single value keep this historical shape. A queue whose
 * serialized form would approach the platform's hard 128KB per-value cap is
 * split across QUEUE_SHARD_PREFIX records with a QUEUE_META_KEY pointer, so
 * bulk scheduling persists instead of throwing. The two layouts are mutually
 * exclusive per write — readers must consult the meta first.
 */
const QUEUE_STORAGE_KEY = 'pending_transitions'
const QUEUE_META_KEY = 'pending_transitions_meta'
const QUEUE_SHARD_PREFIX = 'pending_transitions_shard_'

/** DO storage caps one value at 128KB; shard well inside that. */
const QUEUE_SHARD_BYTE_BUDGET = 64 * 1024
const QUEUE_SHARD_ENTRY_LIMIT = 200

/**
 * Transitions executed per alarm invocation. Mass-due partitions used to run
 * until Cloudflare aborted the invocation mid-batch, losing queue position.
 */
export const MAX_TRANSITIONS_PER_ALARM = 25

/** Bounded retry policy for failed transitions (transient errors must not lose publishes). */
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
    const entryBytes = byteLength(transition) + 1 // + JSON array separator
    if (entryBytes > QUEUE_SHARD_BYTE_BUDGET) {
      // Indivisible: the write will be rejected by the platform. Surface it
      // rather than silently dropping the scheduled transition.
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

/**
 * Parse a scheduledAt value to epoch millis, or null when invalid.
 * Rejects non-strings, unparseable dates (NaN), and out-of-range overflow
 * (e.g. year > 275760) BEFORE they can poison the alarm computation: a NaN
 * due time would otherwise silence the whole partition's alarm chain.
 */
export function parseScheduledAtMs(value: unknown): number | null {
  if (typeof value !== 'string' || value.length === 0) return null
  const ms = new Date(value).getTime()
  return Number.isFinite(ms) ? ms : null
}

/** Effective due time: a failed transition is gated by its retry backoff. */
function effectiveDueTime(transition: PendingTransition): number {
  const scheduled = parseScheduledAtMs(transition.scheduledAt)
  if (scheduled === null) return Number.NaN
  if (!transition.nextRetryAt) return scheduled
  const retry = parseScheduledAtMs(transition.nextRetryAt)
  return retry === null ? scheduled : Math.max(scheduled, retry)
}

/**
 * PublishScheduler Durable Object
 *
 * Manages a sorted queue of pending publish/unpublish transitions.
 * Uses DO alarms to process transitions at their exact scheduled time.
 */
export class PublishScheduler {
  constructor(
    private state: DurableObjectState,
    private env: Env
  ) {}

  /**
   * Get the current pending transitions queue from storage, reassembling
   * sharded state and falling back to the legacy single-value shape.
   */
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

  /**
   * Save the pending transitions queue, sharding it once a single value would
   * approach the DO size cap, and clearing records of the layout no longer in
   * use so stale transitions are never read back.
   */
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

  /**
   * Sort the queue by scheduledAt timestamp (earliest first).
   */
  private sortQueue(queue: PendingTransition[]): PendingTransition[] {
    return queue.sort((a, b) => {
      const timeA = new Date(a.scheduledAt).getTime()
      const timeB = new Date(b.scheduledAt).getTime()
      return timeA - timeB
    })
  }

  /**
   * Schedule the next alarm for the earliest pending transition.
   * If the queue is empty, deletes any existing alarm.
   */
  private async scheduleNextAlarm(queue: PendingTransition[]): Promise<void> {
    if (queue.length === 0) {
      // No pending transitions, delete alarm
      await this.state.storage.deleteAlarm()
      return
    }

    // Alarm at the earliest effective due time (retry backoff included).
    // Invalid (NaN) due times are skipped with an explicit log — one poisoned
    // transition must never silence the alarm for the whole partition.
    let earliest = Number.POSITIVE_INFINITY
    for (const transition of queue) {
      const due = effectiveDueTime(transition)
      if (!Number.isFinite(due)) {
        logger.error('scheduler_alarm_invalid_transition', {
          entryId: transition.entryId,
          transitionType: transition.transitionType,
          scheduledAt: transition.scheduledAt,
        })
        continue
      }
      earliest = Math.min(earliest, due)
    }
    if (!Number.isFinite(earliest)) {
      logger.error('scheduler_alarm_no_valid_transitions', { queueSize: queue.length })
      await this.state.storage.deleteAlarm()
      return
    }

    // Set alarm for the scheduled time
    await this.state.storage.setAlarm(earliest)
  }

  /**
   * Add a pending transition to the queue.
   * Re-schedules the alarm if this transition is the new earliest.
   *
   * @param entryId - The entry ID to transition
   * @param transitionType - 'publish' or 'unpublish'
   * @param scheduledAt - ISO 8601 timestamp when transition should occur
   */
  async addPendingTransition(
    entryId: string,
    transitionType: 'publish' | 'unpublish',
    scheduledAt: string,
    metadata?: { collectionSlug?: string; locales?: string[]; tenantScope?: string }
  ): Promise<void> {
    // Validate BEFORE touching storage: a NaN scheduledAt would poison the
    // sorted queue and silence the partition's alarm chain.
    if (parseScheduledAtMs(scheduledAt) === null) {
      logger.error('scheduler_add_invalid_scheduled_at', {
        entryId,
        transitionType,
        scheduledAt,
      })
      return
    }
    // Serialize the read-modify-write against concurrent alarm()/remove()
    // so an in-flight alarm cannot clobber this addition (and vice versa).
    await this.state.blockConcurrencyWhile(async () => {
      const queue = await this.getQueue()

      // Remove any existing transition for this entry+type (replace behavior)
      const filteredQueue = queue.filter(
        (t) => !(t.entryId === entryId && t.transitionType === transitionType)
      )

      // Add the new transition
      filteredQueue.push({
        entryId,
        transitionType,
        scheduledAt,
        collectionSlug: metadata?.collectionSlug,
        locales: metadata?.locales,
        tenantScope: metadata?.tenantScope,
      })

      // Sort by scheduled time
      const sortedQueue = this.sortQueue(filteredQueue)

      // Save the updated queue
      await this.saveQueue(sortedQueue)

      // Re-schedule alarm for the earliest pending transition
      await this.scheduleNextAlarm(sortedQueue)
    })
  }

  /**
   * Remove a pending transition from the queue.
   * Used when a scheduled transition is cancelled.
   *
   * The full queue is read and rewritten, so an entry held in a shard other than
   * the first record is actually cancelled rather than left to publish.
   *
   * @param entryId - The entry ID
   * @param transitionType - 'publish' or 'unpublish'
   */
  async removePendingTransition(
    entryId: string,
    transitionType: 'publish' | 'unpublish'
  ): Promise<void> {
    await this.state.blockConcurrencyWhile(async () => {
      const queue = await this.getQueue()

      // Filter out the matching transition
      const filteredQueue = queue.filter(
        (t) => !(t.entryId === entryId && t.transitionType === transitionType)
      )

      // Save the updated queue
      await this.saveQueue(filteredQueue)

      // Re-schedule alarm for the new earliest pending transition
      await this.scheduleNextAlarm(filteredQueue)
    })
  }

  /**
   * Alarm handler - fires when a scheduled transition is due.
   *
   * Processes at most MAX_TRANSITIONS_PER_ALARM due transitions per invocation,
   * persisting the claimed batch out of the queue BEFORE executing it, then
   * chains the alarm for whatever is still pending.
   */
  async alarm(): Promise<void> {
    // Serialize against concurrent /add and /remove: the queue snapshot
    // taken here must not be clobbered by a parallel read-modify-write.
    await this.state.blockConcurrencyWhile(async () => {
      const now = new Date()
      const queue = await this.getQueue()

      // Find all due transitions (effective due time <= now, honoring
      // retry backoff gates on previously failed transitions).
      const dueTransitions: PendingTransition[] = []
      const remainingTransitions: PendingTransition[] = []

      for (const transition of queue) {
        const dueTime = effectiveDueTime(transition)
        if (!Number.isFinite(dueTime)) {
          // Poisoned row (invalid scheduledAt/nextRetryAt): drop with an
          // explicit log instead of silently wedging the queue forever.
          logger.error('scheduler_transition_invalid_dropped', {
            entryId: transition.entryId,
            transitionType: transition.transitionType,
            scheduledAt: transition.scheduledAt,
            nextRetryAt: transition.nextRetryAt,
          })
          continue
        }
        if (dueTime <= now.getTime()) {
          dueTransitions.push(transition)
        } else {
          remainingTransitions.push(transition)
        }
      }

      // Claim before execute: take at most MAX_TRANSITIONS_PER_ALARM due
      // transitions and persist the queue WITHOUT them before anything runs. If
      // Cloudflare aborts this invocation at the DO CPU/wall limit, the position
      // of the rest of the queue is already durable and the re-armed alarm below
      // keeps the backlog draining, instead of the same alarm re-firing forever.
      const claimed = dueTransitions.slice(0, MAX_TRANSITIONS_PER_ALARM)
      const deferred = dueTransitions.slice(MAX_TRANSITIONS_PER_ALARM)
      const claimedQueue = this.sortQueue([...remainingTransitions, ...deferred])
      await this.saveQueue(claimedQueue)
      await this.scheduleNextAlarm(claimedQueue)

      if (deferred.length > 0) {
        logger.info('scheduler_alarm_batch_bound', {
          handled: claimed.length,
          deferred: deferred.length,
          bound: MAX_TRANSITIONS_PER_ALARM,
        })
      }

      // Process each claimed transition. Failed transitions are RE-QUEUED with
      // exponential backoff — a transient error must never permanently lose
      // a scheduled publish.
      const requeuedTransitions: PendingTransition[] = []
      for (const transition of claimed) {
        try {
          await this.executeTransition(transition)
        } catch (err) {
          const retryCount = (transition.retryCount ?? 0) + 1
          logger.error('scheduler_transition_failed', {
            transitionType: transition.transitionType,
            entryId: transition.entryId,
            error: err instanceof Error ? err.message : String(err),
            retryCount,
          })
          if (retryCount >= TRANSITION_MAX_RETRIES) {
            // Bounded retries exhausted (persistent failure): drop with an
            // explicit error log rather than looping the alarm forever.
            logger.error('scheduler_transition_exhausted', {
              transitionType: transition.transitionType,
              entryId: transition.entryId,
              retryCount,
            })
            continue
          }
          const delayMs = transitionBackoffMs(retryCount)
          requeuedTransitions.push({
            ...transition,
            retryCount,
            nextRetryAt: new Date(now.getTime() + delayMs).toISOString(),
          })
        }
      }

      // Save the still-pending queue plus re-queued failed transitions.
      const nextQueue = this.sortQueue([...claimedQueue, ...requeuedTransitions])
      await this.saveQueue(nextQueue)

      // Chain alarm for the next pending transition (or the retry backoff).
      await this.scheduleNextAlarm(nextQueue)
    })
  }

  /**
   * Execute a single transition via the command engine.
   */
  private async executeTransition(transition: PendingTransition): Promise<void> {
    const db = drizzle(this.env.DB)

    // Build the command based on transition type
    const commandType = transition.transitionType === 'publish' ? 'publishNow' : 'unpublishNow'

    // Execute the command via the command engine.
    //
    // The engine reports command-level failures as a `{status:'failed'}`
    // result rather than throwing, so the return value MUST be inspected:
    // ignoring it would let a transient D1 error fall through to the "success"
    // path and permanently lose the transition (the alarm loop only re-queues
    // from its catch). Anything non-success is retryable here because
    // scheduler transitions never set `dryRun`, so no non-executed outcome
    // (dry_run) can be mistaken for a real one.
    const result = await executeCommand(
      {
        db,
        actor: {
          userId: 'system',
          source: 'scheduler' as const,
        },
        kv: this.env.CACHE,
        env: this.env,
        // Thread tenant scope + sync channel from the queued transition.
        tenantScope: transition.tenantScope,
        syncChannel: transition.tenantScope ?? 'global',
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
        // Idempotency: collapses re-delivery of the SAME attempt. The attempt
        // number must be part of the key, otherwise a re-queued retry replays
        // the ledger row for this key and never executes (cached 'failed' /
        // CONCURRENT_REQUEST short-circuit).
        idempotencyKey: `sched_${transition.entryId}_${transition.scheduledAt}_${transition.transitionType}_${String(transition.retryCount ?? 0).padStart(2, '0')}`,
      }
    )

    if (result.status !== 'success') {
      throw new Error(result.error?.code ?? 'TRANSITION_FAILED')
    }

    if (transition.collectionSlug) {
      const locales = transition.locales && transition.locales.length > 0 ? transition.locales : ['en']
      await Promise.all(
        locales.map((locale) =>
          kvService.incrementVersion(
            this.env.CACHE,
            transition.collectionSlug as string,
            locale,
            transition.tenantScope
          )
        )
      )
    }
  }

  /**
   * Fetch handler for HTTP requests to the DO.
   * Used by the scheduler service to add/remove transitions.
   */
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)

    if (url.pathname === '/add' && request.method === 'POST') {
      let body: {
        entryId: string
        transitionType: 'publish' | 'unpublish'
        scheduledAt: string
        collectionSlug?: string
        locales?: string[]
        tenantScope?: string
      }
      try {
        body = (await request.json()) as typeof body
      } catch {
        return new Response(JSON.stringify({ success: false, error: 'Invalid JSON body' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        })
      }

      // Validate at the boundary: NaN / unparseable / overflow scheduledAt
      // must be rejected, not enqueued (a NaN alarm silences the partition).
      const invalidFields: string[] = []
      if (!body || typeof body.entryId !== 'string' || body.entryId.length === 0) {
        invalidFields.push('entryId')
      }
      if (!body || (body.transitionType !== 'publish' && body.transitionType !== 'unpublish')) {
        invalidFields.push('transitionType')
      }
      if (!body || parseScheduledAtMs(body.scheduledAt) === null) {
        invalidFields.push('scheduledAt')
      }
      if (invalidFields.length > 0) {
        logger.error('scheduler_add_rejected', {
          entryId: body?.entryId,
          transitionType: body?.transitionType,
          scheduledAt: body?.scheduledAt,
          invalidFields,
        })
        return new Response(
          JSON.stringify({
            success: false,
            error: `Invalid transition fields: ${invalidFields.join(', ')}`,
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        )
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
