import type { Env } from '@/env'
import { sweepScheduleIntents } from '@/scheduling/schedule-intents.repository'
import { relayOutbox } from '@/webhooks/outbox-relay'
import { buildMessagesForEvent } from '@/webhooks/queue-producer'
import { sweepR2GcOutbox } from '@/assets/r2-gc.repository'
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
  },

  async fetch(_request: Request, _env: Env): Promise<Response> {
    return new Response(JSON.stringify({ status: 'ok', worker: 'edgecms-scheduler' }), {
      headers: { 'Content-Type': 'application/json' },
    })
  },
}
