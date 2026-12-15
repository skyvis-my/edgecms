const MAX_METRIC_SERIES = 2000

/**
 * Idle TTL for metric series. Series untouched for longer than this are
 * evicted (LRU-first) when the registry is at the cardinality cap, so a
 * one-off label flood cannot permanently consume the series budget. Fresh
 * series at the cap are still dropped (and counted) — eviction only removes
 * stale series.
 */
export const METRIC_SERIES_TTL_MS = 5 * 60 * 1000

/** Hard cap on Prometheus text render size (bytes-ish, chars) per scrape. */
export const MAX_PROMETHEUS_RENDER_CHARS = 256 * 1024

/** Counter tracking new metric series dropped because MAX_METRIC_SERIES was reached. */
export const DROPPED_SERIES_METRIC = 'metrics_series_dropped_total'

/** Codepoint compare: label keys are code identifiers, locale order is wasted CPU. */
function compareLabelKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function normalizeLabelKey(labels: Record<string, string>): string {
  const serialized = Object.entries(labels)
    .sort(([a], [b]) => compareLabelKeys(a, b))
    .map(([k, v]) => `${k}=${v}`)
    .join(',')
  return serialized || 'none'
}

export class RequestMetrics {
  private readonly entries = new Map<string, { name: string; labels: Record<string, string>; count: number }>()
  private dropped = 0

  private normalizeKey(name: string, labels: Record<string, string>): string {
    const labelKey = normalizeLabelKey(labels)
    return `${name}|${labelKey}`
  }

  increment(name: string, labels: Record<string, string> = {}) {
    const key = this.normalizeKey(name, labels)
    const existing = this.entries.get(key)
    if (existing) {
      existing.count += 1
      return
    }
    if (this.entries.size >= MAX_METRIC_SERIES) {
      this.dropped += 1
      return
    }
    this.entries.set(key, { name, labels: { ...labels }, count: 1 })
  }

  get droppedSeries(): number {
    return this.dropped
  }

  flush(sink: MetricSink) {
    for (const [key, entry] of this.entries) {
      sink(entry.name, entry.labels, entry.count, key)
    }
    if (this.dropped > 0) {
      sink(DROPPED_SERIES_METRIC, {}, this.dropped)
    }
    this.entries.clear()
    this.dropped = 0
  }

  snapshot(): Map<string, number> {
    const out = new Map<string, number>()
    for (const [key, entry] of this.entries) {
      out.set(key, entry.count)
    }
    return out
  }
}

export function createRequestMetrics(): RequestMetrics {
  return new RequestMetrics()
}

export function createConsoleMetricSink(): MetricSink {
  return (name: string, labels: Record<string, string>, value: number) => {
    console.log(
      JSON.stringify({
        type: 'metric',
        name,
        labels,
        value,
        timestamp: new Date().toISOString(),
      })
    )
  }
}

// NOTE: the KV metric sink was removed — one void kv.put per increment on every
// hot path caused unbounded KV write cost with no TTL. Metrics are scraped from
// the in-memory registry via /api/admin/metrics (Prometheus text) instead.

export function createCompositeMetricSink(...sinks: Array<MetricSink | undefined>): MetricSink {
  return (name: string, labels: Record<string, string>, value: number, key?: string) => {
    for (const sink of sinks) {
      sink?.(name, labels, value, key)
    }
  }
}

export type MetricSink = (
  name: string,
  labels: Record<string, string>,
  value: number,
  /** Precomputed normalized series key (`${name}|${labels}`), when the caller already computed it. */
  key?: string
) => void

/** Default histogram buckets (seconds) for request duration observability. */
export const HISTOGRAM_BUCKETS_SECONDS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
] as const

export type HistogramSeries = {
  name: string
  labels: Record<string, string>
  count: number
  sum: number
  /** Cumulative counts aligned with HISTOGRAM_BUCKETS_SECONDS. */
  buckets: number[]
}

export class MetricsRegistry {
  private counters = new Map<string, number>()
  private histograms = new Map<string, HistogramSeries>()
  /** LRU order: keys are re-inserted on every touch, oldest first. */
  private lastTouched = new Map<string, number>()
  private droppedSeries = 0
  private metricSink: MetricSink | undefined
  private readonly seriesTtlMs: number

  constructor(sink?: MetricSink, options?: { seriesTtlMs?: number }) {
    this.metricSink = sink
    this.seriesTtlMs = options?.seriesTtlMs ?? METRIC_SERIES_TTL_MS
  }

  /** Move a series to the MRU end and record its touch time. */
  private touch(key: string, now: number): void {
    this.lastTouched.delete(key)
    this.lastTouched.set(key, now)
  }

  /**
   * Evict up to `needed` stale (idle > TTL) series, LRU-first, to make room
   * at the cap. Stops at the first fresh series because lastTouched is
   * LRU-ordered. Evictions are counted in the dropped-series counter.
   */
  private evictStaleSeries(now: number, needed: number): void {
    const cutoff = now - this.seriesTtlMs
    let freed = 0
    for (const [key, touched] of this.lastTouched) {
      if (freed >= needed || touched > cutoff) break
      this.counters.delete(key)
      this.histograms.delete(key)
      this.lastTouched.delete(key)
      this.droppedSeries += 1
      freed += 1
    }
  }

