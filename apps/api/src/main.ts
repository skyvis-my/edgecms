import { createApp, warmPublicCacheInBackground } from './app'
import { ensureWorkerBootstrapped } from './runtime/bootstrap'
import { handleQueue } from '@/webhooks/queue-consumer'
import { handleDeadLetterQueue, isDeadLetterQueueName } from '@/webhooks/dead-letter-consumer'
import type { WebhookQueueMessage } from '@/webhooks/queue-producer'
import { getRequestUrl } from '@/shared/utils/request-url'
import type { Env } from './env'

export { ensureWorkerBootstrapped, resetWorkerBootstrapStateForTests } from './runtime/bootstrap'

export const app = createApp({ workerPluginRoutes: true })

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
 * R16 P31 (MAIN parity): single queue entrypoint shared by the default
 * export AND the named `queue` export — the named export previously
 * re-exported raw handleQueue, bypassing bootstrap and DLQ routing.
 */
async function queueWithBootstrap(
  batch: MessageBatch<WebhookQueueMessage>,
  env: Env,
  _ctx: ExecutionContext
): Promise<void> {
  await ensureWorkerBootstrapped(env)
  // One Worker consumes both the webhook queue and its DLQ; Cloudflare names
  // the source queue on the batch. DLQ batches persist to dead_deliveries
  // (dead-letter-consumer) instead of attempting delivery again (MAIN parity).
  if (isDeadLetterQueueName(batch.queue)) {
    await handleDeadLetterQueue(batch as MessageBatch<unknown>, env)
    return
  }
  await handleQueue(batch, env)
}

const worker = Object.create(app)
worker.queue = queueWithBootstrap
// CMS sweeps (schedule-intent reconciliation, outbox relay, media GC,
// cache-tag age sweep, retention prune, AI import purge) live in the
// optional standalone scheduler worker whose wrangler.scheduler.toml is
// not deployable as committed (LOCAL_* placeholder ids) — with no
// scheduled export and no cron triggers on this worker they never ran in
// the Cloudflare deployment. Delegate here so the */5 cron declared in
// cloudflare.config.ts / wrangler.toml actually drives them.
worker.scheduled = async (
  controller: ScheduledController,
  env: Env,
  _ctx?: ExecutionContext
) => {
  await ensureWorkerBootstrapped(env)
  const scheduler = (await import('@/scheduler/worker')).default
  await scheduler.scheduled(controller, env, _ctx)
  // R33 P2 (#9): RAG reindex backstop (MAIN parity) — publish-time indexing
  // failures otherwise lose search coverage until republish. Isolated: a
  // sweep failure must not fail the scheduler tick already completed.
  try {
    const { sweepRagReindex } = await import('@/ai/rag.service')
    const { createDb } = await import('@/database/db')
    await sweepRagReindex(createDb(env.DB), env)
  } catch (err) {
    // R34 P3 (N4): surface sweep failures instead of swallowing silently.
    console.error('rag_reindex_sweep_failed', err)
  }
  // R41 PE-100: FTS backfill sweep (MAIN parity) — lost-hook/predating
  // rows were invisible to search until republish. Isolated like RAG.
  try {
    const { sweepFtsReindex } = await import('@/search/fts.service')
    const { createDb } = await import('@/database/db')
    await sweepFtsReindex(createDb(env.DB), env)
  } catch (err) {
    console.error('fts_reindex_sweep_failed', err)
  }
  // R40 PE-34 (MAIN parity): append-only retention prune — change_log /
  // audit_log / schema_snapshots / processed_commands had no prune path
  // on this worker and grew unbounded. Hourly-gated (*/5 cron), paged
  // per tenant, time-budgeted; a failed table fails loudly.
  if (new Date(controller.scheduledTime).getUTCMinutes() === 0) {
    try {
    const { pruneAppendOnlyTables } = await import('@/versioning/append-only-retention.service')
    const { tenantsRepository } = await import('@/tenants/tenants.repository')
    const { createDb } = await import('@/database/db')
    const db = createDb(env.DB)
    const startedAt = Date.now()
    let deleted = 0
    let truncated = false
    let offset = 0
    for (;;) {
      if (Date.now() - startedAt >= 20_000) {
        truncated = true
        break
      }
      const page = await tenantsRepository.findAll(db, { limit: 100, offset })
      for (const tenant of page) {
        if (Date.now() - startedAt >= 20_000) {
          truncated = true
          break
        }
        const results = await pruneAppendOnlyTables(db, { tenantId: tenant.id })
        for (const result of results) {
          deleted += result.deleted
          if (result.truncated) truncated = true
          if (result.reason.startsWith('Prune failed')) {
            throw new Error(`append_only_prune_failed: ${result.reason}`)
          }
        }
      }
      if (truncated || page.length < 100) break
      offset += page.length
    }
    if (truncated) console.warn('cron_append_only_prune_incomplete', { deleted })
    } catch (err) {
      console.error('append_only_prune_sweep_failed', err)
    }
  }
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

export { PublishScheduler } from '@/scheduling/publish-scheduler.do'

export { queueWithBootstrap as queue }

// R42 PE-191 (MAIN/SAAS parity): named scheduled export alongside the
// default-export handler so tooling/tests can import it directly.
export const scheduled = worker.scheduled

export type { Env } from './env'
