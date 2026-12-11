import { describe, expect, it, vi } from 'bun:test'
import * as metricsModule from './metrics'
import {
  DROPPED_SERIES_METRIC,
  HISTOGRAM_BUCKETS_SECONDS,
  MAX_PROMETHEUS_RENDER_CHARS,
  createMetricsRegistry,
  createRequestMetrics,
  renderPrometheusText,
} from './metrics'

describe('KV metric sink removal', () => {
  it('no longer exports createKvMetricSink (no per-increment KV writes)', () => {
    expect(
      (metricsModule as unknown as Record<string, unknown>).createKvMetricSink
    ).toBeUndefined()
  })
})

describe('dropped-series counter', () => {
  it('counts new series dropped past MAX_METRIC_SERIES in the registry', () => {
    const registry = createMetricsRegistry()
    for (let i = 0; i < 2000; i++) {
      registry.increment('bounded_metric', { series: String(i) })
    }
    expect(registry.get(DROPPED_SERIES_METRIC)).toBe(0)

    registry.increment('overflow_metric', { series: 'a' })
    registry.increment('overflow_metric', { series: 'b' })
    registry.increment('overflow_metric', { series: 'a' })

    expect(registry.get(DROPPED_SERIES_METRIC)).toBe(3)
    expect(registry.get('overflow_metric', { series: 'a' })).toBe(0)
    // Existing series keep working at the cap.
    registry.increment('bounded_metric', { series: '0' })
    expect(registry.get('bounded_metric', { series: '0' })).toBe(2)
    // The drop counter is exposed in the scrape snapshot.
    expect(registry.snapshot().get(`${DROPPED_SERIES_METRIC}|none`)).toBe(3)
  })

  it('counts drops in per-request collectors and flushes them to the sink', () => {
    const collector = createRequestMetrics()
    for (let i = 0; i < 2000; i++) {
      collector.increment('bounded_metric', { series: String(i) })
    }
    collector.increment('overflow_metric', { series: 'a' })
    collector.increment('overflow_metric', { series: 'b' })
    expect(collector.droppedSeries).toBe(2)

    const sink = vi.fn()
    collector.flush(sink)
    expect(sink).toHaveBeenCalledWith(DROPPED_SERIES_METRIC, {}, 2)
    expect(collector.droppedSeries).toBe(0)
  })

  it('clear resets the drop counter', () => {
    const registry = createMetricsRegistry()
    for (let i = 0; i < 2000; i++) {
      registry.increment('bounded_metric', { series: String(i) })
    }
    registry.increment('overflow_metric')
    expect(registry.get(DROPPED_SERIES_METRIC)).toBe(1)
    registry.clear()
    expect(registry.get(DROPPED_SERIES_METRIC)).toBe(0)
    expect(registry.snapshot().has(`${DROPPED_SERIES_METRIC}|none`)).toBe(false)
  })
})

describe('registry add() and histograms', () => {
  it('add accumulates in one step with a single sink emission', () => {
    const sink = vi.fn()
    const registry = createMetricsRegistry(sink)
    registry.add('batched_total', { layer: 'kv' }, 5)
    registry.add('batched_total', { layer: 'kv' }, 3)
    expect(registry.get('batched_total', { layer: 'kv' })).toBe(8)
    expect(sink).toHaveBeenCalledTimes(2)
    expect(sink).toHaveBeenLastCalledWith('batched_total', { layer: 'kv' }, 8, 'batched_total|layer=kv')
  })

  it('observe records cumulative buckets, count and sum', () => {
    const registry = createMetricsRegistry()
    registry.observe('http_request_duration_seconds', 0.03, { method: 'GET' })
    registry.observe('http_request_duration_seconds', 2, { method: 'GET' })
    const series = registry
      .histogramSnapshot()
      .get('http_request_duration_seconds|method=GET')
    expect(series).toBeDefined()
    expect(series?.count).toBe(2)
    expect(series?.sum).toBeCloseTo(2.03)
    const le005 = HISTOGRAM_BUCKETS_SECONDS.indexOf(0.05)
    const le1 = HISTOGRAM_BUCKETS_SECONDS.indexOf(1)
    const le25 = HISTOGRAM_BUCKETS_SECONDS.indexOf(2.5)
    expect(series?.buckets[le005]).toBe(1)
    expect(series?.buckets[le1]).toBe(1)
    expect(series?.buckets[le25]).toBe(2)
  })
})

