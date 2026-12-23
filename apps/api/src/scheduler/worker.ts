import type { Env } from '@/env'
import { reconcileOverdueSchedules, sweepScheduleIntents } from '@/scheduling/schedule-intents.repository'
import { relayOutbox } from '@/webhooks/outbox-relay'
import { buildMessagesForEvent } from '@/webhooks/queue-producer'
import { assetsService } from '@/assets/assets.service'
import { sweepCacheTags } from '@/cache/snapshot.service'
import { outboxRepository, isRetentionPruneError } from '@/webhooks/outbox.repository'
import { pruneFailedDeadDeliveries } from '@/webhooks/dead-letter.repository'
import { webhooksRepository } from '@/webhooks/webhooks.repository'
import { aiImportService, PURGE_RETRY_AFTER_MS } from '@/ai/imports.service'
import { logger } from '@/observability/logger'
import { drizzle } from 'drizzle-orm/d1'
import type { Database } from '@/database/db'
import type { ResolveOutboxMessages } from '@/webhooks/outbox-relay'

function toErrorDetail(err: unknown): { error: string } {
  return { error: err instanceof Error ? err.message : String(err) }
}

function createOutboxMessageResolver(db: Database): ResolveOutboxMessages {
  return (event, cached) =>
    cached !== undefined
      ? buildMessagesForEvent(db, event, cached as any)
      : buildMessagesForEvent(db, event)
}

async function runIntentSweep(db: Database, env: Env): Promise<void> {
  try {
    const result = await sweepScheduleIntents(db, env, { limit: 50 })
    // R11 P1-13 (SAAS/MAIN parity): re-arm zombie schedules whose intent
    // was marked done but whose DO transition exhausted retries.
    const reconciled = await reconcileOverdueSchedules(db, env, { limit: 50 }).catch(() => null)
    if (reconciled && (reconciled.armed > 0 || reconciled.failed > 0)) {
      logger.info('schedule_reconcile_sweep', { ...reconciled })
    }
    logger.info('scheduler_sweep_completed', {
      claimed: result.claimed,
      notified: result.notified,
      cancelled: result.cancelled,
      stale: result.stale,
      failed: result.failed,
    })
  } catch (err) {
    logger.error('scheduler_sweep_failed', toErrorDetail(err))
  }
}

async function runOutboxRelay(db: Database, env: Env): Promise<void> {
  try {
    const outboxResult = await relayOutbox(
      db,
      env.WEBHOOK_QUEUE as any,
      createOutboxMessageResolver(db),
      // R18 P2-29 (MAIN parity): cron relay must not claim fresh rows the
      // producer is about to send; match MAIN limit/stale window.
      { limit: 50, staleOnlyMs: 60_000 }
    )
    logger.info('scheduler_outbox_relay_completed', {
      relayed: outboxResult.relayed,
      pending: outboxResult.pending,
    })
  } catch (err) {
    logger.error('scheduler_outbox_relay_failed', toErrorDetail(err))
  }
}

async function runR2GcSweep(
  db: Database,
  media: NonNullable<Env['MEDIA']>,
  env: Env,
  ctx?: ExecutionContext
): Promise<void> {
  try {
    // R9 P1-11 (MAIN parity): gcSoftDeleted hard-deletes aged soft-deleted
    // asset rows (enqueue + sweep included). Sweeping the outbox alone
    // never reclaims the rows — soft-deleted objects stayed billed forever
    // absent a manual /gc call.
    // R16 P32 (MAIN parity): pass env + defer so hard-deletes purge the CDN
    // edge copies and tear down asset vectors instead of leaving both live.
    const result = await assetsService.gcSoftDeleted(
      db,
      media,
      { limit: 50 },
      env,
      ctx ? (promise) => ctx.waitUntil(promise) : undefined
    )
    if (result.r2Gc?.inconclusive) {
      logger.error('scheduler_r2_gc_inconclusive', { reason: result.r2Gc.reason })
      return
    }
    logger.info('scheduler_r2_gc_completed', {
      deletedIds: result.deletedIds.length,
      r2Failures: result.r2Failures.length,
      sweptDeleted: result.r2Gc?.deleted ?? 0,
      sweptFailed: result.r2Gc?.failed ?? 0,
    })
  } catch (err) {
    logger.error('scheduler_r2_gc_failed', toErrorDetail(err))
  }
}

/**
 * Cadence gates for the heavier sweeps. This scheduler ticks on the every-5-minutes cron (heavier sweeps are minute-gated below; R42 PE-188);
 * MAIN runs them on dedicated crons (cache_tags every 4h at :30, retention
 * prune daily 03:07, AI import purge every 15m). Gate on scheduledTime so
 * the per-minute tick stays cheap while cadences match MAIN.
 */
function isCacheTagSweepDue(scheduledTime: number): boolean {
  const d = new Date(scheduledTime)
  return d.getUTCMinutes() % 30 === 0 && d.getUTCHours() % 4 === 0
}

