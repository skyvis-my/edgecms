import { and, desc, eq, inArray, lt } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { entryVersions } from '@/database/schema'
import { type EntryVersionRow, entriesRepository } from '@/entries/entries.repository'

type VersionMetadata = Pick<EntryVersionRow, 'id' | 'version' | 'createdAt'>

/**
 * Metadata scan bounds for one entry's retention pass. The scan must see the
 * WHOLE history: a single newest-first page silently exempted every version
 * past the page from pruning (W4-03), so the loader pages by keyset until the
 * history is exhausted. Past the cap the loader throws; callers map that to a
 * no-op result instead of pruning on a partial history view.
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

interface RetentionConfig {
  maxVersions: number
  maxAgeDays: number
}

const DEFAULT_RETENTION_CONFIG: RetentionConfig = {
  maxVersions: 50,
  maxAgeDays: 90,
}

interface RetentionResult {
  deleted: number
  kept: number
  reason: string
}

export const retentionService = {
  async enforceRetention(
    db: Database,
    entryId: string,
    config: Partial<RetentionConfig> = {}
  ): Promise<RetentionResult> {
    const { maxVersions, maxAgeDays } = { ...DEFAULT_RETENTION_CONFIG, ...config }

    let entry: { version: number } | undefined
    try {
      entry = await entriesRepository.findById(db, entryId)
    } catch {
      return { deleted: 0, kept: 0, reason: 'Entry not found' }
    }
    if (!entry) {
      return { deleted: 0, kept: 0, reason: 'Entry not found' }
    }

    let allVersions: VersionMetadata[]
    try {
      allVersions = await loadVersionMetadataForRetention(db, entryId)
    } catch {
      return { deleted: 0, kept: 0, reason: 'No versions to clean up' }
    }
    if (allVersions.length === 0) {
      return { deleted: 0, kept: 0, reason: 'No versions to clean up' }
    }

    const currentVersion = allVersions.find((v) => v.version === entry.version)
    const versionsToConsider = allVersions.filter((v) => v.id !== currentVersion?.id)

    const now = new Date()
    const cutoffDate = new Date(now.getTime() - maxAgeDays * 24 * 60 * 60 * 1000)

    const oldVersions = versionsToConsider.filter((v) => {
      const createdAt = new Date(v.createdAt)
      return createdAt < cutoffDate
    })

    const sortedVersions = [...versionsToConsider].sort((a, b) => b.version - a.version)
    const excessVersions = sortedVersions.slice(maxVersions)

    const versionsToDelete = new Set<string>([
      ...oldVersions.map((v) => v.id),
      ...excessVersions.map((v) => v.id),
    ])

    let deleted = 0
    if (versionsToDelete.size > 0) {
      const idsToDelete = Array.from(versionsToDelete)
      await db.delete(entryVersions).where(inArray(entryVersions.id, idsToDelete))
      deleted = idsToDelete.length
    }

    const kept = allVersions.length - deleted

    return {
      deleted,
      kept,
      reason: `Deleted ${deleted} versions (${oldVersions.length} old, ${excessVersions.length} excess). Kept ${kept} versions.`,
    }
  },

  async previewRetention(
    db: Database,
    entryId: string,
    config: Partial<RetentionConfig> = {}
  ): Promise<{ toDelete: VersionMetadata[]; toKeep: VersionMetadata[] }> {
    const { maxVersions, maxAgeDays } = { ...DEFAULT_RETENTION_CONFIG, ...config }

    const entry = await entriesRepository.findById(db, entryId)
    if (!entry) {
      return { toDelete: [], toKeep: [] }
    }

    // Decide on metadata only (W4-03): the preview never needs `data` blobs,
    // and the old single full-row page silently ignored versions past 100.
    const allVersions = await loadVersionMetadataForRetention(db, entryId)
    if (allVersions.length === 0) {
      return { toDelete: [], toKeep: [] }
    }

    const currentVersion = allVersions.find((v) => v.version === entry.version)
    const versionsToConsider = allVersions.filter((v) => v.id !== currentVersion?.id)

    const now = new Date()
    const cutoffDate = new Date(now.getTime() - maxAgeDays * 24 * 60 * 60 * 1000)

    const oldVersions = versionsToConsider.filter((v) => {
      const createdAt = new Date(v.createdAt)
      return createdAt < cutoffDate
    })

    const sortedVersions = [...versionsToConsider].sort((a, b) => b.version - a.version)
    const excessVersions = sortedVersions.slice(maxVersions)

    const versionsToDeleteSet = new Set<string>([
      ...oldVersions.map((v) => v.id),
      ...excessVersions.map((v) => v.id),
    ])

    const toDelete = allVersions.filter((v) => versionsToDeleteSet.has(v.id))
    const toKeep = allVersions.filter((v) => !versionsToDeleteSet.has(v.id))

    return { toDelete, toKeep }
  },
}
