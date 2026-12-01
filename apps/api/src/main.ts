import { createApp, warmPublicCacheInBackground } from './app'
import { ensureWorkerBootstrapped } from './runtime/bootstrap'
import {
  RETENTION_PRUNE_BUDGET,
  RETENTION_PRUNE_LIGHT,
  sweepsForCron,
  type SweepName,
} from './runtime/cron-sweeps'
import { handleQueue } from '@/webhooks/queue-consumer'
import type { WebhookQueueMessage } from '@/webhooks/queue-producer'
import { buildMessagesForEvent } from '@/webhooks/queue-producer'
import { getRequestUrl } from '@/shared/utils/request-url'
import { createDb } from '@/database/db'
import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'
import { sweepScheduleIntents } from '@/scheduling/schedule-intents.repository'
import { relayOutbox } from '@/webhooks/outbox-relay'
import { isRetentionPruneError } from '@/webhooks/outbox.repository'
import { DEAD_DELIVERIES_QUEUE_NAME } from '@/webhooks/dead-letter.repository'
import { assetsService } from '@/assets/assets.service'
import { aiImportService } from '@/ai/imports.service'
import { sweepCacheTags } from '@/cache/snapshot.service'
import type { Env } from './env'

export { ensureWorkerBootstrapped, resetWorkerBootstrapStateForTests } from './runtime/bootstrap'

export const app = createApp()

const LIVE_HEALTH_HEADERS: Record<string, string> = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
}

const appFetch = app.fetch as (request: Request, ...args: unknown[]) => Promise<Response>

/**
 * Single queue entrypoint shared by the default export object AND the named
 * `queue` export, so every path Wrangler might pick bootstraps the worker.
 */
async function queueWithBootstrap(
  batch: MessageBatch<WebhookQueueMessage>,
  env: Env,
  _ctx: ExecutionContext
): Promise<void> {
  await ensureWorkerBootstrapped(env)
  await handleQueue(batch, env)
}

const worker = Object.create(app)
worker.queue = queueWithBootstrap
Object.defineProperty(worker, 'fetch', {
  value: async (request: Request, ...args: [any?, any?]) => {
    const url = request.url
    if (
      (request.method === 'GET' || request.method === 'HEAD') &&
      url.includes('/api/health/live') &&
      getRequestUrl(request).pathname === '/api/health/live'
    ) {
      if (request.method === 'HEAD') {
        return new Response(null, { headers: LIVE_HEALTH_HEADERS })
      }
      return new Response('{"status":"ok"}', { headers: LIVE_HEALTH_HEADERS })
    }
    const env = args[0] as Env | undefined
    const executionCtx = args[1] as ExecutionContext | undefined
    await ensureWorkerBootstrapped(env)
    warmPublicCacheInBackground(env, executionCtx)
    return appFetch(request, ...args)
  },
  writable: true,
  configurable: true,
})

export default worker

/**
 * Drain the bounded retention prune to convergence (round-2 Finding 3, High).
 *
 * outboxRepository.pruneSent and pruneFailedDeadDeliveries each delete at most `limit` rows per
 * call and clamp `limit` to 1000, so one call per day capped total removal at 500 + 500 rows no
 * matter how much had accumulated: above that write rate webhook_outbox and dead_deliveries grew
 * forever while the cron logged `cron_sweep_ok`. This loops the same bounded call until a pass
 * removes nothing, or RETENTION_PRUNE_BUDGET's iteration/deadline runs out, then logs the residual
 * backlog so the operator can see the size of what is left.
 *
 * Two degradations are handled explicitly:
 *  - a pass that reports no `pruned` field stops the loop and reports `inconclusive`;
 *  - a pass whose prune REJECTED with the tagged retention-prune error (round-8 Defect 2)
 *    breaks as `inconclusive`, logs `cron_retention_prune_inconclusive`, and throws so the
 *    sweep lands on cron_sweep_failed — a thrown prune must never read as converged;
 *  - the backlog COUNT only runs on the non-converged path, and any failure there is swallowed into
 *    `backlog: null` — observability must never turn a successful prune into a failed sweep.
 * Only the first pass relays; later passes pass limit 0 so draining cannot multiply queue.send
 * subrequests. The five-minute `webhook_outbox` sweep owns relay throughput.
 */
