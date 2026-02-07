import { collectionsRepository } from '@/collections/collections.repository'
import type { Database } from '@/database/db'
import { type EntryFilters, type EntryRow, entriesRepository } from './entries.repository'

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
  publishAt?: string | null
  unpublishAt?: string | null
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
 * If the field is localized, uses the default locale value.
 */
function deriveSlugFromData(data: Record<string, unknown>, defaultLocale?: string): string | null {
  const candidate = data.title ?? data.name

  // If the field is a string, use it directly
  if (typeof candidate === 'string' && candidate.length > 0) {
    return slugify(candidate)
  }

  // If the field is an object (localized), extract the default locale value
  if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
    const localeValue = (candidate as Record<string, unknown>)[defaultLocale ?? 'en']
    if (typeof localeValue === 'string' && localeValue.length > 0) {
      return slugify(localeValue)
    }
  }

  return null
}

/**
 * Validate that localized field data matches the collection's field definitions.
 * Ensures localizable fields store values as locale objects with valid locale keys.
 */
function validateLocalizedFields(
  data: Record<string, unknown>,
  fields: Array<{ name: string; localizable: boolean }>,
  supportedLocales: string[]
): { valid: true } | { valid: false; error: string } {
  for (const field of fields) {
    const value = data[field.name]

    // Skip if field is not present (required validation happens elsewhere)
    if (value === undefined) continue

    if (field.localizable) {
      // Localizable fields must be objects
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return {
          valid: false,
          error: `Field '${field.name}' is localizable and must be an object with locale keys (e.g., { en: "value", fr: "valeur" })`,
        }
      }

      // Validate that all locale keys are in supportedLocales
      const localeObj = value as Record<string, unknown>
      const localeKeys = Object.keys(localeObj)

      if (localeKeys.length === 0) {
        return {
          valid: false,
          error: `Field '${field.name}' is localizable but has no locale values`,
        }
      }

      for (const localeKey of localeKeys) {
        if (!supportedLocales.includes(localeKey)) {
          return {
            valid: false,
            error: `Field '${field.name}' contains unsupported locale '${localeKey}'. Supported locales: ${supportedLocales.join(', ')}`,
          }
        }
      }
    }
    // Non-localizable fields should not be objects with locale keys
    // (unless they're intentionally storing structured data like JSON field type)
    // We don't enforce this strictly as JSON fields can store arbitrary objects
  }

  return { valid: true }
}

/**
 * Flatten localized fields in entry data for a specific locale.
 * For localizable fields, extracts the value for the requested locale,
 * falling back to the default locale if not found.
 */
