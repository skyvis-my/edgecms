import { desc, eq, inArray } from 'drizzle-orm'
import type { Database } from '@/database/db'
import { entryVersions } from '@/database/schema'
import { type EntryVersionRow, entriesRepository } from '@/entries/entries.repository'

type VersionMetadata = Pick<EntryVersionRow, 'id' | 'version' | 'createdAt'>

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
  ): Promise<{ toDelete: EntryVersionRow[]; toKeep: EntryVersionRow[] }> {
    const { maxVersions, maxAgeDays } = { ...DEFAULT_RETENTION_CONFIG, ...config }

    const entry = await entriesRepository.findById(db, entryId)
    if (!entry) {
      return { toDelete: [], toKeep: [] }
    }

    const allVersions = await entriesRepository.findVersions(db, entryId)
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
