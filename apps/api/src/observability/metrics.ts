const counters = new Map<string, number>()
const MAX_METRIC_SERIES = 2000

/** Counter tracking new metric series dropped because MAX_METRIC_SERIES was reached. */
export const DROPPED_SERIES_METRIC = 'metrics_series_dropped_total'

function normalizeLabelKey(labels: Record<string, string>): string {
  const serialized = Object.entries(labels)
    .sort(([a], [b]) => a.localeCompare(b))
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
    for (const entry of this.entries.values()) {
      sink(entry.name, entry.labels, entry.count)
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
  return (name: string, labels: Record<string, string>, value: number) => {
    for (const sink of sinks) {
      sink?.(name, labels, value)
    }
  }
}

export type MetricSink = (name: string, labels: Record<string, string>, value: number) => void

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
  private droppedSeries = 0
  private metricSink: MetricSink | undefined

  constructor(sink?: MetricSink) {
    this.metricSink = sink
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
  add(name: string, labels: Record<string, string>, amount: number): void {
    if (!Number.isFinite(amount) || amount <= 0) return
    const key = normalizeKey(name, labels)
    const existing = this.counters.get(key)
    if (existing !== undefined) {
      const value = existing + amount
      this.counters.set(key, value)
      this.emitSink(name, labels, value)
      return
    }
    // Bound long-lived isolates: drop new series past the cap and count the drop.
    if (this.counters.size >= MAX_METRIC_SERIES) {
      this.droppedSeries += amount
      return
    }
    this.counters.set(key, amount)
    this.emitSink(name, labels, amount)
  }

  /** Record a histogram observation (e.g. request duration in seconds). */
  observe(name: string, value: number, labels: Record<string, string> = {}): void {
    if (!Number.isFinite(value) || value < 0) return
    const key = normalizeKey(name, labels)
    let series = this.histograms.get(key)
    if (!series) {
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

  private emitSink(name: string, labels: Record<string, string>, value: number): void {
    try {
      this.metricSink?.(name, labels, value)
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
    this.droppedSeries = 0
    this.metricSink = undefined
  }
}

export function createMetricsRegistry(sink?: MetricSink): MetricsRegistry {
  return new MetricsRegistry(sink)
}

export const defaultMetricsRegistry = createMetricsRegistry()

function normalizeKey(name: string, labels: Record<string, string>): string {
  const labelKey = normalizeLabelKey(labels)
  return `${name}|${labelKey}`
}

export function incrementMetric(name: string, labels: Record<string, string> = {}) {
  const key = normalizeKey(name, labels)
  const existing = counters.get(key)
  if (existing === undefined && counters.size >= MAX_METRIC_SERIES) {
    defaultMetricsRegistry.increment(name, labels)
    return
  }
  const value = (existing ?? 0) + 1
  counters.set(key, value)
  defaultMetricsRegistry.increment(name, labels)
}

export function getMetric(name: string, labels: Record<string, string> = {}): number {
  return counters.get(normalizeKey(name, labels)) ?? 0
}

export function setMetricSink(
  sink: MetricSink | undefined
) {
  defaultMetricsRegistry.setSink(sink)
}

export function resetMetrics() {
  counters.clear()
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
  const entries = Object.entries(merged).sort(([a], [b]) => a.localeCompare(b))
  if (entries.length === 0) return ''
  return `{${entries.map(([k, v]) => `${k}="${escapeLabelValue(v)}"`).join(',')}}`
}

/**
 * Render the registry as Prometheus text exposition format (v0.0.4).
 * Counters come from snapshot(); histograms from histogramSnapshot().
 */
export function renderPrometheusText(registry: MetricsRegistry): string {
  const lines: string[] = []
  const counterTypes = new Set<string>()
  const sortedCounters = [...registry.snapshot().entries()].sort(([a], [b]) =>
    a.localeCompare(b)
  )
  for (const [key, value] of sortedCounters) {
    const { name, labels } = parseSeriesKey(key)
    if (!counterTypes.has(name)) {
      counterTypes.add(name)
      lines.push(`# TYPE ${name} counter`)
    }
    lines.push(`${name}${formatLabels(labels)} ${value}`)
  }
  const histogramTypes = new Set<string>()
  const sortedHistograms = [...registry.histogramSnapshot().entries()].sort(([a], [b]) =>
    a.localeCompare(b)
  )
  for (const [, series] of sortedHistograms) {
    if (!histogramTypes.has(series.name)) {
      histogramTypes.add(series.name)
      lines.push(`# TYPE ${series.name} histogram`)
    }
    for (let i = 0; i < HISTOGRAM_BUCKETS_SECONDS.length; i++) {
      const bucketCount = series.buckets[i] ?? 0
      lines.push(
        `${series.name}_bucket${formatLabels(series.labels, { le: String(HISTOGRAM_BUCKETS_SECONDS[i]) })} ${bucketCount}`
      )
    }
    lines.push(
      `${series.name}_bucket${formatLabels(series.labels, { le: '+Inf' })} ${series.count}`
    )
    lines.push(`${series.name}_sum${formatLabels(series.labels)} ${series.sum}`)
    lines.push(`${series.name}_count${formatLabels(series.labels)} ${series.count}`)
  }
  return lines.length > 0 ? `${lines.join('\n')}\n` : ''
}
