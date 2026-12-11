import { entriesRepository, ENTRY_BATCH_MAX_IDS } from '@/entries/entries.repository'
import type { EntryRow } from '@/entries/entries.repository'
import { deepEqualJson } from '@/shared/utils/deep-equal'
import type { CommandContext } from './engine'

/**
 * A single field-level diff entry.
 *
 * Describes the change to one field in a command's affected entity.
 */
export type DiffEntry = {
  field: string
  before: unknown
  after: unknown
  action: 'add' | 'update' | 'remove'
}

/** Command types whose preview reads fan out over a caller-supplied id list. */
const BOUNDED_ID_LIST_COMMANDS = new Set(['bulkUpdate'])

/**
 * Preview bound for the fan-out command types.
 *
 * A dry-run never reaches the command handlers, so the cap they enforce on the
 * same payload has to be applied here too; otherwise one request turns into an
 * unbounded number of entry reads. Message text mirrors handleBulkUpdate so the
 * preview and the mutation reject identically.
 */
function diffBoundsError(
  commandType: string,
  payload: Record<string, unknown>
): Error & { code: string } | null {
  if (!BOUNDED_ID_LIST_COMMANDS.has(commandType)) return null
  const entryIds = payload.entryIds
  if (!Array.isArray(entryIds) || entryIds.length <= ENTRY_BATCH_MAX_IDS) return null
  const error = new Error(`entryIds exceeds maximum of ${ENTRY_BATCH_MAX_IDS}`) as Error & {
    code: string
  }
  error.code = 'BAD_REQUEST'
  return error
}

/**
 * Compute field-level diffs for a command without executing mutations.
 *
 * This function simulates the command's effects by fetching current state
 * and comparing it with the proposed changes. It does NOT modify the database.
 *
 * @param ctx - Command execution context with DB connection
 * @param commandType - The command type discriminant
 * @param payload - Command-specific payload
 * @returns Array of field-level diff entries
 */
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

/**
 * Compute diff for createEntry command.
 *
 * All fields in the data payload are 'add' diffs (before: null).
 */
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

  // Status is always added
  diffs.push({
    field: 'status',
    before: null,
    after: status,
    action: 'add',
  })

  // Slug if provided (or will be auto-generated)
  if (slug) {
    diffs.push({
      field: 'slug',
      before: null,
      after: slug,
      action: 'add',
    })
  }

  // Each field in data is an 'add' diff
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

/**
 * Field-level diffs of one loaded entry against a proposed update.
 *
 * Shared by the single-entry and bulk preview paths so both produce identical
 * output regardless of how the rows were fetched.
 */
function buildUpdateDiffs(
  existing: EntryRow,
  proposed: { slug?: string; status?: string; data?: Record<string, unknown> }
): DiffEntry[] {
  const diffs: DiffEntry[] = []

  if (proposed.slug !== undefined && proposed.slug !== existing.slug) {
    diffs.push({
      field: 'slug',
      before: existing.slug,
      after: proposed.slug,
      action: 'update',
    })
  }

  if (proposed.status !== undefined && proposed.status !== existing.status) {
    diffs.push({
      field: 'status',
      before: existing.status,
      after: proposed.status,
      action: 'update',
    })
  }

  if (proposed.data) {
    for (const [fieldName, newValue] of Object.entries(proposed.data)) {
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
  }

  return diffs
}

/**
 * Compute diff for updateEntry command.
 *
 * Fetches the current entry and compares each field in the payload.
 */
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
    // Entry not found - return empty diff (command will fail on execution)
    return []
  }

  return buildUpdateDiffs(existing, { slug, status, data })
}

/**
 * Compute diff for deleteEntry command.
 *
 * All fields are 'remove' diffs (after: null).
 */
async function computeDeleteEntryDiff(
  ctx: CommandContext,
  payload: Record<string, unknown>
): Promise<DiffEntry[]> {
  const { entryId } = payload as { entryId: string }

  const existing = await entriesRepository.findById(ctx.db, entryId, ctx.tenantScope)
  if (!existing) {
    return []
  }

  const diffs: DiffEntry[] = []

  // Status removed
  diffs.push({
    field: 'status',
    before: existing.status,
    after: null,
    action: 'remove',
  })

  // Slug removed
  diffs.push({
    field: 'slug',
    before: existing.slug,
    after: null,
    action: 'remove',
  })

  // All data fields removed
  for (const [fieldName, value] of Object.entries(existing.data)) {
    diffs.push({
      field: fieldName,
      before: value,
      after: null,
      action: 'remove',
    })
  }

  return diffs
}

