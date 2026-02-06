import type { Database } from '@/database/db'
import { collectionsRepository } from '@/collections/collections.repository'
import { entriesRepository, type EntryRow, type EntryFilters } from './entries.repository'

/** Result types for service operations. */
export type ServiceResult<T> =
  | { success: true; data: T }
  | { success: false; error: { code: string; message: string } }

/** Valid entry status values. */
const VALID_STATUSES = ['draft', 'scheduled', 'published', 'archived'] as const

/** Input for creating an entry. */
export interface CreateEntryInput {
  collectionId: string
  slug?: string
  status?: string
  data: Record<string, unknown>
}

/** Input for updating an entry. */
export interface UpdateEntryInput {
  slug?: string
  status?: string
  data?: Record<string, unknown>
}

/**
 * Convert a string into a URL-friendly slug.
 */
function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
}

/**
 * Try to derive a slug from entry data fields.
 * Looks for a "title" or "name" field to auto-generate from.
 */
function deriveSlugFromData(data: Record<string, unknown>): string | null {
  const candidate = data['title'] ?? data['name']
  if (typeof candidate === 'string' && candidate.length > 0) {
    return slugify(candidate)
  }
  return null
}

/**
 * Business logic layer for entries.
 *
 * Orchestrates repository calls with collection validation,
 * version management, slug generation, and error handling.
 */
export const entriesService = {
  /** List entries with optional filtering and pagination. */
  async findAll(
    db: Database,
    filters: EntryFilters = {},
  ): Promise<ServiceResult<{ entries: EntryRow[]; total: number; page: number; perPage: number }>> {
    // If collectionId is specified, validate it exists
    if (filters.collectionId) {
      const collection = await collectionsRepository.findById(db, filters.collectionId)
      if (!collection) {
        return {
          success: false,
          error: { code: 'NOT_FOUND', message: `Collection '${filters.collectionId}' not found` },
        }
      }
    }

    // Validate status filter if provided
    if (filters.status && !VALID_STATUSES.includes(filters.status as typeof VALID_STATUSES[number])) {
      return {
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: `Invalid status '${filters.status}'. Valid values: ${VALID_STATUSES.join(', ')}`,
        },
      }
    }

    const page = filters.page ?? 1
    const perPage = filters.perPage ?? 20
    const { rows, total } = await entriesRepository.findAll(db, { ...filters, page, perPage })

    return {
      success: true,
      data: { entries: rows, total, page, perPage },
    }
  },

  /** Get an entry by ID. */
  async findById(db: Database, id: string): Promise<ServiceResult<EntryRow>> {
    const entry = await entriesRepository.findById(db, id)
    if (!entry) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Entry '${id}' not found` },
      }
    }
    return { success: true, data: entry }
  },

  /** Create a new entry with auto-generated slug and ID. */
  async create(db: Database, input: CreateEntryInput, userId?: string): Promise<ServiceResult<EntryRow>> {
    // Validate collection exists
    const collection = await collectionsRepository.findById(db, input.collectionId)
    if (!collection) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Collection '${input.collectionId}' not found` },
      }
    }

    // Validate status if provided
    const status = input.status ?? 'draft'
    if (!VALID_STATUSES.includes(status as typeof VALID_STATUSES[number])) {
      return {
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: `Invalid status '${status}'. Valid values: ${VALID_STATUSES.join(', ')}`,
        },
      }
    }

    // Generate slug: use provided slug, derive from data, or generate UUID-based
    let slug = input.slug ? slugify(input.slug) : deriveSlugFromData(input.data)
    if (!slug) {
      slug = crypto.randomUUID().slice(0, 8)
    }

    // Check for slug conflicts within the collection and append a number if needed
    let finalSlug = slug
    let suffix = 1
    while (await entriesRepository.findByCollectionAndSlug(db, input.collectionId, finalSlug)) {
      finalSlug = `${slug}-${suffix}`
      suffix++
    }

    const now = new Date().toISOString()
    const id = crypto.randomUUID()

    const row = await entriesRepository.create(db, {
      id,
      collectionId: input.collectionId,
      slug: finalSlug,
      status,
      data: input.data,
      version: 1,
      createdAt: now,
      updatedAt: now,
    })

    return { success: true, data: row }
  },

  /** Update an existing entry by ID. Increments version and creates a snapshot. */
  async update(
    db: Database,
    id: string,
    input: UpdateEntryInput,
    userId?: string,
  ): Promise<ServiceResult<EntryRow>> {
    const existing = await entriesRepository.findById(db, id)
    if (!existing) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Entry '${id}' not found` },
      }
    }

    // Validate status if provided
    if (input.status && !VALID_STATUSES.includes(input.status as typeof VALID_STATUSES[number])) {
      return {
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: `Invalid status '${input.status}'. Valid values: ${VALID_STATUSES.join(', ')}`,
        },
      }
    }

    // Check slug uniqueness if changing slug
    if (input.slug && input.slug !== existing.slug) {
      const slugified = slugify(input.slug)
      const conflict = await entriesRepository.findByCollectionAndSlug(
        db,
        existing.collectionId,
        slugified,
      )
      if (conflict && conflict.id !== id) {
        return {
          success: false,
          error: {
            code: 'DUPLICATE_SLUG',
            message: `Slug '${slugified}' already exists in this collection`,
          },
        }
      }
      input.slug = slugified
    }

    const now = new Date().toISOString()
    const newVersion = existing.version + 1

    // Create version snapshot of previous state
    await entriesRepository.createVersion(db, {
      id: crypto.randomUUID(),
      entryId: id,
      version: existing.version,
      data: existing.data,
      createdBy: userId ?? null,
      createdAt: now,
    })

    // Update the entry with incremented version
    const updated = await entriesRepository.update(db, id, {
      ...input,
      version: newVersion,
      updatedAt: now,
    })

    if (!updated) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Entry '${id}' not found` },
      }
    }

    return { success: true, data: updated }
  },

  /** Delete an entry by ID. */
  async deleteById(db: Database, id: string): Promise<ServiceResult<{ id: string }>> {
    const deleted = await entriesRepository.deleteById(db, id)
    if (!deleted) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Entry '${id}' not found` },
      }
    }
    return { success: true, data: { id } }
  },
}
