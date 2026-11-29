import { env } from 'cloudflare:workers'
import {
  createCompositeMetricSink,
  type MetricSink,
  type MetricsRegistry,
} from '@/observability/metrics'

/**
 * Optional Workers Analytics Engine export for cross-isolate aggregation.
 *
 * The in-memory Prometheus registry is per-isolate: a scrape of
 * /api/admin/metrics only observes the isolate that served it. When the
 * ANALYTICS binding is provisioned (see the owner-gated template in
 * wrangler.toml), request counters and durations are ALSO written as
 * Analytics Engine datapoints, which aggregate globally across isolates.
 * When the binding is absent every function here is a no-op — nothing is
 * written and no error is raised.
 *
 * Telemetry must never affect runtime behavior: all writes are wrapped in
 * try/catch and failures are silently dropped.
 */

type AnalyticsDataPoint = {
  blobs?: Array<string | null>
  doubles?: number[]
  indexes?: string[]
}

export type AnalyticsEngineBinding = {
  writeDataPoint: (point: AnalyticsDataPoint) => void
}

/** Read the live request env; returns undefined when ANALYTICS is not bound. */
export function getAnalyticsEngineBinding(): AnalyticsEngineBinding | undefined {
  try {
    const candidate = (env as { ANALYTICS?: AnalyticsEngineBinding } | undefined)?.ANALYTICS
    return candidate && typeof candidate.writeDataPoint === 'function' ? candidate : undefined
  } catch {
    return undefined
  }
}

/** Cap on delta-tracking keys so the sink itself cannot grow unbounded. */
const MAX_DELTA_TRACKED_SERIES = 2000

/**
 * MetricSink that writes counter DELTAS to Analytics Engine. The registry
 * emits cumulative counter values, so the sink tracks the last emitted value
 * per series and writes only the increment (safe for global sum aggregation).
 */
export function createAnalyticsEngineSink(
  dataset?: AnalyticsEngineBinding
): MetricSink | undefined {
  const binding = dataset ?? getAnalyticsEngineBinding()
  if (!binding) return undefined
  const lastValues = new Map<string, number>()
  return (name: string, labels: Record<string, string>, value: number) => {
    const key = `${name}|${Object.entries(labels)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join(',')}`
    const previous = lastValues.get(key) ?? 0
    const delta = value - previous
    if (!Number.isFinite(delta) || delta <= 0) return
    if (!lastValues.has(key) && lastValues.size >= MAX_DELTA_TRACKED_SERIES) {
      lastValues.clear()
    }
    lastValues.set(key, value)
    try {
      binding.writeDataPoint({
        blobs: [name, labels.method ?? '', labels.path ?? '', labels.status ?? ''],
        doubles: [delta, 1],
        indexes: [name],
      })
    } catch {
      // Never let telemetry failures affect runtime behavior.
    }
  }
}

const attachedRegistries = new WeakSet<MetricsRegistry>()

/**
 * Idempotently compose the Analytics Engine sink into a registry's existing
 * sink. No-op when ANALYTICS is unbound. Safe to call on every createApp().
 */
export function attachAnalyticsEngineSink(registry: MetricsRegistry): void {
  if (attachedRegistries.has(registry)) return
  const sink = createAnalyticsEngineSink()
  if (!sink) return
  attachedRegistries.add(registry)
  registry.setSink(createCompositeMetricSink(registry.getSink(), sink))
}

/**
 * Record one request-duration datapoint (milliseconds) for global latency
 * aggregation. No-op when ANALYTICS is unbound.
 */
export function recordRequestAnalyticsDatapoint(fields: {
  method: string
  path: string
  status: string
  durationMs: number
}): void {
  const binding = getAnalyticsEngineBinding()
  if (!binding) return
  try {
    binding.writeDataPoint({
      blobs: ['http_request_duration', fields.method, fields.path, fields.status],
      doubles: [fields.durationMs, 1],
      indexes: ['http_request_duration'],
    })
  } catch {
    // Never let telemetry failures affect runtime behavior.
  }
}