async function drainRetentionPrune(
  db: ReturnType<typeof createDb>,
  env: Env
): Promise<Record<string, unknown>> {
  const startedAt = Date.now()
  const budget = RETENTION_PRUNE_BUDGET
  let passes = 0
  let outbox = 0
  let deadDeliveries = 0
  let deliveries = 0
  let converged = false
  let inconclusive = false
  let pruneError: string | null = null

  while (passes < budget.maxPasses) {
    let result: Awaited<ReturnType<typeof relayOutbox>>
    try {
      result = await relayOutbox(db, env.WEBHOOK_QUEUE, (event) => buildMessagesForEvent(db, event), {
        limit: passes === 0 ? budget.relayLimit : 0,
        staleOnlyMs: 60_000,
        prune: { olderThanDays: budget.olderThanDays, limit: budget.pruneLimit, deliveries: true },
      })
    } catch (err) {
      // Round-8 Defect 2: the prunes now REJECT (tagged) instead of returning 0 on a
      // D1 outage. Record the inconclusive outcome and fail the sweep — converging on
      // fake zeros here is what made retention claim success during an outage.
      if (!isRetentionPruneError(err)) throw err
      inconclusive = true
      pruneError = err instanceof Error ? err.message : String(err)
      break
    }
    passes += 1
    const pruned = result?.pruned
    if (!pruned) {
      inconclusive = true
      break
    }
    outbox += pruned.outbox
    deadDeliveries += pruned.deadDeliveries
    const deliveryPrunes = pruned.deliveries ?? 0
    deliveries += deliveryPrunes
    if (pruned.outbox === 0 && pruned.deadDeliveries === 0 && deliveryPrunes === 0) {
      converged = true
      break
    }
    if (Date.now() - startedAt >= budget.deadlineMs) break
  }

  const summary: Record<string, unknown> = {
    passes,
    pruned: { outbox, deadDeliveries, deliveries },
    converged,
    inconclusive,
    elapsedMs: Date.now() - startedAt,
    capacityRows: budget.maxPasses * budget.pruneLimit,
  }

  if (!converged && !inconclusive) {
    // Budget ran out with rows still eligible: measure what is left.
    try {
      const cutoffMs = Date.now() - budget.olderThanDays * 86_400_000
      const [outboxRow, deadRow] = await Promise.all([
        env.DB.prepare(
          "SELECT COUNT(*) AS n FROM webhook_outbox WHERE status = 'sent' AND created_at <= ?"
        )
          .bind(new Date(cutoffMs).toISOString())
          .first<{ n: number | string }>(),
        env.DB.prepare(
          'SELECT COUNT(*) AS n FROM dead_deliveries WHERE queue = ? AND created_at <= ?'
        )
          .bind(DEAD_DELIVERIES_QUEUE_NAME, cutoffMs)
          .first<{ n: number | string }>(),
      ])
      summary.backlog = {
        webhookOutbox: Number(outboxRow?.n ?? -1),
        deadDeliveries: Number(deadRow?.n ?? -1),
      }
    } catch (error) {
      summary.backlog = null
      summary.backlogError = error instanceof Error ? error.message : String(error)
    }
    logger.warn('cron_retention_prune_incomplete', { ...summary, cronBudget: budget })
  }

  if (pruneError) {
    summary.pruneError = pruneError
    logger.warn('cron_retention_prune_inconclusive', { ...summary, cronBudget: budget })
    // Fail the sweep instead of resolving: a resolving summary would hit runSweep's
    // cron_sweep_ok path and report retention success for a prune that errored out.
    throw new Error(`retention_prune_inconclusive: ${pruneError}`)
  }

  return summary
}

/**
 * Cron recovery sweeps (see [env.*.triggers] in wrangler.toml and the dispatch
 * plan in runtime/cron-sweeps.ts). Each invocation runs only the sweeps mapped
 * to its cron expression, sequentially; each sweep is isolated so one failing
 * sweep never blocks the others, and every outcome is logged.
 */
