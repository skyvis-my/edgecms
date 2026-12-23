import type { ServiceResult } from '@/shared/types/result'
import type { Database } from '@/database/db'
import { collectionsRepository } from '@/collections/collections.repository'
import { entriesRepository } from '@/entries/entries.repository'
import { entriesService } from '@/entries/entries.service'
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
  const [sourceEntry, targetEntry, sourceCollection] = await Promise.all([
    entriesRepository.findById(db, params.sourceEntryId, tenantId),
    entriesRepository.findById(db, params.targetEntryId, tenantId),
    collectionsRepository.findById(db, params.sourceCollectionId, tenantId),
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
  if (!sourceCollection) {
    return {
      success: false,
      error: { code: 'NOT_FOUND', message: `Source collection '${params.sourceCollectionId}' not found` },
    }
  }

  // The declared collections must match the entries' actual collections,
  // otherwise field validation below could be bypassed with a forged id.
  if (sourceEntry.collectionId !== params.sourceCollectionId) {
    return {
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: `Source entry '${params.sourceEntryId}' does not belong to collection '${params.sourceCollectionId}'`,
      },
    }
  }
  if (targetEntry.collectionId !== params.targetCollectionId) {
    return {
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: `Target entry '${params.targetEntryId}' does not belong to collection '${params.targetCollectionId}'`,
      },
    }
  }

  // fieldName must be a declared relation field on the source collection,
  // configured for the claimed target collection and cardinality.
  const fieldDefs = (sourceCollection.fields ?? []) as Array<{
    name: string
    type: string
      localizable?: boolean
    options?: Record<string, unknown>
  }>
  const fieldDef = fieldDefs.find((f) => f.name === params.fieldName)
  if (!fieldDef || fieldDef.type !== 'relation') {
    return {
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: `Field '${params.fieldName}' is not a relation field on collection '${params.sourceCollectionId}'`,
      },
    }
  }
  // R10 P1-05 (MAIN parity): localizable relation rows mirror entry data
    // locale maps; a direct link would diverge and be pruned on next save.
    if (fieldDef.localizable) {
      return {
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: `Field '${params.fieldName}' is localizable; manage its relations through the entry's locale values`,
        },
      }
    }
    const configuredTargetId = fieldDef.options?.targetCollectionId
  const configuredSlug = fieldDef.options?.targetCollectionSlug
  let configuredTarget: string | undefined =
    typeof configuredTargetId === 'string' && configuredTargetId.length > 0
      ? configuredTargetId
      : undefined
  if (!configuredTarget && typeof configuredSlug === 'string' && configuredSlug.length > 0) {
    const target = await collectionsRepository.findBySlug(
      db,
      configuredSlug,
      tenantId ?? sourceCollection.tenantId
    )
    configuredTarget = target?.id
  }
  if (!configuredTarget || configuredTarget !== params.targetCollectionId) {
    return {
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: `Field '${params.fieldName}' targets collection '${String(configuredTarget)}', not '${params.targetCollectionId}'`,
      },
    }
  }
  const configuredRelationType = fieldDef.options?.relationType
  if (
    typeof configuredRelationType === 'string' &&
    configuredRelationType.length > 0 &&
    configuredRelationType !== params.relationType
  ) {
    return {
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: `Field '${params.fieldName}' is configured as '${configuredRelationType}', not '${params.relationType}'`,
      },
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


function relationDataReferences(
  data: Record<string, unknown> | null | undefined,
  fieldName: string,
  targetId: string
): boolean {
  const value = data?.[fieldName]
  if (Array.isArray(value)) return value.includes(targetId)
  return value === targetId
}

function withRelationLinked(
  data: Record<string, unknown> | null | undefined,
  fieldName: string,
  targetId: string,
  relationType: string
): Record<string, unknown> {
  const next = { ...((data as Record<string, unknown> | null) ?? {}) }
  const current = next[fieldName]
  if (relationType === 'one-to-one') {
    next[fieldName] = targetId
  } else if (Array.isArray(current)) {
    next[fieldName] = current.includes(targetId) ? current : [...current, targetId]
  } else if (typeof current === 'string' && current.length > 0) {
    next[fieldName] = [current, targetId]
  } else {
    next[fieldName] = [targetId]
  }
  return next
}

function withRelationUnlinked(
  data: Record<string, unknown> | null | undefined,
  fieldName: string,
  targetId: string
): Record<string, unknown> {
  const next = { ...((data as Record<string, unknown> | null) ?? {}) }
  const current = next[fieldName]
  if (Array.isArray(current)) {
    next[fieldName] = current.filter((value) => value !== targetId)
  } else if (current === targetId) {
    // R37 P1-2: explicit null — key deletion is resurrected by the
    // R36 patch merge over stored data; null propagates and sync prunes.
    next[fieldName] = null
  }
  return next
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

    const resolvedTenant = tenantId ?? (await tenantOfSourceCollection(db, params, tenantId))
    if (!resolvedTenant) {
      return {
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'Tenant scope is required to link relations' },
      }
    }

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

    const sourceEntryForLink = await entriesRepository.findById(
      db,
      params.sourceEntryId,
      tenantId
    )
    if (!sourceEntryForLink) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Source entry '${params.sourceEntryId}' not found` },
      }
    }

    // R36 P2-6: relation rows mirror entry data (reconciled on every entry
    // write), so a row-only link diverged and the next save pruned it.
    // Rewrite the source data through the versioned CAS update (snapshot +
    // changelog + row sync); already-linked data repairs via direct insert.
    const alreadyInData = relationDataReferences(
      sourceEntryForLink.data,
      params.fieldName,
      params.targetEntryId
    )
    if (!alreadyInData) {
      const updated = await entriesService.update(
        db,
        params.sourceEntryId,
        {
          data: withRelationLinked(
            sourceEntryForLink.data,
            params.fieldName,
            params.targetEntryId,
            params.relationType
          ),
        },
        undefined,
        sourceEntryForLink.version,
        resolvedTenant
      )
      if (!updated.success) return updated
      const linkedRows = await relationsRepository.findBySourceEntryAndField(
        db,
        params.sourceEntryId,
        params.fieldName,
        resolvedTenant
      )
      const relation = linkedRows.find((r) => r.targetEntryId === params.targetEntryId)
      if (!relation) {
        return {
          success: false,
          error: { code: 'INTERNAL_ERROR', message: 'Relation link was not persisted' },
        }
      }
      return { success: true, data: relation }
    }

    const now = new Date().toISOString()

    try {
      // R40 PE-67: unspecified order appends after existing links instead
      // of colliding at 0 (UUID tiebreak made the order arbitrary).
      const existingLinks = await relationsRepository.findBySourceEntry(
        db,
        params.sourceEntryId,
        params.fieldName,
        resolvedTenant
      )
      const nextSortOrder =
        existingLinks.reduce((max, r) => Math.max(max, r.sortOrder ?? 0), -1) + 1
      const relation = await relationsRepository.link(db, {
        id: crypto.randomUUID(),
        tenantId: resolvedTenant,
        sourceEntryId: params.sourceEntryId,
        targetEntryId: params.targetEntryId,
        sourceCollectionId: params.sourceCollectionId,
        targetCollectionId: params.targetCollectionId,
        relationType: params.relationType,
        fieldName: params.fieldName,
        sortOrder: params.sortOrder ?? nextSortOrder,
        createdAt: now,
        updatedAt: now,
      })

      return { success: true, data: relation }
    } catch (error) {
      if (error instanceof Error && error.message.includes('UNIQUE constraint failed')) {
        if (params.relationType === 'one-to-one') {
          return oneToOneViolation(params.fieldName)
        }
        // R36 P2-6: UNIQUE on an already-linked pair is idempotent success.
        const linkedRows = await relationsRepository.findBySourceEntryAndField(
          db,
          params.sourceEntryId,
          params.fieldName,
          resolvedTenant
        )
        const existingRelation = linkedRows.find(
          (r) => r.targetEntryId === params.targetEntryId
        )
        if (existingRelation) return { success: true, data: existingRelation }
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
    // R12 P1-7 (link parity): localizable rows mirror the union of entry
    // data locale maps — a direct unlink deletes rows a later relink can
    // never recreate, while the next save re-syncs from data. Reject here
    // too so picker reorder/remove cannot destroy rows before failing.
    const sourceEntryForGuard = await entriesRepository.findById(
      db,
      params.sourceEntryId,
      tenantId
    )
    const sourceCollection = sourceEntryForGuard
      ? await collectionsRepository.findById(db, sourceEntryForGuard.collectionId, tenantId)
      : undefined
    const unlinkFieldDef = (
      (sourceCollection?.fields as Array<{ name: string; type?: string; localizable?: boolean }> | undefined) ?? []
    ).find((f) => f.name === params.fieldName)
    if (unlinkFieldDef?.localizable) {
      return {
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: `Field '${params.fieldName}' is localizable; manage its relations through the entry's locale values`,
        },
      }
    }
    // R26 #8: fail closed — never coerce an absent scope to 'global'
    // (repo is fail-closed; the coercion silently skipped the guard
    // above for tenant-owned sources).
    const unlinkTenantScope = tenantId ?? sourceCollection?.tenantId
    if (!unlinkTenantScope) {
      return {
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'Tenant scope is required to unlink relations' },
      }
    }
    if (!sourceEntryForGuard) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: 'Relation not found' },
      }
    }
    // R36 P2-6: rewrite source data without the target through the versioned
    // update so relation rows (reconciled from data) and data stay agreed.
    const existingRows = await relationsRepository.findBySourceEntryAndField(
      db,
      params.sourceEntryId,
      params.fieldName,
      unlinkTenantScope
    )
    const rowExists = existingRows.some((r) => r.targetEntryId === params.targetEntryId)
    if (
      !rowExists &&
      !relationDataReferences(sourceEntryForGuard.data, params.fieldName, params.targetEntryId)
    ) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: 'Relation not found' },
      }
    }
    const updated = await entriesService.update(
      db,
      params.sourceEntryId,
      {
        data: withRelationUnlinked(sourceEntryForGuard.data, params.fieldName, params.targetEntryId),
      },
      undefined,
      sourceEntryForGuard.version,
      unlinkTenantScope
    )
    if (!updated.success) return updated

    return { success: true, data: { deleted: true } }
  },

  async getRelationsForEntry(
    db: Database,
    entryId: string,
    fieldName?: string,
    tenantId?: string
  ): Promise<ServiceResult<RelationRow[]>> {
    if (!tenantId) {
      return { success: false, error: { code: 'VALIDATION_ERROR', message: 'Tenant scope is required' } }
    }
    const relations = await relationsRepository.findBySourceEntry(db, entryId, fieldName, tenantId)
    return { success: true, data: relations }
  },

  async getRelationsForTarget(
    db: Database,
    targetEntryId: string,
    tenantId?: string
  ): Promise<ServiceResult<RelationRow[]>> {
    if (!tenantId) {
      return { success: false, error: { code: 'VALIDATION_ERROR', message: 'Tenant scope is required' } }
    }
    const relations = await relationsRepository.findByTargetEntry(db, targetEntryId, tenantId)
    return { success: true, data: relations }
  },
}
