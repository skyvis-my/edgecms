import type { Database } from '@/database/db'
import type { ServiceResult } from '@/shared/types/result'
import { slugify } from '@/shared/utils/slugify'
import { type CollectionRow, collectionsRepository } from './collections.repository'

/** Input for creating a collection. */
export interface CreateCollectionInput {
  name: string
  slug?: string
  singleton?: boolean
  fields: Array<{
    name: string
    type: string
    required: boolean
    localizable: boolean
    options?: Record<string, unknown>
  }>
  defaultLocale?: string
  supportedLocales?: string[]
}

/** Input for updating a collection. */
export interface UpdateCollectionInput {
  name?: string
  singleton?: boolean
  fields?: Array<{
    name: string
    type: string
    required: boolean
    localizable: boolean
    options?: Record<string, unknown>
  }>
  defaultLocale?: string
  supportedLocales?: string[]
}

/**
 * Business logic layer for collections.
 *
 * Orchestrates repository calls with validation, slug generation,
 * and error handling.
 */
export const collectionsService = {
  /** List all collections. */
  async findAll(db: Database, tenantId?: string): Promise<ServiceResult<CollectionRow[]>> {
    const data = tenantId
      ? await collectionsRepository.findAll(db, tenantId)
      : await collectionsRepository.findAll(db)
    return { success: true, data }
  },

  /** Get a collection by ID or slug. */
  async findByIdOrSlug(
    db: Database,
    idOrSlug: string,
    tenantId?: string
  ): Promise<ServiceResult<CollectionRow>> {
    // Try by ID first, then by slug
    const byId = tenantId
      ? await collectionsRepository.findById(db, idOrSlug, tenantId)
      : await collectionsRepository.findById(db, idOrSlug)
    if (byId) return { success: true, data: byId }

    const bySlug = tenantId
      ? await collectionsRepository.findBySlug(db, idOrSlug, tenantId)
      : await collectionsRepository.findBySlug(db, idOrSlug)
    if (bySlug) return { success: true, data: bySlug }

    return {
      success: false,
      error: { code: 'NOT_FOUND', message: `Collection '${idOrSlug}' not found` },
    }
  },

  /** Create a new collection with auto-generated slug and ID. */
  async create(
    db: Database,
    input: CreateCollectionInput,
    tenantId?: string
  ): Promise<ServiceResult<CollectionRow>> {
    // Generate slug from explicit slug (if provided) or from name.
    const baseSlug = slugify(input.slug ?? input.name)
    if (!baseSlug) {
      return {
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'Name or slug must produce a valid slug' },
      }
    }

    // Validate locale configuration
    const defaultLocale = input.defaultLocale ?? 'en'
    const supportedLocales = input.supportedLocales ?? ['en']

    if (!defaultLocale || defaultLocale.trim().length === 0) {
      return {
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'defaultLocale must be a non-empty string' },
      }
    }

    if (!supportedLocales || supportedLocales.length === 0) {
      return {
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'supportedLocales must be a non-empty array',
        },
      }
    }

    if (!supportedLocales.includes(defaultLocale)) {
      return {
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: `defaultLocale '${defaultLocale}' must be included in supportedLocales`,
        },
      }
    }

    // Resolve slug conflict with one query instead of sequential lookups.
    const existingSlugs = new Set(await collectionsRepository.findSlugsByPrefix(db, baseSlug, tenantId))
    let slug = baseSlug
    if (existingSlugs.has(baseSlug)) {
      let suffix = 1
      while (existingSlugs.has(`${baseSlug}-${suffix}`)) {
        suffix++
      }
      slug = `${baseSlug}-${suffix}`
    }

    const now = new Date().toISOString()
    const id = crypto.randomUUID()

    const row = await collectionsRepository.create(db, {
      id,
      tenantId: tenantId ?? 'global',
      name: input.name,
      slug,
      singleton: input.singleton ?? false,
      fields: input.fields,
      defaultLocale,
      supportedLocales,
      createdAt: now,
      updatedAt: now,
    })

    return { success: true, data: row }
  },

  /** Update an existing collection by ID. */
  async update(
    db: Database,
    id: string,
    input: UpdateCollectionInput,
    tenantId?: string
  ): Promise<ServiceResult<CollectionRow>> {
    const existing = tenantId
      ? await collectionsRepository.findById(db, id, tenantId)
      : await collectionsRepository.findById(db, id)
    if (!existing) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Collection '${id}' not found` },
      }
    }

    // Validate locale configuration if being updated
    const defaultLocale = input.defaultLocale ?? existing.defaultLocale
    const supportedLocales = input.supportedLocales ?? existing.supportedLocales

    if (input.defaultLocale !== undefined) {
      if (!input.defaultLocale || input.defaultLocale.trim().length === 0) {
        return {
          success: false,
          error: { code: 'VALIDATION_ERROR', message: 'defaultLocale must be a non-empty string' },
        }
      }
    }

    if (input.supportedLocales !== undefined) {
      if (!input.supportedLocales || input.supportedLocales.length === 0) {
        return {
          success: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: 'supportedLocales must be a non-empty array',
          },
        }
      }
    }

    if (!supportedLocales.includes(defaultLocale)) {
      return {
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: `defaultLocale '${defaultLocale}' must be included in supportedLocales`,
        },
      }
    }

    const now = new Date().toISOString()
    const updated = tenantId
      ? await collectionsRepository.update(
          db,
          id,
          {
            ...input,
            updatedAt: now,
          },
          tenantId
        )
      : await collectionsRepository.update(db, id, {
          ...input,
          updatedAt: now,
        })

    if (!updated) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Collection '${id}' not found` },
      }
    }

    return { success: true, data: updated }
  },

  /** Delete a collection by ID. */
  async deleteById(
    db: Database,
    id: string,
    tenantId?: string
  ): Promise<ServiceResult<{ id: string }>> {
    const deleted = tenantId
      ? await collectionsRepository.deleteById(db, id, tenantId)
      : await collectionsRepository.deleteById(db, id)
    if (!deleted) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Collection '${id}' not found` },
      }
    }
    return { success: true, data: { id } }
  },
}
