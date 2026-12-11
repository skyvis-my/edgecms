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
 * Insert/update a baseline keeping the map bounded with LRU-ish eviction.
 * Map insertion order is the recency order: callers re-insert touched keys,
 * so deleting the first key evicts the least-recently-written series and
 * keeps hot series resident. (The previous `clear()` wiped every baseline at
 * once, so the next write for every still-live series emitted its FULL
 * cumulative counter as a delta — silently inflating every such metric.)
 */
function setBounded(lastValues: Map<string, number>, key: string, value: number): void {
  if (!lastValues.has(key) && lastValues.size >= MAX_DELTA_TRACKED_SERIES) {
    const oldest = lastValues.keys().next().value
    if (oldest !== undefined) lastValues.delete(oldest)
  }
  lastValues.set(key, value)
}

/**
 * MetricSink that writes counter DELTAS to Analytics Engine. The registry
 * emits cumulative counter values, so the sink tracks the last emitted value
 * per series and writes only the increment (safe for global sum aggregation).
 *
 * Baseline rules (no fabricated or dropped counts):
 * - First observation of a series (new OR re-inserted after eviction) only
 *   records a baseline and emits NOTHING: the cumulative value is not a
 *   delta, and an evicted series' counter kept growing while untracked, so
 *   emitting `value - 0` would inject the full lifetime count.
 * - `value < previous` means the registry re-baselined the series (eviction
 *   in metrics.ts restarts the count). Reset the baseline to the new value
 *   instead of returning without an update: keeping the stale high baseline
 *   would make every subsequent delta negative and DROP real increments.
 */
export function createAnalyticsEngineSink(
  dataset?: AnalyticsEngineBinding
): MetricSink | undefined {
  const binding = dataset ?? getAnalyticsEngineBinding()
  if (!binding) return undefined
  const lastValues = new Map<string, number>()
  return (name: string, labels: Record<string, string>, value: number, precomputedKey?: string) => {
    if (!Number.isFinite(value)) return
    // Ticket 44: the registry already computed the codepoint-ordered series
    // key; reuse it instead of re-sorting with localeCompare per emission
    // (the fallback covers direct sink callers without a key).
    const key =
      precomputedKey ??
      `${name}|${Object.entries(labels)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => `${k}=${v}`)
        .join(',')}`
    const previous = lastValues.get(key)
    if (previous === undefined || value < previous) {
      // New, evicted, or re-baselined series: record the baseline only.
      setBounded(lastValues, key, value)
      return
    }
    if (value === previous) return
    // Re-insert at the MRU end so eviction under the cap removes cold series.
    lastValues.delete(key)
    lastValues.set(key, value)
    try {
      binding.writeDataPoint({
        blobs: [name, labels.method ?? '', labels.path ?? '', labels.status ?? ''],
        doubles: [value - previous, 1],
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