  setSink(sink: MetricSink | undefined): void {
    this.metricSink = sink
  }

  getSink(): MetricSink | undefined {
    return this.metricSink
  }

  increment(name: string, labels: Record<string, string> = {}): void {
    this.add(name, labels, 1)
  }

  /** Add `amount` to a counter in one step (single sink emission). */
  add(
    name: string,
    labels: Record<string, string>,
    amount: number,
    precomputedKey?: string
  ): void {
    if (!Number.isFinite(amount) || amount <= 0) return
    const key = precomputedKey ?? normalizeKey(name, labels)
    const now = Date.now()
    const existing = this.counters.get(key)
    if (existing !== undefined) {
      // In-place update: lastTouched (not counters) is the LRU authority,
      // so re-inserting here only cost two extra Map ops per increment.
      this.counters.set(key, existing + amount)
      this.touch(key, now)
      this.emitSink(name, labels, existing + amount, key)
      return
    }
    // Bound long-lived isolates: first evict stale series, then drop new
    // series past the cap and count the drop.
    if (this.counters.size + this.histograms.size >= MAX_METRIC_SERIES) {
      this.evictStaleSeries(now, 1)
    }
    if (this.counters.size + this.histograms.size >= MAX_METRIC_SERIES) {
      this.droppedSeries += amount
      return
    }
    this.counters.set(key, amount)
    this.touch(key, now)
    this.emitSink(name, labels, amount, key)
  }

  /** Record a histogram observation (e.g. request duration in seconds). */
  observe(name: string, value: number, labels: Record<string, string> = {}): void {
    if (!Number.isFinite(value) || value < 0) return
    const key = normalizeKey(name, labels)
    const now = Date.now()
    let series = this.histograms.get(key)
    if (!series) {
      if (this.histograms.size + this.counters.size >= MAX_METRIC_SERIES) {
        this.evictStaleSeries(now, 1)
      }
      if (this.histograms.size + this.counters.size >= MAX_METRIC_SERIES) {
        this.droppedSeries += 1
        return
      }
      series = {
        name,
        labels: { ...labels },
        count: 0,
        sum: 0,
        buckets: HISTOGRAM_BUCKETS_SECONDS.map(() => 0),
      }
      this.histograms.set(key, series)
    }
    // Existing series are mutated in place; lastTouched owns LRU order.
    this.touch(key, now)
    series.count += 1
    series.sum += value
    for (let i = 0; i < HISTOGRAM_BUCKETS_SECONDS.length; i++) {
      const bucket = HISTOGRAM_BUCKETS_SECONDS[i]
      const current = series.buckets[i]
      if (bucket !== undefined && current !== undefined && value <= bucket) {
        series.buckets[i] = current + 1
      }
    }
  }

  private emitSink(name: string, labels: Record<string, string>, value: number, key?: string): void {
    try {
      this.metricSink?.(name, labels, value, key)
    } catch {
      // Never let telemetry failures affect runtime behavior.
    }
  }

  get(name: string, labels: Record<string, string> = {}): number {
    if (name === DROPPED_SERIES_METRIC && Object.keys(labels).length === 0) {
      return this.droppedSeries
    }
    return this.counters.get(normalizeKey(name, labels)) ?? 0
  }

  snapshot(): Map<string, number> {
    const out = new Map(this.counters)
    if (this.droppedSeries > 0) {
      out.set(`${DROPPED_SERIES_METRIC}|none`, this.droppedSeries)
    }
    return out
  }

  histogramSnapshot(): Map<string, HistogramSeries> {
    const out = new Map<string, HistogramSeries>()
    for (const [key, series] of this.histograms) {
      out.set(key, { ...series, labels: { ...series.labels }, buckets: [...series.buckets] })
    }
    return out
  }

  clear(): void {
    this.counters.clear()
    this.histograms.clear()
    this.lastTouched.clear()
    this.droppedSeries = 0
    this.metricSink = undefined
  }
}

export function createMetricsRegistry(
  sink?: MetricSink,
  options?: { seriesTtlMs?: number }
): MetricsRegistry {
  return new MetricsRegistry(sink, options)
}

export const defaultMetricsRegistry = createMetricsRegistry()

function normalizeKey(name: string, labels: Record<string, string>): string {
  const labelKey = normalizeLabelKey(labels)
  return `${name}|${labelKey}`
}

export function incrementMetric(name: string, labels: Record<string, string> = {}) {
  // Single store (ticket 44): the registry is the only counter map. A former
  // module-level mirror map double-wrote every increment, never evicted, and
  // froze getMetric at 0 for series the registry held past its own cap.
  // Reuse the already-normalized key so the registry does not re-sort/re-join
  // the same labels a second time on the request hot path.
  defaultMetricsRegistry.add(name, labels, 1, normalizeKey(name, labels))
}

