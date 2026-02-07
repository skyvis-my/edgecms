import { entriesRepository } from '@/entries/entries.repository'
import { entriesService } from '@/entries/entries.service'
import type { CommandHandler } from '../engine'

/**
 * Handle createEntry command.
 *
 * Delegates to the entries service to create a new entry,
 * producing an audit entry for the creation.
 */
export const handleCreateEntry: CommandHandler = async (ctx, payload) => {
  const { collectionId, slug, status, data } = payload as {
    collectionId: string
    slug?: string
    status?: string
    data: Record<string, unknown>
  }

  const result = await entriesService.create(
    ctx.db,
    { collectionId, slug, status, data },
    ctx.actor.userId
  )

  if (!result.success) {
    return { success: false, error: result.error }
  }

  return {
    success: true,
    data: result.data as unknown as Record<string, unknown>,
    auditEntries: [
      {
        entityType: 'entry',
        entityId: result.data.id,
        action: 'create',
        changes: { collectionId, slug: result.data.slug, status: result.data.status, data },
      },
    ],
  }
}

/**
 * Handle updateEntry command.
 *
 * Supports optimistic concurrency via version checking.
 * Computes field-level changes for the audit trail.
 */
export const handleUpdateEntry: CommandHandler = async (ctx, payload, optimisticVersion) => {
  const { entryId, slug, status, data } = payload as {
    entryId: string
    slug?: string
    status?: string
    data?: Record<string, unknown>
  }

  // Optimistic version check
  if (optimisticVersion !== undefined) {
    const existing = await entriesRepository.findById(ctx.db, entryId)
    if (!existing) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Entry '${entryId}' not found` },
      }
    }
    if (existing.version !== optimisticVersion) {
      const conflictingFields = data ? Object.keys(data) : []
      return {
        success: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: `Expected version ${optimisticVersion} but found ${existing.version}`,
        },
        data: {
          entry: existing,
          version: existing.version,
          conflictingFields,
        },
      }
    }
  }

  const result = await entriesService.update(
    ctx.db,
    entryId,
    { slug, status, data },
    ctx.actor.userId
  )

  if (!result.success) {
    return { success: false, error: result.error }
  }

  // Compute field-level changes for audit
  const changes: Record<string, unknown> = {}
  if (slug !== undefined) changes.slug = slug
  if (status !== undefined) changes.status = status
  if (data !== undefined) changes.data = data

  return {
    success: true,
    data: result.data as unknown as Record<string, unknown>,
    auditEntries: [
      {
        entityType: 'entry',
        entityId: entryId,
        action: 'update',
        changes,
      },
    ],
  }
}

/**
 * Handle deleteEntry command.
 *
 * Delegates to the entries service to soft/hard delete.
 */
export const handleDeleteEntry: CommandHandler = async (ctx, payload) => {
  const { entryId } = payload as { entryId: string }

  const result = await entriesService.deleteById(ctx.db, entryId)

  if (!result.success) {
    return { success: false, error: result.error }
  }

  return {
    success: true,
    data: result.data as unknown as Record<string, unknown>,
    auditEntries: [
      {
        entityType: 'entry',
        entityId: entryId,
        action: 'delete',
      },
    ],
  }
}

/**
 * Handle bulkUpdate command.
 *
 * Iterates over entry IDs and applies the same updates to each.
 * Produces one audit entry per updated entry.
 */
export const handleBulkUpdate: CommandHandler = async (ctx, payload) => {
  const { entryIds, updates } = payload as {
    entryIds: string[]
    updates: { status?: string; data?: Record<string, unknown> }
  }

  const results: Record<string, unknown>[] = []
  const auditEntries: Array<{
    entityType: string
    entityId: string
    action: string
    changes?: Record<string, unknown>
  }> = []
  const errors: Array<{ entryId: string; error: { code: string; message: string } }> = []

  for (const entryId of entryIds) {
    const result = await entriesService.update(ctx.db, entryId, updates, ctx.actor.userId)
    if (result.success) {
      results.push(result.data as unknown as Record<string, unknown>)
      auditEntries.push({
        entityType: 'entry',
        entityId: entryId,
        action: 'update',
        changes: updates as Record<string, unknown>,
      })
    } else {
      errors.push({ entryId, error: result.error })
    }
  }

  if (errors.length > 0 && results.length === 0) {
    return {
      success: false,
      error: {
        code: 'BULK_UPDATE_FAILED',
        message: `All ${errors.length} updates failed. First error: ${errors[0]?.error.message}`,
      },
    }
  }

  return {
    success: true,
    data: {
      updated: results,
      errors,
      totalUpdated: results.length,
      totalFailed: errors.length,
    },
    auditEntries,
  }
}

/**
 * Handle updateSingleton command.
 *
 * Singletons have exactly one entry per collection. If no entry exists yet,
 * one is created. Otherwise the existing entry is updated.
 */
export const handleUpdateSingleton: CommandHandler = async (ctx, payload) => {
  const { collectionId, data } = payload as {
    collectionId: string
    data: Record<string, unknown>
  }

  // Find existing entry for this singleton collection
  const listResult = await entriesService.findAll(ctx.db, { collectionId, page: 1, perPage: 1 })
  if (!listResult.success) {
    return { success: false, error: listResult.error }
  }

  const existingEntry = listResult.data.entries[0]

  if (existingEntry) {
    // Update existing singleton entry
    const result = await entriesService.update(ctx.db, existingEntry.id, { data }, ctx.actor.userId)
    if (!result.success) {
      return { success: false, error: result.error }
    }

    return {
      success: true,
      data: result.data as unknown as Record<string, unknown>,
      auditEntries: [
        {
          entityType: 'entry',
          entityId: existingEntry.id,
          action: 'update',
          changes: { data },
        },
      ],
    }
  }

  // Create new singleton entry
  const result = await entriesService.create(
    ctx.db,
    { collectionId, data, status: 'draft' },
    ctx.actor.userId
  )
  if (!result.success) {
    return { success: false, error: result.error }
  }

  return {
    success: true,
    data: result.data as unknown as Record<string, unknown>,
    auditEntries: [
      {
        entityType: 'entry',
        entityId: result.data.id,
        action: 'create',
        changes: { collectionId, data },
      },
    ],
  }
}
