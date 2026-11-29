import { createApp, warmPublicCacheInBackground } from './app'
import { ensureWorkerBootstrapped } from './runtime/bootstrap'
import { sweepsForCron, type SweepName } from './runtime/cron-sweeps'
import { handleQueue } from '@/webhooks/queue-consumer'
import type { WebhookQueueMessage } from '@/webhooks/queue-producer'
import { buildMessagesForEvent } from '@/webhooks/queue-producer'
import { getRequestUrl } from '@/shared/utils/request-url'
import { createDb } from '@/database/db'
import { logger } from '@/observability/logger'
import { sweepScheduleIntents } from '@/scheduling/schedule-intents.repository'
import { relayOutbox } from '@/webhooks/outbox-relay'
import { assetsService } from '@/assets/assets.service'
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
    asset_gc: () =>
      assetsService.gcSoftDeleted(db, env.MEDIA, { limit: 50 }, env, (promise) => ctx.waitUntil(promise)),
    cache_tags: () => sweepCacheTags(db),
    retention_prune: () =>
      relayOutbox(db, env.WEBHOOK_QUEUE, (event) => buildMessagesForEvent(db, event), {
        limit: 50,
        staleOnlyMs: 60_000,
        prune: { olderThanDays: 30, limit: 500 },
      }),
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
