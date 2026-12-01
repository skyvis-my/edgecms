/**
 * Per-sweep cron dispatch regression (round-1 runtime gates fix #2).
 * Hypotheses:
 * - H1: each configured cron runs ONLY its own sweeps (no all-sweeps fan-out
 *   on every trigger, which multiplied D1/R2/KV work 4x per 5 minutes).
 * - H2: an unknown/legacy cron still runs every sweep (recovery must not
 *   silently no-op) and is flagged as unknown for logging.
 * - H3: wrangler.toml staging/production triggers stay in sync with the plan.
 */
import { describe, expect, it } from 'bun:test'
import {
  CRON_SWEEPS,
  RETENTION_PRUNE_BUDGET,
  RETENTION_PRUNE_LIGHT,
  SWEEP_NAMES,
  sweepsForCron,
} from './cron-sweeps'

describe('sweepsForCron', () => {
  it('dispatches the 5-minute cron to schedule intents + webhook outbox only', () => {
    expect(sweepsForCron('*/5 * * * *')).toEqual({
      sweeps: ['schedule_intents', 'webhook_outbox'],
      known: true,
    })
  })

  it('dispatches the 15-minute cron to asset GC plus the expired import source purge', () => {
    expect(sweepsForCron('*/15 * * * *')).toEqual({
      sweeps: ['asset_gc', 'ai_import_purge'],
      known: true,
    })
  })

  it('dispatches the 30-minute cron to cache tags plus the light retention prune', () => {
    expect(sweepsForCron('*/30 * * * *')).toEqual({
      sweeps: ['cache_tags', 'retention_prune_light'],
      known: true,
    })
  })

  it('dispatches the daily retention cron to the webhook/outbox prune only', () => {
    expect(sweepsForCron('7 3 * * *')).toEqual({ sweeps: ['retention_prune'], known: true })
  })

  it('falls back to ALL sweeps for an unknown cron and flags it', () => {
    const result = sweepsForCron('0 2 * * *')
    expect(result.known).toBe(false)
    expect([...result.sweeps]).toEqual([...SWEEP_NAMES])
  })

  it('covers every sweep exactly once across the plan', () => {
    const planned = Object.values(CRON_SWEEPS).flat()
    expect([...planned].sort()).toEqual([...SWEEP_NAMES].sort())
  })
})

// R9-M4 regression: the step crons */5, */15 and */30 all fire at the top of 03:00 UTC.
// The daily retention prune runs a 20s drain loop (RETENTION_PRUNE_BUDGET.deadlineMs), so
// sharing a minute inside that window with the step sweeps — Worker invocations competing
// for D1 connections — is exactly when it is most likely to hit its deadline and report an
// inconclusive drain. The schedule was moved to 03:07. This invariant is computed from the
// CRON_SWEEPS keys themselves: no punctual schedule (fixed minute AND fixed hour) may share
// a firing minute inside 03:00–03:14 with any other schedule. Step-vs-step overlap at the
// window edges is the pre-existing, deliberate cadence design and stays tolerated. The test
// therefore passes for any future non-coincident minute and fails the moment a punctual
// schedule is moved back onto a minute another schedule already fires (e.g. 0 3 * * *).
describe('03:00–03:14 coincidence window', () => {
  const WINDOW_START = 0
  const WINDOW_END = 14
  const WINDOW_HOUR = 3

  // Deterministic expansion for the simple field grammar CRON_SWEEPS actually uses:
  // `*`, a step field (star, slash, N), or a plain number. Any other shape fails
  // loudly rather than being silently skipped (a vacuous pass is worse than no invariant).
  function fieldMatches(field: string, value: number): boolean {
    expect(field).toMatch(/^(\*(\/\d+)?|\d+)$/)
    if (field === '*') return true
    const step = /^\*\/(\d+)$/.exec(field)
    if (step) return value % Number(step[1]) === 0
    return value === Number(field)
  }

  it('no punctual schedule shares a firing minute with another schedule in the window', () => {
    const fired = new Map<number, string[]>()
    const punctual = new Set<string>()
    for (const cron of Object.keys(CRON_SWEEPS)) {
      const fields = cron.trim().split(/\s+/)
      expect(fields.length).toBe(5)
      const [minuteField = '*', hourField = '*'] = fields
      if (!fieldMatches(hourField, WINDOW_HOUR)) continue
      if (/^\d+$/.test(minuteField) && /^\d+$/.test(hourField)) punctual.add(cron)
      for (let minute = WINDOW_START; minute <= WINDOW_END; minute++) {
        if (!fieldMatches(minuteField, minute)) continue
        fired.set(minute, [...(fired.get(minute) ?? []), cron])
      }
    }
    const collisions = [...fired.entries()]
      .filter(([minute, crons]) => crons.some((c) => punctual.has(c)) && crons.length > 1)
      .map(
        ([minute, crons]) =>
          `03:${String(minute).padStart(2, '0')} claimed by ${crons.join(' + ')} (punctual schedule coincides)`
      )
    expect(collisions).toEqual([])
  })
})

