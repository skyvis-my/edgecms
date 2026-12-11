import { and, desc, eq, inArray, lt } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { entryVersions } from '@/database/schema'
import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'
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

/**
 * Metadata scan bounds for one entry's retention pass. The scan must see the
 * WHOLE history: a single newest-first page silently exempted every version
 * past the page from pruning (W4-03), so the loader pages by keyset until the
 * history is exhausted. The cap keeps a pathological entry (tens of thousands
 * of versions) from turning one retention pass into an unbounded scan; past
 * the cap the loader throws, which `enforceRetention` reports as inconclusive
 * (nothing pruned on a partial view) instead of guessing.
 */
const RETENTION_METADATA_PAGE_SIZE = 500
const RETENTION_METADATA_SCAN_CAP = 25_000

function assertScanWithinCap(scanned: number, entryId: string): void {
  if (scanned > RETENTION_METADATA_SCAN_CAP) {
    throw new Error(
      `version metadata scan exceeded ${RETENTION_METADATA_SCAN_CAP} rows for entry ${entryId}; refusing to prune on a partial history view`
    )
  }
}

async function loadVersionMetadataForRetention(
  db: Database,
  entryId: string
): Promise<VersionMetadata[]> {
  if (typeof (entriesRepository as { findVersionMetadata?: unknown }).findVersionMetadata === 'function') {
    const out: VersionMetadata[] = []
    let beforeVersion: number | undefined
    for (;;) {
      const page = await entriesRepository.findVersionMetadata(db, entryId, {
        limit: RETENTION_METADATA_PAGE_SIZE,
        beforeVersion,
      })
      out.push(...page)
      assertScanWithinCap(out.length, entryId)
      if (page.length < RETENTION_METADATA_PAGE_SIZE) break
      const last = page[page.length - 1]
      if (!last || last.version === beforeVersion) break
      beforeVersion = last.version
    }
    return out
  }
  if (typeof (db as unknown as { select?: unknown }).select === 'function') {
    const out: VersionMetadata[] = []
    let beforeVersion: number | undefined
    for (;;) {
      const conditions = [eq(entryVersions.entryId, entryId)]
      if (beforeVersion !== undefined) conditions.push(lt(entryVersions.version, beforeVersion))
      const page: VersionMetadata[] = await db
        .select({
          id: entryVersions.id,
          version: entryVersions.version,
          createdAt: entryVersions.createdAt,
        })
        .from(entryVersions)
        .where(and(...conditions))
        .orderBy(desc(entryVersions.version))
        .limit(RETENTION_METADATA_PAGE_SIZE)
      out.push(...page)
      assertScanWithinCap(out.length, entryId)
      if (page.length < RETENTION_METADATA_PAGE_SIZE) break
      const last = page[page.length - 1]
      if (!last || last.version === beforeVersion) break
      beforeVersion = last.version
    }
    return out
  }
  // Last-resort seam (test doubles without findVersionMetadata or db.select):
  // page the full-row reader by offset instead of one blob page. The repo
  // clamps offset to its page window, so the loop also stops loudly there.
  const PAGE = 100
  const out: VersionMetadata[] = []
  for (let offset = 0; ; offset += PAGE) {
    const page = await entriesRepository.findVersions(db, entryId, { limit: PAGE, offset })
    out.push(...page.map((v) => ({ id: v.id, version: v.version, createdAt: v.createdAt })))
    assertScanWithinCap(out.length, entryId)
    if (page.length < PAGE) break
    if (offset + PAGE > 10_000) {
      throw new Error(
        `version metadata scan exceeded the 10000-row page window for entry ${entryId}; refusing to prune on a partial history view`
      )
    }
  }
  return out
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
  /**
   * Lane μ2 Defect 1: true when retention could NOT determine the work it should have
   * done — an entry read, version-metadata read or DELETE failed, or the tenant scope was
   * missing. `deleted: 0, kept: 0` alone is ambiguous between "nothing was prunable" and
   * "the store was unreachable", and the old code made the outage WORSE by attaching a
   * specific benign diagnosis ('Entry not found' / 'No versions to clean up') that never
   * happened. Optional so every existing caller (which reads only `deleted`/`kept`, or logs
   * `reason`) keeps compiling and degrades safely; adopt `isRetentionInconclusive` at the
   * call sites that surface retention outcomes.
   */
  inconclusive?: boolean
}

/**
 * Structural tag for an inconclusive retention outcome, mirroring the convention the
 * previous lane established in `webhooks/outbox.repository.ts` (`retentionPruneError` /
 * `isRetentionPruneError`). That helper is deliberately NOT reused here: it tags a thrown
 * Error for a prune loop whose caller catches it, whereas `enforceRetention` returns a
 * result object on every path by contract, and its callers hand the promise to
 * `scheduleDeferredWork`, which swallows rejections into a generic warn. Same shape of
 * signal (structural, survives module reloads, never instanceof) applied to the return value.
 */
export function isRetentionInconclusive(result: unknown): boolean {
  return (
    typeof result === 'object' &&
    result !== null &&
    (result as { inconclusive?: unknown }).inconclusive === true
  )
}

