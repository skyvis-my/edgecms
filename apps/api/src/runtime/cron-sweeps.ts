/**
 * Cron → recovery-sweep dispatch plan.
 *
 * Keep in sync with [env.staging.triggers] / [env.production.triggers] in
 * wrangler.toml (cron-sweeps.test.ts asserts the wrangler side matches).
 * Cadences:
 * - every 5 min: schedule intents + webhook outbox (latency-sensitive recovery)
 * - every 15 min: soft-deleted asset GC
 * - every 30 min: stale cache-tag sweep
 * - daily 03:00: bounded retention prune of delivered/failed webhook rows
 *
 * An unrecognized cron falls back to ALL sweeps so a misconfigured or legacy
 * single-cron trigger still recovers everything (logged by the caller).
 */
export const SWEEP_NAMES = [
  'schedule_intents',
  'webhook_outbox',
  'asset_gc',
  'cache_tags',
  'retention_prune',
] as const

export type SweepName = (typeof SWEEP_NAMES)[number]

export const CRON_SWEEPS: Readonly<Record<string, readonly SweepName[]>> = {
  '*/5 * * * *': ['schedule_intents', 'webhook_outbox'],
  '*/15 * * * *': ['asset_gc'],
  '*/30 * * * *': ['cache_tags'],
  '0 3 * * *': ['retention_prune'],
}

export function sweepsForCron(cron: string): { sweeps: readonly SweepName[]; known: boolean } {
  const sweeps = CRON_SWEEPS[cron]
  if (sweeps) return { sweeps, known: true }
  return { sweeps: SWEEP_NAMES, known: false }
}