/**
 * Round-2 Finding 3 (High): the daily prune used to remove at most 500 webhook_outbox +
 * 500 dead_deliveries rows per DAY because outbox.repository.ts clamps `limit` to 1000 and the
 * sweep called it once. These assert the dispatch plan now carries a drain budget with a real
 * ceiling instead of a single bounded call.
 */
describe('retention prune budgets', () => {
  const OUTBOX_ROW_CAP = 1000 // outbox.repository.ts pruneSent Math.min(1000, ...)

  it('daily budget drains to convergence with an explicit iteration and time ceiling', () => {
    expect(RETENTION_PRUNE_BUDGET.maxPasses).toBeGreaterThan(1)
    expect(RETENTION_PRUNE_BUDGET.deadlineMs).toBeGreaterThan(0)
    expect(RETENTION_PRUNE_BUDGET.pruneLimit).toBeLessThanOrEqual(OUTBOX_ROW_CAP)
    expect(RETENTION_PRUNE_BUDGET.relayLimit).toBeGreaterThan(0)
    // 40x the old 500-rows-per-day ceiling, and reachable inside the clamp.
    expect(RETENTION_PRUNE_BUDGET.maxPasses * RETENTION_PRUNE_BUDGET.pruneLimit).toBe(20_000)
  })

  it('intra-day prune is a single unlooped pass that does not relay', () => {
    expect(RETENTION_PRUNE_LIGHT.relayLimit).toBe(0)
    expect(RETENTION_PRUNE_LIGHT.pruneLimit).toBeLessThanOrEqual(OUTBOX_ROW_CAP)
    expect(RETENTION_PRUNE_LIGHT.olderThanDays).toBe(RETENTION_PRUNE_BUDGET.olderThanDays)
  })

  it('combined cadence keeps more than the old 500 rows/day per table', () => {
    const daily = RETENTION_PRUNE_BUDGET.maxPasses * RETENTION_PRUNE_BUDGET.pruneLimit
    // */30 => 48 runs/day.
    const light = 48 * RETENTION_PRUNE_LIGHT.pruneLimit
    expect(daily + light).toBeGreaterThan(500)
  })
})

describe('wrangler trigger drift', () => {
  it('staging and production crons match the dispatch plan exactly', async () => {
    const toml = await Bun.file(new URL('../../wrangler.toml', import.meta.url)).text()
    const cronLists = [...toml.matchAll(/^crons = \[(.*)\]$/gm)].map((match) =>
      (match[1] ?? '')
        .split(',')
        .map((entry) => entry.trim().replace(/^"|"$/g, ''))
        .sort()
    )
    expect(cronLists.length).toBe(2)
    const expected = Object.keys(CRON_SWEEPS).sort()
    for (const crons of cronLists) {
      expect(crons).toEqual(expected)
    }
  })
})