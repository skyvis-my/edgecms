import { desc, eq, inArray } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { entryVersions } from '@/database/schema'
import { logger } from '@/observability/logger'
import { type EntryVersionRow, entriesRepository } from '@/entries/entries.repository'

type VersionMetadata = Pick<EntryVersionRow, 'id' | 'version' | 'createdAt'>

/**
 * Ids per DELETE statement. D1 binds one parameter per id, and the age policy can
 * mark an entry's whole history at once, so deletes are chunked. 100 matches
 * `entriesRepository.findByIds` and `append-only-retention.service.ts`.
 */
export const RETENTION_DELETE_BATCH_SIZE = 100
const DELETE_BATCH_SIZE = RETENTION_DELETE_BATCH_SIZE

/**
 * Rows retention must never delete.
 *
 * Fails CLOSED. The old guard was `allVersions.find(v => v.version === entry.version)`
 * followed by `v.id !== currentRow?.id`; when that lookup missed, the predicate was
 * true for EVERY row and the entry's whole history became prunable — silent,
 * permanent version loss. A miss is reachable because a D1 batch is not guaranteed
 * atomic (entries.service.ts concedes it): the entry update can be applied while the
 * snapshot insert is rejected, leaving `entry.version` ahead of every version row.
 *
 * So: protect the row matching `entry.version` when it exists, and when it does not,
 * protect the newest snapshot instead and log the anomaly so it is observable.
 */
function resolveProtectedIds(
  allVersions: VersionMetadata[],
  entryVersion: number,
  entryId: string
): Set<string> {
  const protectedIds = new Set<string>()
  const currentRow = allVersions.find((v) => v.version === entryVersion)
  if (currentRow) {
    protectedIds.add(currentRow.id)
    return protectedIds
  }

  const highest = allVersions.reduce<VersionMetadata | undefined>(
    (acc, v) => (!acc || v.version > acc.version ? v : acc),
    undefined
  )
  logger.warn('retention_current_version_row_missing', {
    entryId,
    entryVersion,
    highestVersion: highest?.version ?? null,
    versionRows: allVersions.length,
    reason: 'no entry_versions row matches entries.version; keeping the newest snapshot (fail closed)',
  })
  if (highest) protectedIds.add(highest.id)
  return protectedIds
}

async function loadVersionMetadataForRetention(
  db: Database,
  entryId: string
): Promise<VersionMetadata[]> {
  if (typeof (entriesRepository as { findVersionMetadata?: unknown }).findVersionMetadata === 'function') {
    return entriesRepository.findVersionMetadata(db, entryId)
  }
  if (typeof (db as unknown as { select?: unknown }).select === 'function') {
    return db
      .select({
        id: entryVersions.id,
        version: entryVersions.version,
        createdAt: entryVersions.createdAt,
      })
      .from(entryVersions)
      .where(eq(entryVersions.entryId, entryId))
      .orderBy(desc(entryVersions.version))
  }
  return entriesRepository.findVersions(db, entryId)
}

/** Retention policy configuration. */
export interface RetentionConfig {
  /** Maximum number of versions to keep per entry (default: 50). */
  maxVersions: number
  /** Maximum age in days for versions (default: 90). */
  maxAgeDays: number
}

/** Default retention policy configuration. */
const DEFAULT_RETENTION_CONFIG: RetentionConfig = {
  maxVersions: 50,
  maxAgeDays: 90,
}

/** Result of retention enforcement. */
export interface RetentionResult {
  deleted: number
  kept: number
  reason: string
}

/**
 * Service for enforcing version retention policies.
 *
 * Implements dual retention policy:
 * - Keep-N: Maximum 50 versions per entry (configurable)
 * - Time-based: Delete versions older than 90 days (configurable)
 *
 * NEVER deletes the current (latest) version regardless of policies. When no
 * version row matches `entries.version`, the guard fails CLOSED: the newest
 * snapshot is kept and `retention_current_version_row_missing` is logged.
 */
