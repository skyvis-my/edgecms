import { createApp, warmPublicCacheInBackground } from './app'
import { ensureWorkerBootstrapped } from './runtime/bootstrap'
import { handleQueue } from '@/webhooks/queue-consumer'
import type { WebhookQueueMessage } from '@/webhooks/queue-producer'
import { buildMessagesForEvent } from '@/webhooks/queue-producer'
import { getRequestUrl } from '@/shared/utils/request-url'
import { createDb } from '@/database/db'
import { logger } from '@/observability/logger'
import { sweepScheduleIntents } from '@/scheduling/schedule-intents.repository'
import { relayOutbox } from '@/webhooks/outbox-relay'
import { assetsService } from '@/assets/assets.service'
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

const worker = Object.create(app)
worker.queue = async (batch: MessageBatch<WebhookQueueMessage>, env: Env, _ctx: ExecutionContext) => {
  await ensureWorkerBootstrapped(env)
  return handleQueue(batch, env)
}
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
 * Cron recovery sweeps (see [env.*.triggers] in wrangler.toml). Each sweep is
 * isolated: one failing sweep never blocks the others, and every outcome is
 * logged for observability.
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

  await runSweep('schedule_intents', () => sweepScheduleIntents(db, env, { limit: 50 }))
  await runSweep('webhook_outbox', () =>
    relayOutbox(db, env.WEBHOOK_QUEUE, (event) => buildMessagesForEvent(db, event), { limit: 50, staleOnlyMs: 60_000 })
  )
  await runSweep('asset_gc', () =>
    assetsService.gcSoftDeleted(db, env.MEDIA, { limit: 50 }, env, (promise) => ctx.waitUntil(promise))
  )
  // sweepCacheTags is landing concurrently in cache/snapshot.service.ts; import
  // defensively so this worker builds and sweeps even before that export exists.
  await runSweep('cache_tags', async () => {
    const mod = (await import('@/cache/snapshot.service')) as {
      sweepCacheTags?: unknown
    }
    if (typeof mod.sweepCacheTags !== 'function') {
      logger.info('cron_sweep_cache_tags_unavailable', { cron })
      return undefined
    }
    return (mod.sweepCacheTags as (db: unknown) => Promise<unknown>)(db)
  })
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

// Export queue consumer handler
export { handleQueue as queue } from '@/webhooks/queue-consumer'

// Backward-compatible type export for existing imports.
export type { Env } from './env'
