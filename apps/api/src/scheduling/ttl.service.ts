import { and, eq, gt, or, sql } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { entries } from '@/database/schema/entries.schema'

/**
 * TTL Service — Computes dynamic cache TTL based on upcoming publish/unpublish transitions.
 *
 * This service queries the entries table for the nearest future transition (publish_at or unpublish_at)
 * for a given collection, then computes a cache TTL that ensures the cache expires before the transition.
 *
 * Benefits:
 * - Cache stays fresh during stable periods (no upcoming transitions)
 * - Cache automatically expires just before content changes (scheduled publish/unpublish)
 * - Prevents stale content from being served after scheduled transitions
 *
 * TTL bounds:
 * - Minimum: 60 seconds (avoid cache thrashing)
 * - Maximum: 3600 seconds (1 hour)
 */

/**
 * Compute dynamic cache TTL based on the nearest upcoming transition for a collection.
 *
 * Algorithm:
 * 1. Query entries table for entries in the given collection
 * 2. Find the nearest future publish_at or unpublish_at timestamp
 * 3. Calculate seconds until that transition
 * 4. Return min(defaultTTL, seconds_until_transition), capped between 60s and 3600s
 * 5. If no pending transitions, return defaultTTL (capped at 3600s)
 *
 * @param db - Drizzle database instance
 * @param collectionId - Collection ID to check for pending transitions
 * @param defaultTTL - Default TTL in seconds (used when no transitions are pending)
 * @returns Computed TTL in seconds, bounded between 60 and 3600
 */
/**
 * Get seconds until the nearest upcoming scheduled transition for a collection.
 * Returns null if no upcoming transitions exist.
 */
export async function getNearestTransitionSeconds(
  db: Database,
  collectionId: string
): Promise<number | null> {
  const now = new Date().toISOString()

  const scheduledEntries = await db
    .select({
      publishAt: entries.publishAt,
      unpublishAt: entries.unpublishAt,
    })
    .from(entries)
    .where(
      and(
        eq(entries.collectionId, collectionId),
        or(
          and(sql`${entries.publishAt} IS NOT NULL`, gt(entries.publishAt, now)),
          and(sql`${entries.unpublishAt} IS NOT NULL`, gt(entries.unpublishAt, now))
        )
      )
    )

  let nearestTransition: string | null = null

  for (const entry of scheduledEntries) {
    if (entry.publishAt && entry.publishAt > now) {
      if (!nearestTransition || entry.publishAt < nearestTransition) {
        nearestTransition = entry.publishAt
      }
    }

    if (entry.unpublishAt && entry.unpublishAt > now) {
      if (!nearestTransition || entry.unpublishAt < nearestTransition) {
        nearestTransition = entry.unpublishAt
      }
    }
  }

  if (!nearestTransition) {
    return null
  }

  const transitionTime = new Date(nearestTransition).getTime()
  return Math.floor((transitionTime - Date.now()) / 1000)
}

/**
 * Bounds a dynamic TTL given seconds until transition and target default TTL.
 */
export function computeBoundedTTL(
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