/** Prefix carried by every inconclusive reason, so log greps stay unambiguous. */
export const RETENTION_INCONCLUSIVE_REASON = 'Retention inconclusive'

/**
 * `entriesRepository.findById` fails CLOSED on a falsy tenant scope by throwing
 * ('Tenant scope is required: pass an explicit tenantId (or "global")',
 * entries.repository.ts resolveTenantScope). That throw is a programming error in the
 * caller, not an absent row and not an outage — collapsing it into 'Entry not found' both
 * hides the bug and reports a diagnosis that never happened. Matched on the message because
 * the repository exports no error class and this lane must not edit it.
 */
const TENANT_SCOPE_ERROR_MARKER = 'Tenant scope is required'

function failureDetail(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * Build the honest "could not tell" result: distinct from every benign zero-work case,
 * counted, and logged with the coordinates needed to act on it. Never includes row content.
 */
function inconclusiveResult(
  stage: 'entry_lookup' | 'version_metadata' | 'delete',
  entryId: string,
  tenantId: string | undefined,
  err: unknown
): RetentionResult {
  const detail = failureDetail(err)
  incrementMetric('version_retention_inconclusive_total', { stage })
  logger.warn('retention_inconclusive', {
    stage,
    entryId,
    tenantScope: tenantId ?? null,
    error: detail.slice(0, 256),
    reason: 'retention could not evaluate policies; versions were neither kept nor deleted',
  })
  return {
    deleted: 0,
    kept: 0,
    inconclusive: true,
    reason: `${RETENTION_INCONCLUSIVE_REASON}: ${stage} failed (${detail}); no versions were pruned and none were confirmed retained.`,
  }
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

    // Get current entry to determine latest version. A throw is NOT evidence of absence:
    // either the tenant scope was missing (a caller bug — resolveTenantScope throws) or the
    // read failed (outage / permission). Only a falsy-but-successful read means 'not found'.
    let entry: { version: number } | undefined
    try {
      entry = await entriesRepository.findById(db, entryId, tenantId)
    } catch (err) {
      if (failureDetail(err).includes(TENANT_SCOPE_ERROR_MARKER)) {
        incrementMetric('version_retention_inconclusive_total', { stage: 'tenant_scope' })
        logger.error('retention_missing_tenant_scope', {
          entryId,
          error: failureDetail(err).slice(0, 256),
          reason: 'caller omitted tenantId; findById fails closed, so entry presence is unknown',
        })
        return {
          deleted: 0,
          kept: 0,
          inconclusive: true,
          reason: `${RETENTION_INCONCLUSIVE_REASON}: tenant scope was not supplied to enforceRetention (${failureDetail(
            err
          )}); the entry was never looked up and no versions were pruned.`,
        }
      }
      return inconclusiveResult('entry_lookup', entryId, tenantId, err)
    }
    if (!entry) {
      return { deleted: 0, kept: 0, reason: 'Entry not found' }
    }

    // Get all version metadata for the entry (ordered by version DESC, excluding `data` blobs)
    let allVersions: VersionMetadata[]
    try {
      allVersions = await loadVersionMetadataForRetention(db, entryId)
    } catch (err) {
      return inconclusiveResult('version_metadata', entryId, tenantId, err)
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
      try {
        for (let i = 0; i < idsToDelete.length; i += DELETE_BATCH_SIZE) {
          await db
            .delete(entryVersions)
            .where(inArray(entryVersions.id, idsToDelete.slice(i, i + DELETE_BATCH_SIZE)))
        }
      } catch (err) {
        // A mid-chunk failure leaves an unknown subset removed. Reporting `deleted: 0`
        // would understate removal and reporting the full count would overstate it, so the
        // count is withheld (0) and the result is tagged inconclusive instead of rejected:
        // every caller hands this promise to scheduleDeferredWork, which turns a rejection
        // into one generic 'deferred_work_failed' warn with no retention shape at all.
        incrementMetric('version_retention_inconclusive_total', { stage: 'delete' })
        logger.error('retention_delete_failed', {
          entryId,
          tenantScope: tenantId ?? null,
          attempted: idsToDelete.length,
          error: failureDetail(err).slice(0, 256),
          reason: 'DELETE batch threw; some or none of the marked versions may have been removed',
        })
        return {
          deleted: 0,
          kept: allVersions.length,
          inconclusive: true,
          reason: `${RETENTION_INCONCLUSIVE_REASON}: delete failed after marking ${idsToDelete.length} versions (${failureDetail(
            err
          )}); rows removed is unknown.`,
        }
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
  ): Promise<{ toDelete: VersionMetadata[]; toKeep: VersionMetadata[] }> {
    const { maxVersions, maxAgeDays } = { ...DEFAULT_RETENTION_CONFIG, ...config }

    // Get current entry
    const entry = await entriesRepository.findById(db, entryId, tenantId)
    if (!entry) {
      return { toDelete: [], toKeep: [] }
    }

    // Decide on metadata only (W4-03): the preview never needs `data` blobs,
    // and the old single full-row page silently ignored versions past 100.
    const allVersions = await loadVersionMetadataForRetention(db, entryId)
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
