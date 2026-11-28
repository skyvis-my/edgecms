import { and, eq, gt, sql } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { entries } from '@/database/schema/entries.schema'


async function getNearestTransitionSeconds(
  db: Database,
  collectionId: string
): Promise<number | null> {
  const now = new Date().toISOString()

  const probe = db
    .select({ nearest: sql<string | null>`min(${entries.publishAt})` })
    .from(entries)
    .where(
      and(
        eq(entries.collectionId, collectionId),
        sql`${entries.publishAt} IS NOT NULL`,
        gt(entries.publishAt, now)
      )
    ) as unknown as { limit?: unknown }
  if (typeof probe.limit === 'function') {
    const rows = await (
      db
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
        ) as unknown as { limit: (n: number) => Promise<Array<{ nearestPublish: string | null; nearestUnpublish: string | null }>> }
    ).limit(1)

    const candidates = [rows[0]?.nearestPublish, rows[0]?.nearestUnpublish].filter(
      (v): v is string => typeof v === 'string' && v.length > 0
    )
    const future = candidates.filter((v) => v > now)
    if (future.length === 0) return null
    const nearestTransition = future.sort()[0] as string

    const transitionTime = new Date(nearestTransition).getTime()
    return Math.floor((transitionTime - Date.now()) / 1000)
  }

  const rows = (await db
    .select({ publishAt: entries.publishAt, unpublishAt: entries.unpublishAt })
    .from(entries)
    .where(eq(entries.collectionId, collectionId))) as unknown as Array<{
    publishAt: string | null
    unpublishAt: string | null
  }>
  const nowMs = Date.now()
  let nearestMs: number | null = null
  for (const row of rows) {
    for (const value of [row.publishAt, row.unpublishAt]) {
      if (typeof value !== 'string' || value.length === 0) continue
      const ms = new Date(value).getTime()
      if (Number.isNaN(ms) || ms <= nowMs) continue
      if (nearestMs === null || ms < nearestMs) nearestMs = ms
    }
  }
  if (nearestMs === null) return null
  return Math.floor((nearestMs - nowMs) / 1000)
}

function computeBoundedTTL(
  secondsUntilTransition: number | null,
  defaultTTL: number,
  minTTL = 60,
  maxTTL = 3600
): number {
  if (secondsUntilTransition === null) {
    return Math.min(defaultTTL, maxTTL)
  }
  const computedTTL = Math.min(defaultTTL, secondsUntilTransition)
  return Math.max(minTTL, Math.min(computedTTL, maxTTL))
}

export async function computeDynamicTTL(
  db: Database,
  collectionId: string,
  defaultTTL: number
): Promise<number> {
  const seconds = await getNearestTransitionSeconds(db, collectionId)
  return computeBoundedTTL(seconds, defaultTTL)
}

