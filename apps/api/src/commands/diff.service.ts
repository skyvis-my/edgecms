import { entriesRepository, ENTRY_BATCH_MAX_IDS } from '@/entries/entries.repository'
import { entryDataExceedsLimit } from '@/entries/entries.service'
import { deepEqualJson } from '@/shared/utils/deep-equal'
import type { EntryRow } from '@/entries/entries.repository'
import type { CommandContext } from './engine'

export type DiffEntry = {
  field: string
  before: unknown
  after: unknown
  action: 'add' | 'update' | 'remove'
}

export async function computeDiff(
  ctx: CommandContext,
  commandType: string,
  payload: Record<string, unknown>
): Promise<DiffEntry[]> {
  switch (commandType) {
    case 'createEntry':
      return computeCreateEntryDiff(ctx, payload)
    case 'updateEntry':
      return computeUpdateEntryDiff(ctx, payload)
    case 'deleteEntry':
      return computeDeleteEntryDiff(ctx, payload)
    case 'bulkUpdate':
      return computeBulkUpdateDiff(ctx, payload)
    case 'updateSingleton':
      return computeUpdateSingletonDiff(ctx, payload)
    case 'linkRelation':
      return computeLinkRelationDiff(ctx, payload)
    case 'unlinkRelation':
      return computeUnlinkRelationDiff(ctx, payload)
    case 'publishNow':
      return computePublishNowDiff(ctx, payload)
    case 'unpublishNow':
      return computeUnpublishNowDiff(ctx, payload)
    default:
      return []
  }
}

async function computeCreateEntryDiff(
  _ctx: CommandContext,
  payload: Record<string, unknown>
): Promise<DiffEntry[]> {
  const {
    slug,
    status = 'draft',
    data,
  } = payload as {
    slug?: string
    status?: string
    data: Record<string, unknown>
  }

  const diffs: DiffEntry[] = []

  diffs.push({
    field: 'status',
    before: null,
    after: status,
    action: 'add',
  })

  if (slug) {
    diffs.push({
      field: 'slug',
      before: null,
      after: slug,
      action: 'add',
    })
  }

  for (const [fieldName, value] of Object.entries(data)) {
    diffs.push({
      field: fieldName,
      before: null,
      after: value,
      action: 'add',
    })
  }

  return diffs
}

async function computeUpdateEntryDiff(
  ctx: CommandContext,
  payload: Record<string, unknown>
): Promise<DiffEntry[]> {
  const { entryId, slug, status, data } = payload as {
    entryId: string
    slug?: string
    status?: string
    data?: Record<string, unknown>
  }

  const existing = await entriesRepository.findById(ctx.db, entryId, ctx.tenantScope)
  if (!existing) {
    return []
  }

  const diffs: DiffEntry[] = []

  if (slug !== undefined && slug !== existing.slug) {
    diffs.push({
      field: 'slug',
      before: existing.slug,
      after: slug,
      action: 'update',
    })
  }

  if (status !== undefined && status !== existing.status) {
    diffs.push({
      field: 'status',
      before: existing.status,
      after: status,
      action: 'update',
    })
  }

  if (data) {
    for (const [fieldName, newValue] of Object.entries(data)) {
      const oldValue = existing.data[fieldName]

      if (!deepEqualJson(oldValue, newValue)) {
        const action = oldValue === undefined ? 'add' : 'update'
        diffs.push({
          field: fieldName,
          before: oldValue,
          after: newValue,
          action,
        })
      }
    }
    // R31 P2 (Cmd-F3): execution replaces data wholesale, so keys absent
    // from the proposal are dropped — the preview must show removals.
    for (const [fieldName, oldValue] of Object.entries(existing.data)) {
      if (!(fieldName in data)) {
        diffs.push({ field: fieldName, before: oldValue, after: undefined, action: 'remove' })
      }
    }
  }

  return diffs
}

async function diffExistingEntry(
  ctx: CommandContext,
  payload: Record<string, unknown>,
  build: (existing: EntryRow) => DiffEntry[]
): Promise<DiffEntry[]> {
  const { entryId } = payload as { entryId: string }

  const existing = await entriesRepository.findById(ctx.db, entryId, ctx.tenantScope)
  if (!existing) {
    return []
  }

  return build(existing)
}

async function computeDeleteEntryDiff(
  ctx: CommandContext,
  payload: Record<string, unknown>
): Promise<DiffEntry[]> {
  return diffExistingEntry(ctx, payload, (existing) => {
    const diffs: DiffEntry[] = []

    diffs.push({
      field: 'status',
      before: existing.status,
      after: null,
      action: 'remove',
    })

    diffs.push({
      field: 'slug',
      before: existing.slug,
      after: null,
      action: 'remove',
    })

    for (const [fieldName, value] of Object.entries(existing.data)) {
      diffs.push({
        field: fieldName,
        before: value,
        after: null,
        action: 'remove',
      })
    }

    return diffs
  })
}