describe('renderPrometheusText', () => {
  it('renders counters and histograms in Prometheus exposition format', () => {
    const registry = createMetricsRegistry()
    registry.increment('http_requests_total', { method: 'GET', path: '/api/health', status: '200' })
    registry.increment('http_requests_total', { method: 'GET', path: '/api/health', status: '200' })
    registry.observe('http_request_duration_seconds', 0.02, {
      method: 'GET',
      path: '/api/health',
      status: '200',
    })

    const text = renderPrometheusText(registry)
    expect(text).toContain('# TYPE http_requests_total counter')
    expect(text).toContain(
      'http_requests_total{method="GET",path="/api/health",status="200"} 2'
    )
    expect(text).toContain('# TYPE http_request_duration_seconds histogram')
    expect(text).toContain(
      'http_request_duration_seconds_bucket{le="+Inf",method="GET",path="/api/health",status="200"} 1'
    )
    expect(text).toContain(
      'http_request_duration_seconds_count{method="GET",path="/api/health",status="200"} 1'
    )
    expect(text).toContain(
      'http_request_duration_seconds_sum{method="GET",path="/api/health",status="200"} 0.02'
    )
    expect(text.endsWith('\n')).toBe(true)
  })

  it('renders the dropped-series counter and escapes label values', () => {
    const registry = createMetricsRegistry()
    for (let i = 0; i < 2000; i++) {
      registry.increment('bounded_metric', { series: String(i) })
    }
    registry.increment('overflow_metric')

    const text = renderPrometheusText(registry)
    expect(text).toContain('# TYPE metrics_series_dropped_total counter')
    expect(text).toContain('metrics_series_dropped_total 1')

    const escapeRegistry = createMetricsRegistry()
    escapeRegistry.increment('label_escape_total', { note: 'a"b\\c' })
    expect(renderPrometheusText(escapeRegistry)).toContain(
      'label_escape_total{note="a\\"b\\\\c"} 1'
    )
  })

  it('returns empty string for an empty registry', () => {
    expect(renderPrometheusText(createMetricsRegistry())).toBe('')
  })

  it('caps render size and marks truncation', () => {
    const registry = createMetricsRegistry()
    for (let i = 0; i < 2000; i++) {
      registry.increment('big_metric', { series: `${i}-${'x'.repeat(200)}` })
    }
    const text = renderPrometheusText(registry)
    expect(text.length).toBeLessThanOrEqual(MAX_PROMETHEUS_RENDER_CHARS + 64)
    expect(text).toContain('# truncated: render size cap reached')
    expect(text.endsWith('\n')).toBe(true)
  })
})

describe('series TTL/LRU eviction', () => {
  it('evicts stale series at the cap so new series are not starved', () => {
    const registry = createMetricsRegistry(undefined, { seriesTtlMs: 0 })
    for (let i = 0; i < 2000; i++) {
      registry.increment('evict_metric', { series: String(i) })
    }
    registry.increment('evict_metric', { series: 'fresh' })
    expect(registry.get('evict_metric', { series: 'fresh' })).toBe(1)
    // Evictions are counted as lost series, and memory stays bounded.
    expect(registry.get(DROPPED_SERIES_METRIC)).toBeGreaterThan(0)
    expect(registry.snapshot().size).toBeLessThanOrEqual(2001)
  })

  it('evicts least-recently-used first and keeps hot series', () => {
    const registry = createMetricsRegistry(undefined, { seriesTtlMs: 0 })
    registry.increment('hot_metric', { series: 'hot' })
    for (let i = 0; i < 1999; i++) {
      registry.increment('cold_metric', { series: String(i) })
    }
    // Touch the hot series so it is MRU; with TTL 0 everything is stale, but
    // eviction only needs one slot, so the LRU-oldest cold series goes first.
    registry.increment('hot_metric', { series: 'hot' })
    registry.increment('new_metric', { series: 'new' })
    expect(registry.get('hot_metric', { series: 'hot' })).toBe(2)
    expect(registry.get('new_metric', { series: 'new' })).toBe(1)
    expect(registry.get('cold_metric', { series: '0' })).toBe(0)
  })

  it('keeps drop-at-cap behavior for fresh series under the default TTL', () => {
    const registry = createMetricsRegistry()
    for (let i = 0; i < 2000; i++) {
      registry.increment('bounded_metric', { series: String(i) })
    }
    registry.increment('overflow_metric', { series: 'a' })
    expect(registry.get(DROPPED_SERIES_METRIC)).toBe(1)
    expect(registry.get('overflow_metric', { series: 'a' })).toBe(0)
  })
})