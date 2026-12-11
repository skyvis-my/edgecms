import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { deepEqualJson } from '@/shared/utils/deep-equal'
import { clampPage, clampPerPage } from '@/shared/utils/pagination'
import { collectionsRepository } from '@/collections/collections.repository'
import { commandsRepository } from '@/commands/commands.repository'
import { scheduleDeferredWork } from '@/commands/deferred-work'
import type { Database } from '@/database/db'
import { collections, entries, entryVersions } from '@/database/schema'
import { projectEntryDataWithSchema } from '@/entries/schema-projection'
import { logger } from '@/observability/logger'
import type { EntryRow, EntryVersionRow } from '@/entries/entries.repository'
import type { ServiceResult } from '@/shared/types/result'
import { retentionService } from './retention.service'
import { versioningRepository } from './versioning.repository'

interface VersionDiffEntry {
  field: string
  before: unknown
  after: unknown
  action: 'add' | 'update' | 'remove'
}

type VersionListItem = Omit<EntryVersionRow, 'data'> & Partial<Pick<EntryVersionRow, 'data'>>

interface VersionListResult {
  versions: VersionListItem[]
  total: number
  page: number
  perPage: number
  latestDiff: VersionDiffEntry[]
}

function diffAction(
  beforeValue: unknown,
  afterValue: unknown
): 'add' | 'update' | 'remove' {
  if (beforeValue === undefined) return 'add'
  if (afterValue === undefined) return 'remove'
  return 'update'
}

function computeFieldDiff(
  beforeData: Record<string, unknown>,
  afterData: Record<string, unknown>
): VersionDiffEntry[] {
  const diffs: VersionDiffEntry[] = []
  const allKeys = new Set([...Object.keys(beforeData), ...Object.keys(afterData)])

  for (const key of allKeys) {
    const beforeValue = beforeData[key]
    const afterValue = afterData[key]

    if (deepEqualJson(beforeValue, afterValue)) {
      continue
    }

    const action = diffAction(beforeValue, afterValue)

    diffs.push({
      field: key,
      before: beforeValue,
      after: afterValue,
      action,
    })
  }

  return diffs
}

async function computeLatestDiff(
  db: Database,
  entryId: string,
  page: number,
  pageRows: Array<{ id: string }>
): Promise<VersionDiffEntry[]> {
  const select = (db as unknown as {
    select: (fields?: Record<string, unknown>) => {
      from: (t: typeof entryVersions) => {
        where: (c: unknown) => {
          orderBy: (o: unknown) => { limit: (n: number) => Promise<Array<{ id: string; data?: Record<string, unknown> }>> } & Promise<
            Array<{ id: string; data?: Record<string, unknown> }>
          >
        }
      }
    }
  }).select
  if (page === 1 && pageRows.length >= 1) {
    const newestIds = pageRows.slice(0, 2).map((v) => v.id)
    const payloadRows = await select().from(entryVersions).where(inArray(entryVersions.id, newestIds)).orderBy(desc(entryVersions.version))
    return payloadRows.length >= 2
      ? computeFieldDiff(payloadRows[1]?.data || {}, payloadRows[0]?.data || {})
      : []
  }
  const newestTwo = await select()
    .from(entryVersions)
    .where(eq(entryVersions.entryId, entryId))
    .orderBy(desc(entryVersions.version))
    .limit(2)
  return newestTwo.length >= 2
    ? computeFieldDiff(newestTwo[1]?.data || {}, newestTwo[0]?.data || {})
    : []
}

async function restoreDataForCollection(
  db: Database,
  entry: EntryRow,
  targetVersion: EntryVersionRow
): Promise<Record<string, unknown>> {
  let restoredData = (targetVersion.data || {}) as Record<string, unknown>
  if (!entry.collectionId) return restoredData
  try {
    const collection = await collectionsRepository.findById(db, entry.collectionId)
    if (collection?.fields && Array.isArray(collection.fields)) {
      return projectEntryDataWithSchema(restoredData, collection.fields)
    }
  } catch {
  }
  return restoredData
}