function isRetentionPruneDue(scheduledTime: number): boolean {
  // R11 P1-12 (MAIN/SAAS parity): the tick is */5, so 03:07 never fires.
  // Run the bounded drain in every 03:xx slot (MAIN daily-window shape);
  // the drain stops at 0 rows, so repeat slots stay cheap.
  const d = new Date(scheduledTime)
  return d.getUTCHours() === 3
}

function isAiImportPurgeDue(scheduledTime: number): boolean {
  return new Date(scheduledTime).getUTCMinutes() % 15 === 0
}

/**
 * Drain terminal rows past the 30d retention window in bounded passes
 * (mirrors MAIN's drainRetentionPrune and SAAS): outbox + dead_deliveries
 * + webhook_deliveries legs — this fork HAS both tables, and the old
 * outbox-only drain (R11 P1-12) left them accumulating forever.
 */
async function runRetentionPrune(db: Database): Promise<void> {
  const MAX_PASSES = 20
  const PASS_LIMIT = 1000 // PE-263: MAIN parity (20k rows/night drain)
  let passes = 0
  let drained = false
  let inconclusive = false
  let totalDeleted = 0
  // PE-259: flip lease-dead in_flight rows to failed before draining.
  await webhooksRepository.expireStaleInFlightDeliveries(db, 10 * 60_000).catch(() => 0)
  try {
    while (passes < MAX_PASSES) {
      passes++
      let deleted: number
      let passDrained = false
      try {
        const [outboxDeleted, deadDeleted, deliveriesDeleted] = await Promise.all([
          outboxRepository.pruneSent(db, {
            olderThanDays: 30,
            limit: PASS_LIMIT,
          }),
          pruneFailedDeadDeliveries(db, {
            olderThanDays: 30,
            limit: PASS_LIMIT,
          }),
          webhooksRepository.pruneDeliveries(db, {
            olderThanDays: 30,
            limit: PASS_LIMIT,
          }),
        ])
        deleted = outboxDeleted + deadDeleted + deliveriesDeleted
        passDrained =
          outboxDeleted < PASS_LIMIT &&
          deadDeleted < PASS_LIMIT &&
          deliveriesDeleted < PASS_LIMIT
      } catch (err) {
        if (isRetentionPruneError(err)) {
          inconclusive = true
          logger.warn('scheduler_retention_prune_inconclusive', toErrorDetail(err))
          break
        }
        throw err
      }
      totalDeleted += deleted
      if (passDrained) {
        drained = true
        break
      }
    }
    logger.info('scheduler_retention_prune_completed', {
      totalDeleted,
      passes,
      drained,
      inconclusive,
    })
  } catch (err) {
    logger.error('scheduler_retention_prune_failed', toErrorDetail(err))
  }
}

async function runCacheTagsSweep(db: Database): Promise<void> {
  try {
    const result = await sweepCacheTags(db, { maxDeletions: 20000 })
    logger.info('scheduler_cache_tag_sweep_completed', { ...result })
  } catch (err) {
    logger.error('scheduler_cache_tag_sweep_failed', toErrorDetail(err))
  }
}

async function runAiImportPurge(db: Database, env: Env): Promise<void> {
  try {
    const result = await aiImportService.purgeExpiredSources(db, env, { limit: 50 })
    // R11 P2-111 (MAIN parity): an inconclusive purge (expired set
    // unreadable) is a FAILURE, never a clean completion.
    if (result.inconclusive) {
      logger.error('scheduler_ai_import_purge_inconclusive', { ...result })
      return
    }
    if (result.wedged > 0) {
      logger.warn('scheduler_ai_import_purge_wedged', {
        wedged: result.wedged,
        retryAfterMs: PURGE_RETRY_AFTER_MS,
      })
    }
    logger.info('scheduler_ai_import_purge_completed', result)
  } catch (err) {
    logger.error('scheduler_ai_import_purge_failed', toErrorDetail(err))
  }
}

export default {
  async scheduled(
    controller: ScheduledController,
    env: Env,
    ctx?: ExecutionContext
  ): Promise<void> {
    logger.info('scheduler_cron_tick', {
      cron: controller.cron,
      scheduledTime: controller.scheduledTime,
    })
    if (!env?.DB) {
      logger.error('scheduler_sweep_missing_db', {})
      return
    }

    const db = drizzle(env.DB) as unknown as Database

    await runIntentSweep(db, env)

    if (env.WEBHOOK_QUEUE) {
      await runOutboxRelay(db, env)
    }

    if (env.MEDIA) {
      await runR2GcSweep(db, env.MEDIA, env, ctx)
    }

    if (isCacheTagSweepDue(controller.scheduledTime)) {
      await runCacheTagsSweep(db)
    }

    if (isRetentionPruneDue(controller.scheduledTime)) {
      await runRetentionPrune(db)
    }

    if (isAiImportPurgeDue(controller.scheduledTime)) {
      await runAiImportPurge(db, env)
    }
  },

  async fetch(_request: Request, _env: Env): Promise<Response> {
    return new Response(JSON.stringify({ status: 'ok', worker: 'edgecms-scheduler' }), {
      headers: { 'Content-Type': 'application/json' },
    })
  },
}