/**
 * Compute diff for bulkUpdate command.
 *
 * Fetches all target entries and computes diffs for each.
 * Returns a combined list of diffs with field names prefixed by entry ID.
 */
async function computeBulkUpdateDiff(
  ctx: CommandContext,
  payload: Record<string, unknown>
): Promise<DiffEntry[]> {
  const { entryIds, updates } = payload as {
    entryIds: string[]
    updates: { status?: string; data?: Record<string, unknown> }
  }

  const boundError = diffBoundsError('bulkUpdate', payload)
  if (boundError) throw boundError

  const allDiffs: DiffEntry[] = []

  // DV-01: one batched read for the whole id list instead of N sequential
  // round trips. Same capability probe as handleBulkUpdate (entry-handlers.ts
  // QRY-02), which also keeps doubles that only implement findById working.
  const prefetched =
    typeof entriesRepository.findByIds === 'function' ? await loadBulkEntries(ctx, entryIds) : null

  for (const entryId of entryIds) {
    const existing = prefetched
      ? prefetched.get(entryId)
      : await entriesRepository.findById(ctx.db, entryId, ctx.tenantScope)
    if (!existing) continue

    // Prefix field names with entry ID for disambiguation
    for (const diff of buildUpdateDiffs(existing, updates)) {
      allDiffs.push({ ...diff, field: `[${entryId}].${diff.field}` })
    }
  }

  return allDiffs
}

async function loadBulkEntries(ctx: CommandContext, entryIds: string[]): Promise<Map<string, EntryRow>> {
  const rows = await entriesRepository.findByIds(ctx.db, entryIds, ctx.tenantScope)
  return new Map(rows.map((row) => [row.id, row]))
}

/**
 * Compute diff for updateSingleton command.
 *
 * Finds the singleton entry and computes an update diff.
 * If no entry exists, computes a create diff.
 */
async function computeUpdateSingletonDiff(
  ctx: CommandContext,
  payload: Record<string, unknown>
): Promise<DiffEntry[]> {
  const { collectionId, data } = payload as {
    collectionId: string
    data: Record<string, unknown>
  }

  // Find existing singleton entry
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
    // Singleton exists - compute update diff
    return computeUpdateEntryDiff(ctx, {
      entryId: existing.id,
      data,
    })
  }

  // No singleton exists - compute create diff
  return computeCreateEntryDiff(ctx, {
    collectionId,
    data,
    status: 'draft',
  })
}

/**
 * Compute diff for linkRelation command.
 *
 * Returns a single 'add' diff for the relation.
 */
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

/**
 * Compute diff for unlinkRelation command.
 *
 * Returns a single 'remove' diff for the relation.
 */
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

/**
 * Compute diff for publishNow command.
 *
 * Returns a single 'update' diff for the status field.
 */
async function computePublishNowDiff(
  ctx: CommandContext,
  payload: Record<string, unknown>
): Promise<DiffEntry[]> {
  const { entryId } = payload as { entryId: string }

  const existing = await entriesRepository.findById(ctx.db, entryId, ctx.tenantScope)
  if (!existing) {
    return []
  }

  return [
    {
      field: 'status',
      before: existing.status,
      after: 'published',
      action: 'update',
    },
  ]
}

/**
 * Compute diff for unpublishNow command.
 *
 * Returns a single 'update' diff for the status field.
 */
async function computeUnpublishNowDiff(
  ctx: CommandContext,
  payload: Record<string, unknown>
): Promise<DiffEntry[]> {
  const { entryId } = payload as { entryId: string }

  const existing = await entriesRepository.findById(ctx.db, entryId, ctx.tenantScope)
  if (!existing) {
    return []
  }

  return [
    {
      field: 'status',
      before: existing.status,
      after: 'draft',
      action: 'update',
    },
  ]
}