async function handleScheduled(
  controller: ScheduledController,
  env: Env,
  ctx: ExecutionContext
): Promise<void> {
  await ensureWorkerBootstrapped(env)
  const db = createDb(env.DB)
  const cron = controller.cron

  const runSweep = async (name: string, fn: () => Promise<unknown>): Promise<void> => {
    try {
      const result = await fn()
      logger.info('cron_sweep_ok', { cron, sweep: name, result })
    } catch (error) {
      logger.error('cron_sweep_failed', {
        cron,
        sweep: name,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const sweepFns: Record<SweepName, () => Promise<unknown>> = {
    schedule_intents: () => sweepScheduleIntents(db, env, { limit: 50 }),
    webhook_outbox: () =>
      relayOutbox(db, env.WEBHOOK_QUEUE, (event) => buildMessagesForEvent(db, event), { limit: 50, staleOnlyMs: 60_000 }),
    // Round-8 Defect 2 / lane pi2 Defect 1: `asset_gc` must not resolve "ok" when the
    // r2_gc_outbox queue could not be READ. sweepR2GcOutbox contains its own claim
    // failure (an unhandled throw here is a user-visible 500 on POST /gc and aborts the
    // owed deletes), but it now reports `inconclusive`, and gcSoftDeleted carries it.
    // The consequence of missing it is silent: the owed R2 objects stay billed with
    // nothing but the next cron pass able to reclaim them, so the pass surfaces as its
    // own error event and then throws, exactly like ai_import_purge's inconclusive arm.
    asset_gc: async () => {
      const result = await assetsService.gcSoftDeleted(
        db,
        env.MEDIA,
        { limit: 50 },
        env,
        (promise) => ctx.waitUntil(promise)
      )
      const r2Gc = (result as { r2Gc?: { deleted?: number; failed?: number; inconclusive?: boolean; reason?: string } } | undefined)?.r2Gc
      if (r2Gc?.inconclusive === true) {
        incrementMetric('cron_asset_gc_inconclusive_total', { cron })
        logger.error('cron_asset_gc_inconclusive', {
          cron,
          sweep: 'asset_gc',
          r2Gc,
          deletedIds: (result as { deletedIds?: string[] } | undefined)?.deletedIds?.length ?? 0,
          r2Failures: (result as { r2Failures?: string[] } | undefined)?.r2Failures?.length ?? 0,
          reason: r2Gc.reason ?? 'r2_gc_outbox sweep reported inconclusive',
          note: 'owed R2 deletes are still queued; this pass reclaimed nothing',
        })
        // Throw so runSweep lands on cron_sweep_failed instead of logging
        // `cron_sweep_ok` for a pass that never read the queue.
        throw new Error(
          `asset_gc_inconclusive: ${r2Gc.reason ?? 'r2_gc_outbox queue unreadable'}`
        )
      }
      return result
    },
    // Registered with waitUntil like asset_gc's tracked work, but nothing here is detached
    // from the awaited sweep: the purge stamps a row only after its R2 delete lands, so the
    // delete outcome must stay inside the observed path (see r3b-import-source-expiry.test.ts).
    // Round-8 Defect 1: the sweep must not resolve "ok" when the expired set is unreadable
    // (inconclusive) or when rows exhausted their purge attempt budget (wedged) — those now
    // surface as cron_sweep_failed, next to the service's ai_import_purge_wedged warn event.
    ai_import_purge: async () => {
      const sweep = aiImportService.purgeExpiredSources(db, env, { limit: 50 })
      ctx.waitUntil(sweep)
      const result = await sweep
      if (result.inconclusive) throw new Error('ai_import_purge_inconclusive: expired set unreadable')
      if (result.wedged !== 0) {
        throw new Error(`ai_import_purge_wedged: ${result.wedged} row(s) exhausted the purge attempt budget`)
      }
      return result
    },
    cache_tags: () => sweepCacheTags(db),
    retention_prune_light: () =>
      relayOutbox(db, env.WEBHOOK_QUEUE, (event) => buildMessagesForEvent(db, event), {
        limit: RETENTION_PRUNE_LIGHT.relayLimit,
        staleOnlyMs: 60_000,
        prune: {
          olderThanDays: RETENTION_PRUNE_LIGHT.olderThanDays,
          limit: RETENTION_PRUNE_LIGHT.pruneLimit,
          deliveries: true,
        },
      }),
    retention_prune: () => drainRetentionPrune(db, env),
  }

  const { sweeps, known } = sweepsForCron(cron)
  if (!known) {
    // Unknown/legacy trigger: recover everything rather than silently no-op.
    logger.warn('cron_sweep_unknown_cron', { cron, fallback: 'all_sweeps' })
  }
  for (const name of sweeps) {
    await runSweep(name, sweepFns[name])
  }
}

worker.scheduled = handleScheduled
export { handleScheduled as scheduled }

// Surface orphaned promises (void-detached work) instead of silent swallows.
if (typeof addEventListener === 'function') {
  addEventListener('unhandledrejection', (event: Event) => {
    const reason = (event as unknown as { reason?: unknown }).reason
    console.error(
      JSON.stringify({
        level: 'error',
        event: 'unhandled_rejection',
        error: reason instanceof Error ? reason.message : String(reason),
        stack: reason instanceof Error ? reason.stack : undefined,
      })
    )
  })
}

// Export Durable Object classes
export { PublishScheduler } from '@/scheduling/publish-scheduler.do'

// Export queue consumer handler (bootstrapping wrapper — same fn as worker.queue)
export { queueWithBootstrap as queue }

// Backward-compatible type export for existing imports.
export type { Env } from './env'
