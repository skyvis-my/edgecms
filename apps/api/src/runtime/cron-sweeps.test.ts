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
    expect(sweepsForCron('0 3 * * *')).toEqual({ sweeps: ['retention_prune'], known: true })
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