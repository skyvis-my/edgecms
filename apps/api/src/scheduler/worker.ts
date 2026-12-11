import type { Env } from '@/env'
import { sweepScheduleIntents } from '@/scheduling/schedule-intents.repository'
import { relayOutbox } from '@/webhooks/outbox-relay'
import { buildMessagesForEvent } from '@/webhooks/queue-producer'
import { sweepR2GcOutbox } from '@/assets/r2-gc.repository'
import { sweepCacheTags } from '@/cache/snapshot.service'
import { outboxRepository, isRetentionPruneError } from '@/webhooks/outbox.repository'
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
      createOutboxMessageResolver(db)
    )
    logger.info('scheduler_outbox_relay_completed', {
      relayed: outboxResult.relayed,
      pending: outboxResult.pending,
    })
  } catch (err) {
    logger.error('scheduler_outbox_relay_failed', toErrorDetail(err))
  }
}

async function runR2GcSweep(db: Database, media: NonNullable<Env['MEDIA']>): Promise<void> {
  try {
    const gcResult = await sweepR2GcOutbox(db, media)
    logger.info('scheduler_r2_gc_completed', {
      deleted: gcResult.deleted,
      failed: gcResult.failed,
    })
  } catch (err) {
    logger.error('scheduler_r2_gc_failed', toErrorDetail(err))
  }
}

/**
 * Cadence gates for the heavier sweeps. This scheduler ticks every minute;
 * MAIN runs them on dedicated crons (cache_tags every 4h at :30, retention
 * prune daily 03:07, AI import purge every 15m). Gate on scheduledTime so
 * the per-minute tick stays cheap while cadences match MAIN.
 */
function isCacheTagSweepDue(scheduledTime: number): boolean {
  const d = new Date(scheduledTime)
  return d.getUTCMinutes() % 30 === 0 && d.getUTCHours() % 4 === 0
}

function isRetentionPruneDue(scheduledTime: number): boolean {
  const d = new Date(scheduledTime)
  return d.getUTCHours() === 3 && d.getUTCMinutes() === 7
}

function isAiImportPurgeDue(scheduledTime: number): boolean {
  return new Date(scheduledTime).getUTCMinutes() % 15 === 0
}

/**
 * Drain terminal outbox rows past the 30d retention window in bounded
 * passes (mirrors MAIN's drainRetentionPrune; no dead_deliveries table in
 * this fork, so the outbox leg is the whole retention prune).
 */
async function runRetentionPrune(db: Database): Promise<void> {
  const MAX_PASSES = 20
  const PASS_LIMIT = 500
  let passes = 0
  let drained = false
  let inconclusive = false
  let totalDeleted = 0
  try {
    while (passes < MAX_PASSES) {
      passes++
      let deleted: number
      try {
        deleted = await outboxRepository.pruneSent(db, {
          olderThanDays: 30,
          limit: PASS_LIMIT,
        })
      } catch (err) {
        if (isRetentionPruneError(err)) {
          inconclusive = true
          logger.warn('scheduler_retention_prune_inconclusive', toErrorDetail(err))
          break
        }
        throw err
      }
      totalDeleted += deleted
      if (deleted < PASS_LIMIT) {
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
    _ctx?: ExecutionContext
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
      await runR2GcSweep(db, env.MEDIA)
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
