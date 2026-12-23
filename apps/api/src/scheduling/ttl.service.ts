import { and, eq, gt, sql } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { entries } from '@/database/schema/entries.schema'

interface TransitionRow {
  publishAt: string | null
  unpublishAt: string | null
}

interface AggregateRow {
  nearestPublish: string | null
  nearestUnpublish: string | null
}

function buildProbeQuery(db: Database, collectionId: string, now: string): { limit?: unknown } {
  return db
    .select({ nearest: sql<string | null>`min(${entries.publishAt})` })
    .from(entries)
    .where(
      and(
        eq(entries.collectionId, collectionId),
        sql`${entries.publishAt} IS NOT NULL`,
        gt(entries.publishAt, now)
      )
    ) as unknown as { limit?: unknown }
}

async function getNearestTransitionSeconds(
  db: Database,
  collectionId: string
): Promise<number | null> {
  const now = new Date().toISOString()
  const probe = buildProbeQuery(db, collectionId, now)
  if (typeof probe.limit !== 'function') {
    return nearestTransitionSecondsFromRows(db, collectionId)
  }
  return nearestTransitionSecondsFromAggregate(db, collectionId, now)
}

async function nearestTransitionSecondsFromAggregate(
  db: Database,
  collectionId: string,
  now: string
): Promise<number | null> {
  const query = db
    .select({
      nearestPublish: sql<string | null>`min(${entries.publishAt})`,
      nearestUnpublish: sql<string | null>`min(${entries.unpublishAt})`,
    })
    .from(entries)
    .where(
      and(
        eq(entries.collectionId, collectionId),
        sql`(${entries.publishAt} IS NOT NULL AND ${entries.publishAt} > ${now}) OR (${entries.unpublishAt} IS NOT NULL AND ${entries.unpublishAt} > ${now})`
      )
    ) as unknown as { limit: (n: number) => Promise<AggregateRow[]> }

  const rows = await query.limit(1)
  const future = keepFutureTimestamps(
    [rows[0]?.nearestPublish, rows[0]?.nearestUnpublish],
    now
  )
  if (future.length === 0) return null
  // PE-262: nearest by epoch — mixed ISO offsets sort wrong as strings.
  const nowMs = Date.now()
  let nearest: string | null = null
  let nearestMs = Number.POSITIVE_INFINITY
  for (const v of future) {
    const ms = new Date(v).getTime()
    if (Number.isFinite(ms) && ms > nowMs && ms < nearestMs) {
      nearestMs = ms
      nearest = v
    }
  }
  return nearest ? secondsUntilTimestamp(nearest) : null
}

async function nearestTransitionSecondsFromRows(
  db: Database,
  collectionId: string
): Promise<number | null> {
  const rows = (await db
    .select({ publishAt: entries.publishAt, unpublishAt: entries.unpublishAt })
    .from(entries)
    .where(eq(entries.collectionId, collectionId))) as unknown as TransitionRow[]

  const nowMs = Date.now()
  const nearestMs = earliestFutureMs(rows, nowMs)
  if (nearestMs === null) return null
  return Math.floor((nearestMs - nowMs) / 1000)
}

function keepFutureTimestamps(
  values: Array<string | null | undefined>,
  now: string
): string[] {
  const nowMs = new Date(now).getTime()
  return values
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
    .filter((value) => {
      const ms = new Date(value).getTime()
      return Number.isFinite(ms) && ms > nowMs
    })
}

function secondsUntilTimestamp(timestamp: string): number {
  const transitionTime = new Date(timestamp).getTime()
  return Math.floor((transitionTime - Date.now()) / 1000)
}

function earliestFutureMs(rows: TransitionRow[], nowMs: number): number | null {
  let nearestMs: number | null = null
  for (const row of rows) {
    nearestMs = smallerMs(nearestMs, earliestRowFutureMs(row, nowMs))
  }
  return nearestMs
}

function earliestRowFutureMs(row: TransitionRow, nowMs: number): number | null {
  return smallerMs(futureMs(row.publishAt, nowMs), futureMs(row.unpublishAt, nowMs))
}

function futureMs(value: unknown, nowMs: number): number | null {
  if (typeof value !== 'string' || value.length === 0) return null
  const ms = new Date(value).getTime()
  if (Number.isNaN(ms) || ms <= nowMs) return null
  return ms
}

function smallerMs(left: number | null, right: number | null): number | null {
  if (left === null) return right
  if (right === null) return left
  return left < right ? left : right
}

export function computeBoundedTTL(
  secondsUntilTransition: number | null,
  defaultTTL: number,
  minTTL = 60,
  maxTTL = 3600,
  hardMinTTL = 5
): number {
  // R8 P2 (MAIN/SAAS parity): non-finite scan results must never propagate
  // NaN into a KV TTL, and imminent transitions are honored below the
  // anti-thrash floor (never below the 5s hard minimum) instead of
  // serving the scheduled publish stale for a flat 60s.
  if (secondsUntilTransition === null || !Number.isFinite(secondsUntilTransition)) {
    return Math.min(defaultTTL, maxTTL)
  }
  const effectiveMin = secondsUntilTransition < minTTL ? hardMinTTL : minTTL
  const computedTTL = Math.min(defaultTTL, secondsUntilTransition)
  return Math.max(effectiveMin, Math.min(computedTTL, maxTTL))
}

export async function computeDynamicTTL(
  db: Database,
  collectionId: string,
  defaultTTL: number
): Promise<number> {
  const seconds = await getNearestTransitionSeconds(db, collectionId)
  return computeBoundedTTL(seconds, defaultTTL)
}
