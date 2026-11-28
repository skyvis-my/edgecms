import type { ServiceResult } from '@/shared/types/result'
import type { Database } from '@/database/db'
import { collectionsRepository } from '@/collections/collections.repository'
import { entriesRepository } from '@/entries/entries.repository'
import { type RelationRow, relationsRepository } from './relations.repository'

type RelationType = (typeof VALID_RELATION_TYPES)[number]

const VALID_RELATION_TYPES = ['one-to-one', 'one-to-many', 'many-to-many'] as const

interface LinkRelationInput {
  sourceEntryId: string
  targetEntryId: string
  sourceCollectionId: string
  targetCollectionId: string
  relationType: RelationType
  fieldName: string
  sortOrder?: number
}

interface UnlinkRelationInput {
  sourceEntryId: string
  targetEntryId: string
  fieldName: string
}

async function checkLinkPreconditions(
  db: Database,
  params: LinkRelationInput,
  tenantId?: string
): Promise<ServiceResult<never> | null> {
  const [sourceEntry, targetEntry] = await Promise.all([
    entriesRepository.findById(db, params.sourceEntryId, tenantId),
    entriesRepository.findById(db, params.targetEntryId, tenantId),
  ])
  if (!sourceEntry) {
    return {
      success: false,
      error: { code: 'NOT_FOUND', message: `Source entry '${params.sourceEntryId}' not found` },
    }
  }
  if (!targetEntry) {
    return {
      success: false,
      error: { code: 'NOT_FOUND', message: `Target entry '${params.targetEntryId}' not found` },
    }
  }
  return null
}

async function tenantOfSourceCollection(
  db: Database,
  params: LinkRelationInput,
  tenantId?: string
): Promise<string | undefined> {
  if (tenantId) return undefined
  const sourceCollection = await collectionsRepository.findById(db, params.sourceCollectionId)
  return sourceCollection?.tenantId
}

function oneToOneViolation(fieldName: string): ServiceResult<never> {
  return {
    success: false,
    error: {
      code: 'CARDINALITY_VIOLATION',
      message: `One-to-one relation: field '${fieldName}' already has a relation`,
    },
  }
}

export const relationsService = {
  async link(db: Database, params: LinkRelationInput, tenantId?: string): Promise<ServiceResult<RelationRow>> {
    if (!VALID_RELATION_TYPES.includes(params.relationType)) {
      return {
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: `Invalid relation type '${params.relationType}'. Valid values: ${VALID_RELATION_TYPES.join(', ')}`,
        },
      }
    }

    const precondition = await checkLinkPreconditions(db, params, tenantId)
    if (precondition) return precondition

    const resolvedTenant = tenantId ?? (await tenantOfSourceCollection(db, params, tenantId)) ?? 'global'

    if (params.relationType === 'one-to-one') {
      const existingCount = await relationsRepository.countBySourceEntryAndField(
        db,
        params.sourceEntryId,
        params.fieldName,
        resolvedTenant
      )
      if (existingCount > 0) {
        return oneToOneViolation(params.fieldName)
      }
    }

    const now = new Date().toISOString()

    try {
      const relation = await relationsRepository.link(db, {
        id: crypto.randomUUID(),
        tenantId: resolvedTenant,
        sourceEntryId: params.sourceEntryId,
        targetEntryId: params.targetEntryId,
        sourceCollectionId: params.sourceCollectionId,
        targetCollectionId: params.targetCollectionId,
        relationType: params.relationType,
        fieldName: params.fieldName,
        sortOrder: params.sortOrder ?? 0,
        createdAt: now,
        updatedAt: now,
      })

      return { success: true, data: relation }
    } catch (error) {
      if (error instanceof Error && error.message.includes('UNIQUE constraint failed')) {
        if (params.relationType === 'one-to-one') {
          return oneToOneViolation(params.fieldName)
        }
        return {
          success: false,
          error: {
            code: 'DUPLICATE_RELATION',
            message: 'This relation already exists',
          },
        }
      }
      throw error
    }
  },

  async unlink(
    db: Database,
    params: UnlinkRelationInput,
    tenantId?: string
  ): Promise<ServiceResult<{ deleted: boolean }>> {
    if (tenantId) {
      const source = await entriesRepository.findById(db, params.sourceEntryId, tenantId)
      if (!source) {
        return {
          success: false,
          error: { code: 'NOT_FOUND', message: 'Relation not found' },
        }
      }
    }
    const deleted = await relationsRepository.unlinkByEntries(
      db,
      params.sourceEntryId,
      params.targetEntryId,
      params.fieldName,
      tenantId
    )

    if (!deleted) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: 'Relation not found' },
      }
    }

    return { success: true, data: { deleted: true } }
  },

  async getRelationsForEntry(
    db: Database,
    entryId: string,
    fieldName?: string,
    tenantId?: string
  ): Promise<ServiceResult<RelationRow[]>> {
    const relations = await relationsRepository.findBySourceEntry(db, entryId, fieldName, tenantId)
    return { success: true, data: relations }
  },

  async getRelationsForTarget(
    db: Database,
    targetEntryId: string,
    tenantId?: string
  ): Promise<ServiceResult<RelationRow[]>> {
    const relations = await relationsRepository.findByTargetEntry(db, targetEntryId, tenantId)
    return { success: true, data: relations }
  },
}