export const retentionService = {
  /**
   * Enforce retention policies for an entry.
   *
   * Should be called after each new version creation.
   * Applies both keep-N and time-based policies.
   *
   * @param db - Database connection
   * @param entryId - Entry ID to enforce retention for
   * @param config - Optional retention configuration (uses defaults if not provided)
   * @param tenantId - Tenant scope for the entry lookup (required for tenant
   *   entries; the repository fails closed when omitted)
   */
  async enforceRetention(
    db: Database,
    entryId: string,
    config: Partial<RetentionConfig> = {},
    tenantId?: string
  ): Promise<RetentionResult> {
    const { maxVersions, maxAgeDays } = { ...DEFAULT_RETENTION_CONFIG, ...config }

    // Get current entry to determine latest version
    let entry: { version: number } | undefined
    try {
      entry = await entriesRepository.findById(db, entryId, tenantId)
    } catch {
      return { deleted: 0, kept: 0, reason: 'Entry not found' }
    }
    if (!entry) {
      return { deleted: 0, kept: 0, reason: 'Entry not found' }
    }

    // Get all version metadata for the entry (ordered by version DESC, excluding `data` blobs)
    let allVersions: VersionMetadata[]
    try {
      allVersions = await loadVersionMetadataForRetention(db, entryId)
    } catch {
      return { deleted: 0, kept: 0, reason: 'No versions to clean up' }
    }
    if (allVersions.length === 0) {
      return { deleted: 0, kept: 0, reason: 'No versions to clean up' }
    }

    // Identify the current version (matches entry.version); when no row matches,
    // fail closed on the newest snapshot instead of pruning the whole history.
    const protectedIds = resolveProtectedIds(allVersions, entry.version, entryId)
    const versionsToConsider = allVersions.filter((v) => !protectedIds.has(v.id))

    // Apply time-based policy: mark old versions for deletion
    const now = new Date()
    const cutoffDate = new Date(now.getTime() - maxAgeDays * 24 * 60 * 60 * 1000)

    const oldVersions = versionsToConsider.filter((v) => {
      const createdAt = new Date(v.createdAt)
      return createdAt < cutoffDate
    })

    // Apply keep-N policy: keep only the most recent N versions (excluding current)
    // Sort by version DESC to keep newest
    const sortedVersions = [...versionsToConsider].sort((a, b) => b.version - a.version)
    const excessVersions = sortedVersions.slice(maxVersions)

    // Combine both policies: delete versions that are either old OR excess
    const versionsToDelete = new Set<string>([
      ...oldVersions.map((v) => v.id),
      ...excessVersions.map((v) => v.id),
    ])

    // Delete marked versions in bounded chunks. D1 binds one parameter per id and
    // the time-based policy can mark thousands of rows for a single busy entry,
    // so a single unbounded `inArray` was a statement-size hazard; the bound
    // matches APPEND_ONLY_DELETE_BATCH_SIZE / entriesRepository.findByIds (100).
    let deleted = 0
    if (versionsToDelete.size > 0) {
      const idsToDelete = Array.from(versionsToDelete)
      for (let i = 0; i < idsToDelete.length; i += DELETE_BATCH_SIZE) {
        await db
          .delete(entryVersions)
          .where(inArray(entryVersions.id, idsToDelete.slice(i, i + DELETE_BATCH_SIZE)))
      }
      deleted = idsToDelete.length
    }

    const kept = allVersions.length - deleted

    return {
      deleted,
      kept,
      reason: `Deleted ${deleted} versions (${oldVersions.length} old, ${excessVersions.length} excess). Kept ${kept} versions.`,
    }
  },

  /**
   * Get versions marked for deletion by retention policies (dry-run).
   *
   * Useful for previewing what would be deleted without actually deleting.
   *
   * @param db - Database connection
   * @param entryId - Entry ID
   * @param config - Optional retention configuration
   * @param tenantId - Tenant scope for the entry lookup
   */
  async previewRetention(
    db: Database,
    entryId: string,
    config: Partial<RetentionConfig> = {},
    tenantId?: string
  ): Promise<{ toDelete: EntryVersionRow[]; toKeep: EntryVersionRow[] }> {
    const { maxVersions, maxAgeDays } = { ...DEFAULT_RETENTION_CONFIG, ...config }

    // Get current entry
    const entry = await entriesRepository.findById(db, entryId, tenantId)
    if (!entry) {
      return { toDelete: [], toKeep: [] }
    }

    // Get all versions
    const allVersions = await entriesRepository.findVersions(db, entryId)
    if (allVersions.length === 0) {
      return { toDelete: [], toKeep: [] }
    }

    // Identify current version (never delete); fail closed on the newest snapshot
    // when no row matches entry.version (same guard as enforceRetention).
    const protectedIds = resolveProtectedIds(allVersions, entry.version, entryId)
    const versionsToConsider = allVersions.filter((v) => !protectedIds.has(v.id))

    // Apply time-based policy
    const now = new Date()
    const cutoffDate = new Date(now.getTime() - maxAgeDays * 24 * 60 * 60 * 1000)

    const oldVersions = versionsToConsider.filter((v) => {
      const createdAt = new Date(v.createdAt)
      return createdAt < cutoffDate
    })

    // Apply keep-N policy
    const sortedVersions = [...versionsToConsider].sort((a, b) => b.version - a.version)
    const excessVersions = sortedVersions.slice(maxVersions)

    // Combine both policies
    const versionsToDeleteSet = new Set<string>([
      ...oldVersions.map((v) => v.id),
      ...excessVersions.map((v) => v.id),
    ])

    const toDelete = allVersions.filter((v) => versionsToDeleteSet.has(v.id))
    const toKeep = allVersions.filter((v) => !versionsToDeleteSet.has(v.id))

    return { toDelete, toKeep }
  },
}
