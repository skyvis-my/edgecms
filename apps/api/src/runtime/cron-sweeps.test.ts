/**
 * Per-sweep cron dispatch regression (round-1 runtime gates fix #2).
 * Hypotheses:
 * - H1: the single configured cron runs the frequent sweeps on every tick
 *   and the daily pair only inside the 03:00 UTC scheduledTime window (no
 *   all-sweeps fan-out on every tick, which multiplied D1/R2/KV work).
 * - H2: an unknown/legacy cron still runs every sweep (recovery must not
 *   silently no-op) and is flagged as unknown for logging.
 * - H3: wrangler.toml staging/production triggers stay in sync with the plan.
 */
import { describe, expect, it } from 'bun:test'
import {
  CRON_SWEEPS,
  DAILY_SWEEPS,
  RETENTION_PRUNE_BUDGET,
  SWEEP_NAMES,
  isDailySweepWindow,
  sweepsForCron,
} from './cron-sweeps'

const FREQUENT_SWEEPS = [
  'schedule_intents',
  'webhook_outbox',
  'asset_gc',
  'ai_import_purge',
  'rag_reindex',
] as const

describe('sweepsForCron', () => {
  it('dispatches the single 5-minute cron to the frequent sweeps outside the daily window', () => {
    expect(sweepsForCron('*/5 * * * *', Date.UTC(2026, 0, 1, 12, 0))).toEqual({
      sweeps: [...FREQUENT_SWEEPS],
      known: true,
    })
  })

  it('adds the daily sweeps inside the 03:00 UTC window', () => {
    expect(sweepsForCron('*/5 * * * *', Date.UTC(2026, 0, 1, 3, 30))).toEqual({
      sweeps: [...SWEEP_NAMES],
      known: true,
    })
  })

  it('without a scheduledTime the daily sweeps stay off (test doubles must not drain nightly)', () => {
    expect(sweepsForCron('*/5 * * * *')).toEqual({
      sweeps: [...FREQUENT_SWEEPS],
      known: true,
    })
  })

  it('treats the removed 15-minute and 30-minute triggers as unknown (legacy fallback)', () => {
    for (const legacy of ['*/15 * * * *', '*/30 * * * *', '7 3 * * *']) {
      const result = sweepsForCron(legacy, Date.UTC(2026, 0, 1, 12, 0))
      expect(result.known).toBe(false)
      expect([...result.sweeps]).toEqual([...SWEEP_NAMES])
    }
  })

  it('falls back to ALL sweeps for an unknown cron and flags it', () => {
    const result = sweepsForCron('0 2 * * *')
    expect(result.known).toBe(false)
    expect([...result.sweeps]).toEqual([...SWEEP_NAMES])
  })

  it('covers every sweep exactly once across the plan', () => {
    const planned = Object.values(CRON_SWEEPS).flat()
    expect([...planned].sort()).toEqual([...SWEEP_NAMES].sort())
    // The daily pair rides the same single trigger, gated by scheduledTime.
    expect(DAILY_SWEEPS).toEqual(['cache_tags', 'retention_prune'])
  })
})

describe('isDailySweepWindow', () => {
  it('covers exactly the 03:00-03:55 UTC slots', () => {
    expect(isDailySweepWindow(Date.UTC(2026, 0, 1, 2, 55))).toBe(false)
    expect(isDailySweepWindow(Date.UTC(2026, 0, 1, 3, 0))).toBe(true)
    expect(isDailySweepWindow(Date.UTC(2026, 0, 1, 3, 55))).toBe(true)
    expect(isDailySweepWindow(Date.UTC(2026, 0, 1, 4, 0))).toBe(false)
    expect(isDailySweepWindow(new Date(Date.UTC(2026, 0, 1, 3, 30)))).toBe(true)
    expect(isDailySweepWindow(undefined)).toBe(false)
  })
})

// R9-M4 regression (retired shape, invariant kept): the step crons */5, */15 and */30 all
// fired at the top of 03:00 UTC. The daily retention prune runs a 20s drain loop
// (RETENTION_PRUNE_BUDGET.deadlineMs), so sharing a minute inside that window with parallel
// invocations competing for D1 connections is exactly when it is most likely to hit its
// deadline and report an inconclusive drain. There is now ONE trigger, so no coincidence is
// possible by construction — but the invariant stays as a guard: if a second, punctual
// schedule is ever reintroduced, it must not land on a minute the step cron already fires
// inside 03:00–03:14. Computed from the CRON_SWEEPS keys themselves.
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

  it('nightly budget alone keeps more than the old 500 rows/day per table', () => {
    // The former intra-day light prune was deleted with the 30-minute trigger;
    // the nightly drain (20 passes x 1000) is the only retention pass.
    const daily = RETENTION_PRUNE_BUDGET.maxPasses * RETENTION_PRUNE_BUDGET.pruneLimit
    expect(daily).toBeGreaterThan(500)
    expect(SWEEP_NAMES).not.toContain('retention_prune_light')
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