async function recordRollbackChange(
  db: Database,
  entryId: string,
  updatedEntry: EntryRow,
  rolledBackToVersionId: string,
  tenantScope: string | null | undefined,
  timestamp: string
): Promise<void> {
  try {
    await commandsRepository.insertChangeLogEntries({
      db,
      commandId: null,
      entries: [
        {
          entityType: 'entry',
          entityId: entryId,
          action: 'update',
          changes: {
            ...(updatedEntry.data as Record<string, unknown>),
            _rollbackFromVersion: rolledBackToVersionId,
          },
        },
      ],
      tenantScope: tenantScope ?? null,
      timestamp,
    })
  } catch (err) {
    logger.error('rollback_changelog_write_failed', { error: err instanceof Error ? err.message : String(err) })
  }
}

export const versioningService = {
  async listVersions(
    db: Database,
    entryId: string,
    options: { page?: number; limit?: number } = {},
    tenantId?: string
  ): Promise<ServiceResult<VersionListResult>> {
    const perPage = clampPerPage(options.limit, 20, 100)
    const page = clampPage(options.page, perPage)
    const offset = (page - 1) * perPage

    const entry = await versioningRepository.findEntryById(db, entryId, tenantId)
    if (!entry) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Entry '${entryId}' not found` },
      }
    }

    if (db && typeof (db as unknown as { select?: unknown }).select === 'function') {
      const [countResult, versions] = await Promise.all([
        db
          .select({ count: sql<number>`count(*)` })
          .from(entryVersions)
          .where(eq(entryVersions.entryId, entryId)),
        db
          .select({
            id: entryVersions.id,
            entryId: entryVersions.entryId,
            version: entryVersions.version,
            createdBy: entryVersions.createdBy,
            createdAt: entryVersions.createdAt,
          })
          .from(entryVersions)
          .where(eq(entryVersions.entryId, entryId))
          .orderBy(desc(entryVersions.version))
          .limit(perPage)
          .offset(offset),
      ])
      const total = countResult[0]?.count ?? 0

      const latestDiff = await computeLatestDiff(db, entryId, page, versions)

      return {
        success: true,
        data: { versions, total, page, perPage, latestDiff },
      }
    }

    const allVersions = await versioningRepository.findVersions(db, entryId)
    const total = allVersions.length

    const versions = allVersions.slice(offset, offset + perPage)
    const latestDiff =
      allVersions.length >= 2
        ? computeFieldDiff(allVersions[1]?.data || {}, allVersions[0]?.data || {})
        : []

    return {
      success: true,
      data: { versions, total, page, perPage, latestDiff },
    }
  },

  async getVersion(
    db: Database,
    entryId: string,
    versionId: string,
    tenantId?: string
  ): Promise<ServiceResult<EntryVersionRow>> {
    const entry = await versioningRepository.findEntryById(db, entryId, tenantId)
    if (!entry) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Entry '${entryId}' not found` },
      }
    }

    if (db && typeof (db as unknown as { select?: unknown }).select === 'function') {
      const rows = await db
        .select()
        .from(entryVersions)
        .where(and(eq(entryVersions.id, versionId), eq(entryVersions.entryId, entryId)))
        .limit(1)
      const version = rows[0]
      if (!version) {
        return {
          success: false,
          error: {
            code: 'NOT_FOUND',
            message: `Version '${versionId}' not found for entry '${entryId}'`,
          },
        }
      }
      return { success: true, data: version }
    }

    let version: EntryVersionRow | undefined
    if (typeof versioningRepository.findVersionById === 'function') {
      const v = await versioningRepository.findVersionById(db, versionId)
      if (v && (!v.entryId || v.entryId === entryId)) {
        version = v
      }
    } else {
      const versions = await versioningRepository.findVersions(db, entryId)
      version = versions.find((v) => v.id === versionId)
    }

    if (!version) {
      return {
        success: false,
        error: {
          code: 'NOT_FOUND',
          message: `Version '${versionId}' not found for entry '${entryId}'`,
        },
      }
    }

    return { success: true, data: version }
  },

  async diffVersions(
    db: Database,
    entryId: string,
    versionId1: string,
    versionId2: string,
    tenantId?: string
  ): Promise<ServiceResult<VersionDiffEntry[]>> {
    const [version1Result, version2Result] = await Promise.all([
      versioningService.getVersion(db, entryId, versionId1, tenantId),
      versioningService.getVersion(db, entryId, versionId2, tenantId),
    ])
    if (!version1Result.success) {
      return version1Result
    }
    if (!version2Result.success) {
      return version2Result
    }

    const version1 = version1Result.data
    const version2 = version2Result.data

    return { success: true, data: computeFieldDiff(version1.data || {}, version2.data || {}) }
  },

  async rollback(
    db: Database,
    entryId: string,
    versionId: string,
    userId?: string,
    tenantId?: string | null
  ): Promise<ServiceResult<{ entry: EntryRow; newVersion: EntryVersionRow }>> {
    const tenantScope = tenantId ?? undefined
    const [versionResult, entry] = await Promise.all([
      versioningService.getVersion(db, entryId, versionId, tenantScope),
      versioningRepository.findEntryById(db, entryId, tenantScope),
    ])
    if (!versionResult.success) {
      return versionResult
    }

    const targetVersion = versionResult.data

    if (!entry) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Entry '${entryId}' not found` },
      }
    }

    const now = new Date().toISOString()
    const newVersionNumber = entry.version + 1

    const restoredData = await restoreDataForCollection(db, entry, targetVersion)

    const hasBatch = typeof (db as unknown as { batch?: unknown }).batch === 'function'
    if (hasBatch) {
      try {
        const updateConditions = [eq(entries.id, entryId), eq(entries.version, entry.version)]
        if (tenantScope) {
          updateConditions.push(
            sql`EXISTS (SELECT 1 FROM ${collections} WHERE ${collections.id} = ${entries.collectionId} AND ${collections.tenantId} = ${tenantScope})`
          )
        }
        const updateBuilder = db
          .update(entries)
          .set({ data: restoredData, version: newVersionNumber, updatedAt: now })
          .where(and(...updateConditions))
          .returning()
        const versionId = crypto.randomUUID()
        const versionBuilder = db
          .insert(entryVersions)
          .values({
            id: versionId,
            entryId,
            version: newVersionNumber,
            data: restoredData,
            createdBy: userId ?? null,
            createdAt: now,
          })
          .returning()
        const [updatedRows, versionRows] = (await (
          db as unknown as { batch: (q: unknown[]) => Promise<unknown[][]> }
        ).batch([updateBuilder, versionBuilder])) as unknown as [
          EntryRow[],
          EntryVersionRow[],
        ]
        const batchUpdated = updatedRows[0]
        const batchVersion = versionRows[0]
        if (batchUpdated && batchVersion) {
          await recordRollbackChange(db, entryId, batchUpdated, versionId, tenantId, now)
          scheduleDeferredWork(
            undefined,
            retentionService.enforceRetention(db, entryId),
            'version_retention'
          )
          return { success: true, data: { entry: batchUpdated, newVersion: batchVersion } }
        }
      } catch {
      }
    }
    const updateFn =
      typeof versioningRepository.updateWithExpectedVersion === 'function'
        ? () =>
            versioningRepository.updateWithExpectedVersion(db, entryId, entry.version, {
              data: restoredData,
              version: newVersionNumber,
              updatedAt: now,
            }, tenantScope)
        : () =>
            versioningRepository.updateEntry(db, entryId, {
              data: restoredData,
              version: newVersionNumber,
              updatedAt: now,
            }, tenantScope)

    const updated = await updateFn()

    if (!updated) {
      return {
        success: false,
        error: { code: 'ROLLBACK_FAILED', message: 'Failed to update entry during rollback: version mismatch or entry missing' },
      }
    }

    let newVersion
    try {
      newVersion = await versioningRepository.createVersion(db, {
        id: crypto.randomUUID(),
        entryId,
        version: newVersionNumber,
        data: restoredData,
        createdBy: userId ?? null,
        createdAt: now,
      })
    } catch (createErr) {
      await versioningRepository.updateEntry(db, entryId, {
        data: entry.data || {},
        version: entry.version,
        updatedAt: entry.updatedAt,
      }, tenantScope)
      throw createErr
    }

    await recordRollbackChange(db, entryId, updated, versionId, tenantId, now)

    scheduleDeferredWork(
      undefined,
      retentionService.enforceRetention(db, entryId),
      'version_retention'
    )

    return {
      success: true,
      data: {
        entry: updated,
        newVersion,
      },
    }
  },
}
