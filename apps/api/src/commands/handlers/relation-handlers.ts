import { relationsService } from '@/relations/relations.service'
import type { CommandHandler } from '../engine'

export const handleLinkRelation: CommandHandler = async (ctx, payload) => {
  const {
    sourceEntryId,
    targetEntryId,
    sourceCollectionId,
    targetCollectionId,
    relationType,
    fieldName,
    sortOrder,
  } = payload as {
    sourceEntryId: string
    targetEntryId: string
    sourceCollectionId: string
    targetCollectionId: string
    relationType: 'one-to-one' | 'one-to-many' | 'many-to-many'
    fieldName: string
    sortOrder?: number
  }

  const tenantId =
    ctx.tenantScope ??
    (ctx.syncChannel && ctx.syncChannel !== 'global' ? ctx.syncChannel : undefined)

  const result = await relationsService.link(
    ctx.db,
    {
      sourceEntryId,
      targetEntryId,
      sourceCollectionId,
      targetCollectionId,
      relationType,
      fieldName,
      sortOrder,
    },
    ...(tenantId ? [tenantId] : [])
  )

  if (!result.success) {
    return { success: false, error: result.error }
  }

  return {
    success: true,
    data: result.data as unknown as Record<string, unknown>,
    auditEntries: [
      {
        entityType: 'relation',
        entityId: result.data.id,
        action: 'link',
        // R5 P2 #41: full relation row (old hand-built changes omitted `id`,
        // so sync pull upserts keyed on undefined and dropped the row).
        changes: result.data as unknown as Record<string, unknown>,
      },
    ],
  }
}

export const handleUnlinkRelation: CommandHandler = async (ctx, payload) => {
  const { sourceEntryId, targetEntryId, fieldName } = payload as {
    sourceEntryId: string
    targetEntryId: string
    fieldName: string
  }

  const tenantId =
    ctx.tenantScope ??
    (ctx.syncChannel && ctx.syncChannel !== 'global' ? ctx.syncChannel : undefined)

  const result = await relationsService.unlink(
    ctx.db,
    {
      sourceEntryId,
      targetEntryId,
      fieldName,
    },
    ...(tenantId ? [tenantId] : [])
  )

  if (!result.success) {
    return { success: false, error: result.error }
  }

  return {
    success: true,
    data: result.data as unknown as Record<string, unknown>,
    auditEntries: [
      {
        entityType: 'relation',
        entityId: `${sourceEntryId}:${fieldName}:${targetEntryId}`,
        action: 'unlink',
        changes: { sourceEntryId, targetEntryId, fieldName },
      },
    ],
  }
}
