import { expect, it } from 'bun:test'
import { checkWorkerCpu } from './check-worker-cpu'

function fixture(cpuTime: number) {
  return {
    version: 'candidate', requests: 2,
    windows: [{
      name: 'warm', requests: 2,
      worker: [{
        dimensions: { scriptVersion: 'candidate', status: 'success' },
        sum: { requests: 2, errors: 0 },
        max: { cpuTime },
        quantiles: { cpuTimeP95: 500 },
      }],
    }],
  }
}

it('uses the maximum in microseconds and fails at exactly ten milliseconds even with a low p95', () => {
  expect(checkWorkerCpu(fixture(9999))).toEqual([])
  expect(checkWorkerCpu(fixture(10000))).toEqual(['warm reached 10.000 ms CPU'])
  expect(checkWorkerCpu(fixture(110441))).toEqual(['warm reached 110.441 ms CPU'])
})

it('rejects incomplete counts, failed invocations, invalid readings and mixed versions', () => {
  for (const value of [NaN, -1, Infinity]) expect(checkWorkerCpu(fixture(value))).not.toEqual([])
  const sample = fixture(300)
  const group = sample.windows[0]!.worker[0]!
  group.sum.requests = 1
  expect(checkWorkerCpu(sample)).not.toEqual([])
  group.sum.requests = 2
  group.dimensions.scriptVersion = 'old'
  expect(checkWorkerCpu(sample)).not.toEqual([])
  group.dimensions.scriptVersion = 'candidate'
  group.sum.errors = 1
  expect(checkWorkerCpu(sample)).not.toEqual([])
  expect(checkWorkerCpu({ ...fixture(400), windows: [] })).not.toEqual([])
  expect(checkWorkerCpu({ ...fixture(400), requests: 12 })).not.toEqual([])
})
