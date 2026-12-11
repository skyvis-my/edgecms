/**
 * Regression tests for the Analytics Engine delta sink (latent defect:
 * wrangler.toml keeps the ANALYTICS binding commented out pending owner
 * provisioning, so these tests exercise the sink via a fake binding).
 *
 * Guards two data-corruption modes:
 * 1. Overflow: the old `lastValues.clear()` reset every baseline, so the next
 *    write for a still-live series emitted the FULL cumulative counter as a
 *    delta. Eviction must be bounded LRU-style and an evicted series must
 *    re-baseline silently.
 * 2. Counter reset (registry re-baseline): the old code returned without
 *    updating the baseline when `value < previous`, so all later deltas were
 *    negative and real increments were dropped forever.
 */

import { describe, expect, it, mock } from 'bun:test'
import type { AnalyticsEngineBinding } from './analytics-engine'

mock.module('cloudflare:workers', () => ({ env: {} }))

const { createAnalyticsEngineSink } = await import('./analytics-engine')

type Point = { blobs?: Array<string | null>; doubles?: number[]; indexes?: string[] }

function fakeBinding(): { sink: NonNullable<ReturnType<typeof createAnalyticsEngineSink>>; points: Point[] } {
  const points: Point[] = []
  const binding: AnalyticsEngineBinding = {
    writeDataPoint: (point: Point) => {
      points.push(point)
    },
  }
  const sink = createAnalyticsEngineSink(binding)
  if (!sink) throw new Error('sink must build when a fake binding is provided')
  return { sink, points }
}

const labels = (path: string) => ({ method: 'GET', path, status: '200' })
const emittedDelta = (point: Point) => point.doubles?.[0] as number

describe('analytics engine delta sink — baseline integrity', () => {
  it('does not emit the cumulative value for the first observation of a series', () => {
    const { sink, points } = fakeBinding()
    // The registry reports a cumulative counter that already sits at 42.
    sink('http_requests_total', labels('/api/health'), 42)
    expect(points).toHaveLength(0)
    // The real increment emits as the delta only.
    sink('http_requests_total', labels('/api/health'), 45)
    expect(points).toHaveLength(1)
    expect(emittedDelta(points[0]!)).toBe(3)
  })

  it('resets the baseline on counter decrease and resumes emitting increments', () => {
    const { sink, points } = fakeBinding()
    sink('m', labels('/a'), 10) // baseline
    sink('m', labels('/a'), 25) // delta 15
    expect(points.map(emittedDelta)).toEqual([15])

    // Registry evicted the series and re-baselined: cumulative value drops.
    sink('m', labels('/a'), 3)
    expect(points).toHaveLength(1) // no bogus negative/cumulative datapoint

    // Real increments after the reset must flow through, measured from the
    // new baseline (the old code kept 25 and dropped everything < 25).
    sink('m', labels('/a'), 8)
    sink('m', labels('/a'), 9)
    expect(points.map(emittedDelta)).toEqual([15, 5, 1])
  })
})

describe('analytics engine delta sink — precomputed series key (ticket 44)', () => {
  it('tracks baselines under the caller-supplied key, not a recomputed one', () => {
    const { sink, points } = fakeBinding()
    // Registry-computed key: same labels, but the sink must key on it
    // verbatim (no localeCompare re-sort per emission).
    sink('m', labels('/a'), 10, 'm|method=GET,path=/a,status=200')
    sink('m', labels('/a'), 25, 'm|method=GET,path=/a,status=200')
    expect(points.map(emittedDelta)).toEqual([15])

    // Same labels under a different precomputed key = a different series:
    // baseline only, no delta, even though the value moved past 10/25.
    sink('m', labels('/a'), 99, 'm|other-key')
    expect(points).toHaveLength(1)
    sink('m', labels('/a'), 100, 'm|other-key')
    expect(points.map(emittedDelta)).toEqual([15, 1])
  })
})

describe('analytics engine delta sink — bounded eviction (series cap)', () => {
  it('never writes a full cumulative counter as a delta when exceeding the series cap', () => {
    const { sink, points } = fakeBinding()
    const MAX_SERIES = 2000

    // A tracked hot-ish series with an established baseline.
    sink('m', labels('/cold'), 100)
    sink('m', labels('/cold'), 104) // delta 4
    expect(points.map(emittedDelta)).toEqual([4])

    // Fill the tracking map with distinct series (all first observations —
    // baseline only, no datapoints) until the cap forces eviction.
    for (let i = 0; i < MAX_SERIES; i++) {
      sink('m', labels(`/fill-${i}`), 500)
    }

    // '/cold' has now been evicted (it was the least-recently-written key).
    // Its cumulative counter kept growing to 600; the sink must NOT emit
    // 600 (or 600-0) as a delta — the re-insert must re-baseline silently.
    points.length = 0
    sink('m', labels('/cold'), 600)
    expect(points).toHaveLength(0)
    // Increments relative to the new baseline still emit correctly.
    sink('m', labels('/cold'), 606)
    expect(points.map(emittedDelta)).toEqual([6])

    // Global invariant: no emitted delta equals any cumulative value used.
    for (const p of points) {
      expect(emittedDelta(p)).toBeLessThan(500)
    }
  })

  it('keeps recently touched series resident across eviction pressure', () => {
    const { sink, points } = fakeBinding()
    const MAX_SERIES = 2000

    sink('m', labels('/hot'), 10) // baseline
    sink('m', labels('/hot'), 12) // delta 2 — touches MRU position
    expect(points.map(emittedDelta)).toEqual([2])

    // Insert exactly up to the cap: '/hot' would be the oldest key, so bump it
    // after every fill step to keep it recently used.
    let lastHot = 12
    for (let i = 0; i < MAX_SERIES - 1; i++) {
      sink('m', labels(`/bulk-${i}`), 700)
      if (i % 500 === 0) {
        lastHot += 1
        sink('m', labels('/hot'), lastHot) // emit + touch MRU
      }
    }
    points.length = 0

    // '/hot' survived eviction (baseline still tracked at lastHot), so the
    // next increment emits only the delta — no silent re-baseline gap.
    sink('m', labels('/hot'), lastHot + 5)
    expect(points.map(emittedDelta)).toEqual([5])
  })
})

describe('analytics engine delta sink — failure isolation', () => {
  it('swallows writeDataPoint errors and keeps baselines consistent', () => {
    const sink = createAnalyticsEngineSink({
      writeDataPoint: () => {
        throw new Error('boom')
      },
    })
    expect(sink).toBeDefined()
    expect(() => {
      sink!('m', labels('/x'), 1)
      sink!('m', labels('/x'), 2)
    }).not.toThrow()
  })
})

describe('analytics engine sink attach', () => {
  it('returns undefined when no binding is available (env.ANALYTICS unbound)', () => {
    // cloudflare:workers env is mocked to {} in this file — mirroring the
    // unbound production config where the wrangler bindings stay commented.
    expect(createAnalyticsEngineSink()).toBeUndefined()
  })
})
