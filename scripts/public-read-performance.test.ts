import { describe, expect, it } from 'bun:test'
import {
  buildBenchmarkURL,
  buildRemotePublicReadReceiptTemplate,
  evaluatePublicReadTimings,
  parsePublicReadPerformanceOptions,
  percentile,
  summarizeDurations,
} from './public-read-performance'

describe('public read performance helpers', () => {
  it('computes nearest-rank percentiles from sorted timings', () => {
    expect(percentile([40, 10, 20, 30], 50)).toBe(20)
    expect(percentile([40, 10, 20, 30], 95)).toBe(40)
    expect(percentile([], 95)).toBe(0)
  })

  it('summarizes timing samples with p50 and p95', () => {
    expect(summarizeDurations([12, 10, 25, 18])).toEqual({
      count: 4,
      minMs: 10,
      maxMs: 25,
      p50Ms: 12,
      p95Ms: 25,
    })
  })

  it('reports local public-read threshold status separately from deployed proof', () => {
    const result = evaluatePublicReadTimings({
      mode: 'local',
      baseURL: 'http://127.0.0.1:8787',
      path: '/api/tenants/smoke/public/posts/hello',
      durationsMs: [14, 18, 21, 28],
    })

    expect(result.proof).toBe('local')
    expect(result.goal).toBe('Local public read p95')
    expect(result.thresholdMs).toBe(50)
    expect(result.summary.p95Ms).toBe(28)
    expect(result.passed).toBe(true)
  })

  it('reports deployed public-read threshold status without implying local CI proof', () => {
    const result = evaluatePublicReadTimings({
      mode: 'remote',
      baseURL: 'https://cms.example.test',
      path: '/api/tenants/acme/public/posts/launch',
      durationsMs: [80, 120, 160, 180],
    })

    expect(result.proof).toBe('deployed')
    expect(result.goal).toBe('Deployed public read p95')
    expect(result.thresholdMs).toBe(100)
    expect(result.summary.p95Ms).toBe(180)
    expect(result.passed).toBe(false)
  })

  it('builds remote receipt template only from deployed proof', () => {
    const result = evaluatePublicReadTimings({
      mode: 'remote',
      baseURL: 'https://cms.example.test',
      path: '/api/tenants/acme/public/posts/launch',
      durationsMs: [80, 120, 160, 180],
    })

    expect(
      buildRemotePublicReadReceiptTemplate(
        result,
        'EDGE_CMS_URL=https://cms.example.test bun run perf:public-read:remote -- --path /api/tenants/acme/public/posts/launch',
        '2026-06-09T00:00:00.000Z'
      )
    ).toEqual({
      url: 'https://cms.example.test/api/tenants/acme/public/posts/launch',
      command:
        'EDGE_CMS_URL=https://cms.example.test bun run perf:public-read:remote -- --path /api/tenants/acme/public/posts/launch',
      measuredAt: '2026-06-09T00:00:00.000Z',
      p95Ms: 180,
      proof: 'deployed',
    })
  })

  it('parses local defaults and explicit remote args', () => {
    expect(parsePublicReadPerformanceOptions([], { EDGE_CMS_PUBLIC_READ_PATH: '/api/public/posts' })).toEqual({
      mode: 'local',
      baseURL: 'http://127.0.0.1:8787',
      path: '/api/public/posts',
      samples: 20,
      warmup: 3,
    })

    expect(
      parsePublicReadPerformanceOptions(
        [
          '--mode',
          'remote',
          '--base-url=https://cms.example.test',
          '--path',
          '/api/public/posts',
          '--samples=5',
          '--warmup=1',
        ],
        {}
      )
    ).toEqual({
      mode: 'remote',
      baseURL: 'https://cms.example.test',
      path: '/api/public/posts',
      samples: 5,
      warmup: 1,
    })
  })

  it('builds a stable benchmark URL', () => {
    expect(buildBenchmarkURL('https://cms.example.test/', '/api/public/posts?locale=en')).toBe(
      'https://cms.example.test/api/public/posts?locale=en'
    )
  })
})
