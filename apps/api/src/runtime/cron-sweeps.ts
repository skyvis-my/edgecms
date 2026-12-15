/**
 * Cron → recovery-sweep dispatch plan.
 *
 * Keep in sync with [env.staging.triggers] / [env.production.triggers] in
 * wrangler.toml (cron-sweeps.test.ts asserts the wrangler side matches).
 *
 * Exactly ONE trigger (every five minutes) runs every sweep that needs recovery latency:
 * schedule intents + webhook outbox relay (latency-sensitive), soft-deleted
 * asset GC, expired AI import purge, and RAG reindex (storage/search
 * housekeeping; a 15-minute cadence bought nothing over 5-minute dispatch —
 * each sweep is internally bounded, so tick frequency only changes how soon
 * its next bounded pass starts). Fewer triggers also means fewer deploy-time
 * moving parts to keep in sync across wrangler.toml and cloudflare.config.ts.
 *
 * (The former 30-minute trigger was deleted: cache-tag legacy scan rescans
 * survivors forever and the light prune re-ran 30-day-window deletes 48x/day
 * against a nightly drain that already converges.)
 *
 * The two daily sweeps (retention prune + stale cache-tag sweep) run only
 * inside DAILY_SWEEP_HOUR_UTC, gated on the invocation's scheduledTime. The
 * one-hour window gives twelve 5-minute slots per night; the prune drains to
 * convergence on the first slot and later slots find little left, so a
 * delayed or dropped slot still lands the nightly drain. Deliberately offset
 * from 00:00 UTC: minute-0 step crons cluster at the top of the hour across
 * the fleet, and competing invocations make the 20s drain budget of the
 * heaviest sweep (retention_prune) the one most likely to be cut off
 * mid-drain.
 *
 * An unrecognized cron falls back to ALL sweeps so a misconfigured or legacy
 * single-cron trigger still recovers everything (logged by the caller).
 *
 * RETENTION BUDGETS (round-2 Finding 3, High). The prune helpers in
 * webhooks/outbox.repository.ts and webhooks/dead-letter.repository.ts clamp `limit` to 1000 rows
 * per call, so one daily call could only ever remove 500 + 500 rows per DAY. Any tenant producing
 * more than that grew webhook_outbox and dead_deliveries forever while the cron logged
 * `cron_sweep_ok`. `retention_prune` now loops the bounded delete until it returns 0 rows or the
 * budget runs out (see drainRetentionPrune in main.ts). Backlog beyond one nightly
 * drain surfaces via `cron_retention_prune_incomplete` rather than a second trigger.
 */
export const SWEEP_NAMES = [
  'schedule_intents',
  'webhook_outbox',
  'asset_gc',
  'ai_import_purge',
  'rag_reindex',
  'cache_tags',
  'retention_prune',
] as const

export type SweepName = (typeof SWEEP_NAMES)[number]

export const CRON_SWEEPS: Readonly<Record<string, readonly SweepName[]>> = {
  '*/5 * * * *': [
    'schedule_intents',
    'webhook_outbox',
    'asset_gc',
    'ai_import_purge',
    'rag_reindex',
    'cache_tags',
    'retention_prune',
  ],
}

/** Sweeps that run only inside the daily window (see header). */
export const DAILY_SWEEPS: readonly SweepName[] = ['cache_tags', 'retention_prune']

/** UTC hour whose 5-minute slots carry the daily sweeps (03:00–03:55). */
export const DAILY_SWEEP_HOUR_UTC = 3

/**
 * Whether an invocation scheduled at `scheduledTime` (epoch ms or Date, as
 * carried by ScheduledController) falls in the daily window. An absent time
 * is outside the window: callers without a real scheduledTime (unit-test
 * controller doubles) must not accidentally run the nightly drain.
 */
export function isDailySweepWindow(scheduledTime?: number | Date): boolean {
  if (scheduledTime === undefined) return false
  const date = scheduledTime instanceof Date ? scheduledTime : new Date(scheduledTime)
  return date.getUTCHours() === DAILY_SWEEP_HOUR_UTC
}

/**
 * Drain budget for the daily retention sweep, sized against Cloudflare Worker and D1 limits.
 * Each pass issues 4 D1 statements for the two bounded prunes (select + DELETE..RETURNING each),
 * plus the claim statements on the first pass only: `relayLimit` drops to 0 afterwards so draining
 * never multiplies queue.send subrequests — the five-minute cron owns relaying.
 * - 20 passes x 1000 rows = 20,000 rows per table per day (the old ceiling, times 40).
 * - ~80 D1 statements worst case, far inside the per-invocation statement budget.
 * - deadlineMs is a hard stop independent of maxPasses: D1 latency is variable and the loop must
 *   finish before the Worker invocation is killed, or the sweep reports nothing at all.
 */
export const RETENTION_PRUNE_BUDGET = {
  olderThanDays: 30,
  pruneLimit: 1000,
  maxPasses: 20,
  deadlineMs: 20_000,
  relayLimit: 50,
} as const

export function sweepsForCron(
  cron: string,
  scheduledTime?: number | Date
): { sweeps: readonly SweepName[]; known: boolean } {
  if (CRON_SWEEPS[cron]) {
    const daily = isDailySweepWindow(scheduledTime)
    return {
      sweeps: SWEEP_NAMES.filter((name) => daily || !DAILY_SWEEPS.includes(name)),
      known: true,
    }
  }
  return { sweeps: SWEEP_NAMES, known: false }
}