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
import { CRON_SWEEPS, SWEEP_NAMES, sweepsForCron } from './cron-sweeps'

describe('sweepsForCron', () => {
  it('dispatches the 5-minute cron to schedule intents + webhook outbox only', () => {
    expect(sweepsForCron('*/5 * * * *')).toEqual({
      sweeps: ['schedule_intents', 'webhook_outbox'],
      known: true,
    })
  })

  it('dispatches the 15-minute cron to asset GC only', () => {
    expect(sweepsForCron('*/15 * * * *')).toEqual({ sweeps: ['asset_gc'], known: true })
  })

  it('dispatches the 30-minute cron to cache tags only', () => {
    expect(sweepsForCron('*/30 * * * *')).toEqual({ sweeps: ['cache_tags'], known: true })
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