export function observeMetric(
  name: string,
  valueSeconds: number,
  labels: Record<string, string> = {}
): void {
  defaultMetricsRegistry.observe(name, valueSeconds, labels)
}

export function getMetric(name: string, labels: Record<string, string> = {}): number {
  return defaultMetricsRegistry.get(name, labels)
}

export function setMetricSink(
  sink: MetricSink | undefined
) {
  defaultMetricsRegistry.setSink(sink)
}

export function resetMetrics() {
  defaultMetricsRegistry.clear()
}

export const metrics = {
  get cache_hits_total() {
    return getMetric('cache_hits_total', { layer: 'kv' })
  },
  get cache_misses_total() {
    return getMetric('cache_misses_total', { layer: 'kv' })
  },
  get cache_hits_total_memory() {
    return getMetric('cache_hits_total', { layer: 'memory' })
  },
  get cache_misses_total_memory() {
    return getMetric('cache_misses_total', { layer: 'memory' })
  },
  get ai_gateway_requests_total() {
    return getMetric('ai_gateway_requests_total')
  },
}

function parseSeriesKey(key: string): { name: string; labels: Record<string, string> } {
  const separator = key.indexOf('|')
  const name = separator === -1 ? key : key.slice(0, separator)
  const labelKey = separator === -1 ? 'none' : key.slice(separator + 1)
  const labels: Record<string, string> = {}
  if (labelKey && labelKey !== 'none') {
    for (const pair of labelKey.split(',')) {
      const eq = pair.indexOf('=')
      if (eq === -1) continue
      labels[pair.slice(0, eq)] = pair.slice(eq + 1)
    }
  }
  return { name, labels }
}

function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"')
}

function formatLabels(labels: Record<string, string>, extra?: Record<string, string>): string {
  const merged = { ...labels, ...extra }
  const entries = Object.entries(merged).sort(([a], [b]) => compareLabelKeys(a, b))
  if (entries.length === 0) return ''
  return `{${entries.map(([k, v]) => `${k}="${escapeLabelValue(v)}"`).join(',')}}`
}

/**
 * Render the registry as Prometheus text exposition format (v0.0.4).
 * Counters come from snapshot(); histograms from histogramSnapshot().
 *
 * NOTE: this registry is per-isolate. A Prometheus scrape only observes the
 * isolate that served /api/admin/metrics; cross-isolate aggregation requires
 * the optional Workers Analytics Engine export (see analytics-engine.ts).
 * Output is capped at MAX_PROMETHEUS_RENDER_CHARS so a large registry cannot
 * produce an unbounded scrape response.
 */
export function renderPrometheusText(registry: MetricsRegistry): string {
  const lines: string[] = []
  let size = 0
  let truncated = false
  const push = (line: string): boolean => {
    if (size + line.length + 1 > MAX_PROMETHEUS_RENDER_CHARS) {
      truncated = true
      return false
    }
    lines.push(line)
    size += line.length + 1
    return true
  }
  const counterTypes = new Set<string>()
  const sortedCounters = [...registry.snapshot().entries()].sort(([a], [b]) =>
    compareLabelKeys(a, b)
  )
  counterLoop: for (const [key, value] of sortedCounters) {
    const { name, labels } = parseSeriesKey(key)
    if (!counterTypes.has(name)) {
      counterTypes.add(name)
      if (!push(`# TYPE ${name} counter`)) break counterLoop
    }
    if (!push(`${name}${formatLabels(labels)} ${value}`)) break counterLoop
  }
  const histogramTypes = new Set<string>()
  const sortedHistograms = [...registry.histogramSnapshot().entries()].sort(([a], [b]) =>
    compareLabelKeys(a, b)
  )
  histogramLoop: for (const [, series] of sortedHistograms) {
    if (truncated) break histogramLoop
    if (!histogramTypes.has(series.name)) {
      histogramTypes.add(series.name)
      if (!push(`# TYPE ${series.name} histogram`)) break histogramLoop
    }
    for (let i = 0; i < HISTOGRAM_BUCKETS_SECONDS.length; i++) {
      const bucketCount = series.buckets[i] ?? 0
      if (
        !push(
          `${series.name}_bucket${formatLabels(series.labels, { le: String(HISTOGRAM_BUCKETS_SECONDS[i]) })} ${bucketCount}`
        )
      ) {
        break histogramLoop
      }
    }
    if (
      !push(
        `${series.name}_bucket${formatLabels(series.labels, { le: '+Inf' })} ${series.count}`
      ) ||
      !push(`${series.name}_sum${formatLabels(series.labels)} ${series.sum}`) ||
      !push(`${series.name}_count${formatLabels(series.labels)} ${series.count}`)
    ) {
      break histogramLoop
    }
  }
  if (truncated) {
    lines.push('# truncated: render size cap reached')
  }
  return lines.length > 0 ? `${lines.join('\n')}\n` : ''
}
