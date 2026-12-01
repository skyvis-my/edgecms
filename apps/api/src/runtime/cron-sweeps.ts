/**
 * Cron → recovery-sweep dispatch plan.
 *
 * Keep in sync with [env.staging.triggers] / [env.production.triggers] in
 * wrangler.toml (cron-sweeps.test.ts asserts the wrangler side matches).
 * Cadences:
 * - every 5 min: schedule intents + webhook outbox (latency-sensitive recovery)
 * - every 15 min: soft-deleted asset GC + expired AI import source purge (both are
 *   storage reclamation over the same R2 bucket, and the cadence matches an upload burst)
 * - every 30 min: stale cache-tag sweep + light retention prune
 * - daily 03:07: retention prune, drained to convergence inside an explicit budget.
 *   Deliberately offset from the minute-0 marks: the 5/15/30-minute step crons all fire
 *   at 03:00, and concurrent invocations competing for D1 connections make the 20s drain
 *   budget of the heaviest sweep (retention_prune) the one most likely to be cut off
 *   mid-drain. cron-sweeps.test.ts pins the no-coincidence invariant.
 *
 * An unrecognized cron falls back to ALL sweeps so a misconfigured or legacy
 * single-cron trigger still recovers everything (logged by the caller).
 *
 * RETENTION BUDGETS (round-2 Finding 3, High). The prune helpers in
 * webhooks/outbox.repository.ts and webhooks/dead-letter.repository.ts clamp `limit` to 1000 rows
 * per call, so one daily call could only ever remove 500 + 500 rows per DAY. Any tenant producing
 * more than that grew webhook_outbox and dead_deliveries forever while the cron logged
 * `cron_sweep_ok`. `retention_prune` now loops the bounded delete until it returns 0 rows or the
 * budget runs out (see drainRetentionPrune in main.ts), and `retention_prune_light` adds a cheap
 * intra-day pass so a backlog never waits up to 24h for its first attempt.
 */
export const SWEEP_NAMES = [
  'schedule_intents',
  'webhook_outbox',
  'asset_gc',
  'ai_import_purge',
  'cache_tags',
  'retention_prune_light',
  'retention_prune',
] as const

export type SweepName = (typeof SWEEP_NAMES)[number]

export const CRON_SWEEPS: Readonly<Record<string, readonly SweepName[]>> = {
  '*/5 * * * *': ['schedule_intents', 'webhook_outbox'],
  '*/15 * * * *': ['asset_gc', 'ai_import_purge'],
  '*/30 * * * *': ['cache_tags', 'retention_prune_light'],
  '7 3 * * *': ['retention_prune'],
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

/** Single-pass, unlooped intra-day prune. 48 runs/day x 1000 rows/table is ample headroom. */
export const RETENTION_PRUNE_LIGHT = {
  olderThanDays: 30,
  pruneLimit: 1000,
  relayLimit: 0,
} as const

export function sweepsForCron(cron: string): { sweeps: readonly SweepName[]; known: boolean } {
  const sweeps = CRON_SWEEPS[cron]
  if (sweeps) return { sweeps, known: true }
  return { sweeps: SWEEP_NAMES, known: false }
}