/**
 * R12 P1-1 (MAIN parity): a dry-run never reaches the handlers, so the
 * 100-id batch cap must be applied here before any reads.
 */
function diffBoundsError(
  payload: Record<string, unknown>
): (Error & { code: string }) | null {
  const entryIds = payload.entryIds
  // R28 P3 (A39): handlers dedupe-then-cap; preview must agree (101 raw /
  // 100 unique failed dry-run while admin execution succeeded).
  if (!Array.isArray(entryIds) || new Set(entryIds).size <= ENTRY_BATCH_MAX_IDS) return null
  const error = new Error(`entryIds exceeds maximum of ${ENTRY_BATCH_MAX_IDS}`) as Error & {
    code: string
  }
  error.code = 'BAD_REQUEST'
  return error
}

async function computeBulkUpdateDiff(
  ctx: CommandContext,
  payload: Record<string, unknown>
): Promise<DiffEntry[]> {
  const { entryIds, updates } = payload as {
    entryIds: string[]
    updates: { status?: string; data?: Record<string, unknown> }
  }

  const boundError = diffBoundsError(payload)
  if (boundError) throw boundError

  // R31 P2 (Cmd-F1): mirror MAIN dry-run validation — bogus status or
  // oversize data must fail the preview, not mint an unrunnable receipt.
  if (
    updates.status !== undefined &&
    !['draft', 'scheduled', 'published', 'archived'].includes(updates.status)
  ) {
    const error = new Error(`Invalid status for bulkUpdate: ${updates.status}`) as Error & {
      code: string
    }
    error.code = 'BAD_REQUEST'
    throw error
  }
  if (updates.data !== undefined && entryDataExceedsLimit(updates.data)) {
    const error = new Error('Entry data exceeds size limit (1 MiB)') as Error & {
      code: string
    }
    error.code = 'BAD_REQUEST'
    throw error
  }

  const allDiffs: DiffEntry[] = []

  for (const entryId of entryIds) {
    const entryDiffs = await computeUpdateEntryDiff(ctx, {
      entryId,
      ...updates,
    })

    for (const diff of entryDiffs) {
      allDiffs.push({
        ...diff,
        field: `[${entryId}].${diff.field}`,
      })
    }
  }

  return allDiffs
}

async function computeUpdateSingletonDiff(
  ctx: CommandContext,
  payload: Record<string, unknown>
): Promise<DiffEntry[]> {
  const { collectionId, data } = payload as {
    collectionId: string
    data: Record<string, unknown>
  }

  const listResult = await entriesRepository.findAll(ctx.db, {
    collectionId,
    tenantId: ctx.tenantScope,
    page: 1,
    perPage: 1,
    // Singleton probe reads one row; the exact count is pure waste (W4-03).
    skipCount: true,
  })

  const existing = listResult.rows[0]

  if (existing) {
    return computeUpdateEntryDiff(ctx, {
      entryId: existing.id,
      data,
    })
  }

  return computeCreateEntryDiff(ctx, {
    collectionId,
    data,
    status: 'draft',
  })
}

async function computeLinkRelationDiff(
  _ctx: CommandContext,
  payload: Record<string, unknown>
): Promise<DiffEntry[]> {
  const { fieldName, targetEntryId } = payload as {
    fieldName: string
    targetEntryId: string
  }

  return [
    {
      field: fieldName,
      before: null,
      after: targetEntryId,
      action: 'add',
    },
  ]
}

async function computeUnlinkRelationDiff(
  _ctx: CommandContext,
  payload: Record<string, unknown>
): Promise<DiffEntry[]> {
  const { fieldName, targetEntryId } = payload as {
    fieldName: string
    targetEntryId: string
  }

  return [
    {
      field: fieldName,
      before: targetEntryId,
      after: null,
      action: 'remove',
    },
  ]
}

async function computePublishNowDiff(
  ctx: CommandContext,
  payload: Record<string, unknown>
): Promise<DiffEntry[]> {
  return diffExistingEntry(ctx, payload, (existing) => [
    {
      field: 'status',
      before: existing.status,
      after: 'published',
      action: 'update',
    },
  ])
}

async function computeUnpublishNowDiff(
  ctx: CommandContext,
  payload: Record<string, unknown>
): Promise<DiffEntry[]> {
  return diffExistingEntry(ctx, payload, (existing) => [
    {
      field: 'status',
      before: existing.status,
      after: 'draft',
      action: 'update',
    },
  ])
}