function flattenLocaleFields(
  data: Record<string, unknown>,
  fields: Array<{ name: string; localizable: boolean }>,
  locale: string,
  defaultLocale: string
): Record<string, unknown> {
  const flattened: Record<string, unknown> = {}

  for (const [key, value] of Object.entries(data)) {
    const fieldDef = fields.find((f) => f.name === key)

    if (fieldDef?.localizable && value && typeof value === 'object' && !Array.isArray(value)) {
      // This is a localizable field - extract the requested locale
      const localeObj = value as Record<string, unknown>
      flattened[key] = localeObj[locale] ?? localeObj[defaultLocale] ?? null
    } else {
      // Non-localizable field or field not in definition - keep as-is
      flattened[key] = value
    }
  }

  return flattened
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
    filters: EntryFilters = {}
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
    if (
      filters.status &&
      !VALID_STATUSES.includes(filters.status as (typeof VALID_STATUSES)[number])
    ) {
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

  /**
   * Get an entry by ID with optional locale flattening.
   * If locale is provided, localizable fields are flattened to show only that locale's values.
   */
  async findByIdWithLocale(
    db: Database,
    id: string,
    locale?: string
  ): Promise<ServiceResult<EntryRow>> {
    const entry = await entriesRepository.findById(db, id)
    if (!entry) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Entry '${id}' not found` },
      }
    }

    // If no locale specified, return as-is
    if (!locale) {
      return { success: true, data: entry }
    }

    // Fetch collection to get field definitions and default locale
    const collection = await collectionsRepository.findById(db, entry.collectionId)
    if (!collection) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Collection '${entry.collectionId}' not found` },
      }
    }

    // Flatten localized fields
    const flattenedData = flattenLocaleFields(
      entry.data,
      collection.fields,
      locale,
      collection.defaultLocale
    )

    return {
      success: true,
      data: {
        ...entry,
        data: flattenedData,
      },
    }
  },

  /**
   * List entries with optional locale flattening.
   * If locale is provided, localizable fields are flattened to show only that locale's values.
   */
  async findAllWithLocale(
    db: Database,
    filters: EntryFilters & { locale?: string } = {}
  ): Promise<ServiceResult<{ entries: EntryRow[]; total: number; page: number; perPage: number }>> {
    // Extract locale from filters
    const { locale, ...entryFilters } = filters

    // Get entries using existing findAll logic
    const result = await entriesService.findAll(db, entryFilters)
    if (!result.success) {
      return result
    }

    // If no locale specified, return as-is
    if (!locale) {
      return result
    }

    // Flatten entries by locale
    // Group entries by collection to minimize collection lookups
    const collectionCache = new Map<
      string,
      Awaited<ReturnType<typeof collectionsRepository.findById>>
    >()

    const flattenedEntries = await Promise.all(
      result.data.entries.map(async (entry) => {
        // Get or fetch collection
        let collection = collectionCache.get(entry.collectionId)
        if (!collection) {
          collection = await collectionsRepository.findById(db, entry.collectionId)
          if (collection) {
            collectionCache.set(entry.collectionId, collection)
          }
        }

        if (!collection) {
          // Return entry as-is if collection not found
          return entry
        }

        // Flatten localized fields
        const flattenedData = flattenLocaleFields(
          entry.data,
          collection.fields,
          locale,
          collection.defaultLocale
        )

        return {
          ...entry,
          data: flattenedData,
        }
      })
    )

    return {
      success: true,
      data: {
        entries: flattenedEntries,
        total: result.data.total,
        page: result.data.page,
        perPage: result.data.perPage,
      },
    }
  },

  /** Create a new entry with auto-generated slug and ID. */
  async create(
    db: Database,
    input: CreateEntryInput,
    _userId?: string
  ): Promise<ServiceResult<EntryRow>> {
    // Validate collection exists
    const collection = await collectionsRepository.findById(db, input.collectionId)
    if (!collection) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Collection '${input.collectionId}' not found` },
      }
    }

    // Validate localized fields
    const localeValidation = validateLocalizedFields(
      input.data,
      collection.fields,
      collection.supportedLocales
    )
    if (!localeValidation.valid) {
      return {
        success: false,
        error: { code: 'VALIDATION_ERROR', message: localeValidation.error },
      }
    }

    // Validate status if provided
    const status = input.status ?? 'draft'
    if (!VALID_STATUSES.includes(status as (typeof VALID_STATUSES)[number])) {
      return {
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: `Invalid status '${status}'. Valid values: ${VALID_STATUSES.join(', ')}`,
        },
      }
    }

    // Generate slug: use provided slug, derive from data, or generate UUID-based
    let slug = input.slug
      ? slugify(input.slug)
      : deriveSlugFromData(input.data, collection.defaultLocale)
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
    optimisticVersion?: number
  ): Promise<ServiceResult<EntryRow>> {
    const existing = await entriesRepository.findById(db, id)
    if (!existing) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Entry '${id}' not found` },
      }
    }

    // Fetch collection to validate localized fields
    const collection = await collectionsRepository.findById(db, existing.collectionId)
    if (!collection) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Collection '${existing.collectionId}' not found` },
      }
    }

    // Validate localized fields if data is being updated
    if (input.data) {
      const localeValidation = validateLocalizedFields(
        input.data,
        collection.fields,
        collection.supportedLocales
      )
      if (!localeValidation.valid) {
        return {
          success: false,
          error: { code: 'VALIDATION_ERROR', message: localeValidation.error },
        }
      }
    }

    // Validate status if provided
    if (input.status && !VALID_STATUSES.includes(input.status as (typeof VALID_STATUSES)[number])) {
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
        slugified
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

    // Update the entry with incremented version
    const updated =
      optimisticVersion !== undefined
        ? await entriesRepository.updateWithVersion(db, id, optimisticVersion, {
            ...input,
            version: newVersion,
            updatedAt: now,
          })
        : await entriesRepository.update(db, id, {
            ...input,
            version: newVersion,
            updatedAt: now,
          })

    if (!updated) {
      if (optimisticVersion !== undefined) {
        return {
          success: false,
          error: {
            code: 'VERSION_CONFLICT',
            message: `Expected version ${optimisticVersion} but found ${existing.version}`,
          },
        }
      }
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Entry '${id}' not found` },
      }
    }

    // Create version snapshot of previous state only after successful update.
    await entriesRepository.createVersion(db, {
      id: crypto.randomUUID(),
      entryId: id,
      version: existing.version,
      data: existing.data,
      createdBy: userId ?? null,
      createdAt: now,
    })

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
