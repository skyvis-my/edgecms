import { env } from 'cloudflare:workers'
import type { Env } from '@/env'
import { API_VERSION } from '@/version'

export type SubsystemHealth = {
  status: 'ok' | 'missing' | 'error'
  latencyMs?: number
  /** Generic failure reason only — raw binding errors must not leak to clients. */
  error?: string
}

export interface HealthStatus {
  status: 'ok' | 'degraded' | 'unhealthy'
  timestamp: string
  version: string
  subsystems: {
    database: SubsystemHealth
    cache: SubsystemHealth
    media: SubsystemHealth
    assets: SubsystemHealth
    scheduler: SubsystemHealth
    webhooks: SubsystemHealth
  }
}

/** Per-probe deadline so a hung binding cannot stall the health endpoint. */
export const HEALTH_PROBE_TIMEOUT_MS = 3000

const GENERIC_PROBE_ERROR = 'probe_failed'
const PROBE_TIMEOUT_ERROR = 'probe_timeout'

async function withProbeTimeout<T>(probe: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      probe,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(PROBE_TIMEOUT_ERROR)), timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export async function probeBinding<T>(
  binding: T | undefined,
  probeFn: (b: T) => Promise<void>,
  timeoutMs: number = HEALTH_PROBE_TIMEOUT_MS
): Promise<SubsystemHealth> {
  if (!binding) return { status: 'missing' }
  const start = Date.now()
  try {
    await withProbeTimeout(probeFn(binding), timeoutMs)
    return { status: 'ok', latencyMs: Date.now() - start }
  } catch (err) {
    return {
      status: 'error',
      latencyMs: Date.now() - start,
      // Never surface raw err.message (may contain binding internals/SQL/keys).
      error:
        err instanceof Error && err.message === PROBE_TIMEOUT_ERROR
          ? PROBE_TIMEOUT_ERROR
          : GENERIC_PROBE_ERROR,
    }
  }
}

export async function buildHealthStatus(bindings?: {
  db?: D1Database
  kv?: KVNamespace
  r2?: R2Bucket
  assets?: R2Bucket
  scheduler?: DurableObjectNamespace
  webhooks?: Queue
}): Promise<HealthStatus> {
  // Use env bindings if not provided (for backward compatibility)
  const typedEnv = env as unknown as Env
  const db = bindings?.db ?? typedEnv.DB
  const kv = bindings?.kv ?? typedEnv.CACHE
  const r2 = bindings?.r2 ?? typedEnv.MEDIA
  const assets = bindings?.assets ?? typedEnv.ASSETS
  const scheduler = bindings?.scheduler ?? typedEnv.PUBLISH_SCHEDULER
  const webhooks = bindings?.webhooks ?? typedEnv.WEBHOOK_QUEUE

  const [database, cache, media, mediaAssets, sched, webhookQueue] = await Promise.all([
    probeBinding(db, async (d) => {
      await d.prepare('SELECT 1').first()
    }),
    probeBinding(kv, async (k) => {
      await k.get('__health_probe__')
    }),
    probeBinding(r2, async (bucket) => {
      // Cheap real roundtrip: head of a probe key (null when absent is healthy).
      if (typeof bucket.head === 'function') {
        await bucket.head('__health_probe__')
      }
    }),
    probeBinding(assets, async (bucket) => {
      // ASSETS is a Fetcher in production; test doubles may expose R2-like head.
      const asR2 = bucket as unknown as { head?: (key: string) => Promise<unknown> }
      const asFetcher = bucket as unknown as { fetch?: (input: RequestInfo) => Promise<unknown> }
      if (typeof asR2.head === 'function') {
        await asR2.head('__health_probe__')
      } else if (typeof asFetcher.fetch === 'function') {
        await asFetcher.fetch('http://localhost/__health_probe__')
      }
    }),
    probeBinding(scheduler, async (namespace) => {
      // idFromName is a cheap local binding operation (no DO invocation/cost).
      if (typeof namespace.idFromName === 'function') {
        namespace.idFromName('__health_probe__')
      }
    }),
    probeBinding(webhooks, async () => {
      // Queue has no cheap read API; sending a probe message would execute real
      // consumer work, so presence is the healthy signal here.
    }),
  ])

  const subsystems = {
    database,
    cache,
    media,
    assets: mediaAssets,
    scheduler: sched,
    webhooks: webhookQueue,
  }
  const statuses = Object.values(subsystems).map((s) => s.status)
  const hasError = statuses.includes('error')
  const hasMissing = statuses.includes('missing')

  return {
    status: hasError ? 'unhealthy' : hasMissing ? 'degraded' : 'ok',
    timestamp: new Date().toISOString(),
    version: API_VERSION,
    subsystems,
  }
}