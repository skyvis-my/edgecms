import { beforeEach, describe, expect, it, vi } from 'bun:test'
import {
  getMetric,
  incrementMetric,
  resetMetrics,
  setMetricSink,
} from '../../observability/metrics'

describe('metrics', () => {
  beforeEach(() => {
    resetMetrics()
  })

  it('increments counters per metric+label key', () => {
    incrementMetric('http_requests_total', { path: '/api/health', method: 'GET' })
    incrementMetric('http_requests_total', { method: 'GET', path: '/api/health' })
    incrementMetric('http_requests_total', { method: 'POST', path: '/api/health' })

    expect(getMetric('http_requests_total', { path: '/api/health', method: 'GET' })).toBe(2)
    expect(getMetric('http_requests_total', { path: '/api/health', method: 'POST' })).toBe(1)
  })

  it('does not throw when metric sink fails', () => {
    const sink = vi.fn(() => {
      throw new Error('sink unavailable')
    })
    setMetricSink(sink)

    expect(() => incrementMetric('sync_push_total', { status: 'success' })).not.toThrow()
    expect(getMetric('sync_push_total', { status: 'success' })).toBe(1)
  })
})
