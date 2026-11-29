import { and, eq, sql } from 'drizzle-orm'
import { collectionsRepository } from '@/collections/collections.repository'
import { scheduleDeferredWork } from '@/commands/deferred-work'
import type { Database } from '@/database/db'
import { entries, entryVersions } from '@/database/schema'
import { logger } from '@/observability/logger'
import { relationsResolver } from '@/relations/relations.resolver'
import { validateTransition } from '@/scheduling/lifecycle.service'
import { flattenLocaleFields } from '@/shared/locale'
import type { ServiceResult } from '@/shared/types/result'
import { entryStatuses, isEntryStatus } from '@/shared/schemas/entry'
import { slugify } from '@/shared/utils/slugify'
import { retentionService } from '@/versioning/retention.service'
import { type EntryFilters, type EntryRow, entriesRepository } from './entries.repository'
import { type PublishingEffectsOptions, runPublishingEffects } from './publishing-effects'

/** Valid entry status values. */
const VALID_STATUSES = entryStatuses

/**
 * Flatten a driver error (and its `cause` chain) into one matchable string.
 *
 * Drizzle 0.45 wraps driver failures in DrizzleQueryError whose `message` is only
 * "Failed query: <sql>\nparams: <params>" — the SQLite/D1 text ("UNIQUE constraint
 * failed: …") lives on `cause`. Matching `err.message` alone made every constraint
 * classification below dead code, so a raced constraint surfaced as a 500 instead of
 * the documented 409.
 */
function collectErrorText(err: unknown): string {
  const parts: string[] = []
  const seen = new Set<unknown>()
  let current: unknown = err
  while (current && !seen.has(current) && parts.length < 6) {
    seen.add(current)
    if (current instanceof Error) {
      parts.push(current.name, current.message)
      current = (current as { cause?: unknown }).cause
    } else {
      parts.push(String(current))
      break
    }
  }
  return parts.join(' ')
}

/** True when the error is a (entryId, version) snapshot uniqueness violation. */
function isSnapshotUniqueViolation(errorText: string): boolean {
  return /entry_versions/i.test(errorText) && /unique|constraint/i.test(errorText)
}

/** True when the error is the entries slug uniqueness violation. */
function isSlugUniqueViolation(errorText: string): boolean {
  return /unique|UNIQUE/.test(errorText) && !/entry_versions/i.test(errorText)
}

/** Best-effort removal of a snapshot row this call created (never throws). */
async function deleteSnapshotByIdQuietly(db: Database, snapshotId: string): Promise<void> {
  try {
    await db.delete(entryVersions).where(eq(entryVersions.id, snapshotId))
  } catch {
    // Orphan cleanup is best-effort; retention's fail-closed guard is the backstop.
    logger.warn('entry_snapshot_orphan_cleanup_failed', { snapshotId })
  }
}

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

type FieldDefinitionValidation = {
  name: string
  type: string
  required: boolean
  localizable: boolean
  options?: Record<string, unknown>
}

function normalizeRelationType(field: FieldDefinitionValidation): string {
  return (field.options?.relationType as string | undefined) ?? 'one-to-many'
}

function isMissingFieldValue(field: FieldDefinitionValidation, value: unknown): boolean {
  if (value === undefined || value === null) return true

  switch (field.type) {
    case 'text':
    case 'richtext':
    case 'date':
      return typeof value === 'string' && value.trim().length === 0
    case 'media':
      return typeof value === 'string' && value.trim().length === 0
    case 'relation': {
      const relationType = normalizeRelationType(field)
      if (relationType === 'one-to-one') {
        return typeof value === 'string' && value.trim().length === 0
      }
      return Array.isArray(value) && value.length === 0
    }
    case 'number':
    case 'boolean':
      return false
    case 'json':
      return false
    case 'markdown':
    case 'select':
    case 'email':
    case 'url':
    case 'slug':
    case 'color':
      return typeof value === 'string' && value.trim().length === 0
    case 'array':
      return Array.isArray(value) && value.length === 0
    default:
      return false
  }
}

function validateFieldValueType(
  field: FieldDefinitionValidation,
  value: unknown
): { valid: true } | { valid: false; error: string } {
  switch (field.type) {
    case 'text':
    case 'richtext':
      if (typeof value !== 'string') {
        return { valid: false, error: `Field '${field.name}' must be a string` }
      }
      return { valid: true }

    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return { valid: false, error: `Field '${field.name}' must be a finite number` }
      }
      return { valid: true }

    case 'boolean':
      if (typeof value !== 'boolean') {
        return { valid: false, error: `Field '${field.name}' must be a boolean` }
      }
      return { valid: true }

    case 'date':
      if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
        return { valid: false, error: `Field '${field.name}' must be a valid ISO date string` }
      }
      return { valid: true }

    case 'media':
      if (typeof value === 'string' && value.trim().length > 0) {
        return { valid: true }
      }
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return {
          valid: false,
          error: `Field '${field.name}' must be a media URL string or object with assetId`,
        }
      }
      const assetId = (value as Record<string, unknown>).assetId
      if (typeof assetId !== 'string' || assetId.trim().length === 0) {
        return { valid: false, error: `Field '${field.name}' media object must include assetId` }
      }
      if (
        (value as Record<string, unknown>).variant !== undefined &&
        typeof (value as Record<string, unknown>).variant !== 'string'
      ) {
        return { valid: false, error: `Field '${field.name}' media variant must be a string` }
      }
      return { valid: true }

    case 'relation': {
      const relationType = normalizeRelationType(field)
      if (relationType === 'one-to-one') {
        if (typeof value !== 'string') {
          return { valid: false, error: `Field '${field.name}' must be an entry id string` }
        }
        return { valid: true }
      }
      if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
        return {
          valid: false,
          error: `Field '${field.name}' must be an array of entry id strings`,
        }
      }
      return { valid: true }
    }

    case 'json':
      try {
        JSON.stringify(value)
        return { valid: true }
      } catch {
        return { valid: false, error: `Field '${field.name}' must be JSON-serializable` }
      }

    case 'markdown':
    case 'select':
    case 'email':
    case 'url':
    case 'slug':
    case 'color':
      if (typeof value !== 'string') {
        return { valid: false, error: `Field '${field.name}' must be a string` }
      }
      return { valid: true }

    case 'array':
      if (!Array.isArray(value)) {
        return { valid: false, error: `Field '${field.name}' must be an array` }
      }
      return { valid: true }

    default:
      // Fail-closed: unknown field types are never silently accepted.
      return {
        valid: false,
        error: `Field '${field.name}' has unsupported type '${field.type}'`,
      }
  }
}

function validateEntryFieldData(
  data: Record<string, unknown>,
  fields: FieldDefinitionValidation[],
  requireRequiredFields: boolean
): { valid: true } | { valid: false; error: string } {
  for (const field of fields) {
    const value = data[field.name]
    const hasFieldValue = value !== undefined

    if (!hasFieldValue) {
      if (requireRequiredFields && field.required) {
        return { valid: false, error: `Missing required field '${field.name}'` }
      }
      continue
    }

    if (field.localizable) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return {
          valid: false,
          error: `Field '${field.name}' is localizable and must be an object with locale keys`,
        }
      }

      const localeMap = value as Record<string, unknown>
      if (field.required) {
        const hasAnyMeaningfulLocaleValue = Object.values(localeMap).some(
          (localeValue) => !isMissingFieldValue(field, localeValue)
        )
        if (!hasAnyMeaningfulLocaleValue) {
          return { valid: false, error: `Field '${field.name}' is required` }
        }
      }

      for (const [localeKey, localeValue] of Object.entries(localeMap)) {
        if (isMissingFieldValue(field, localeValue)) {
          continue
        }
        const validation = validateFieldValueType(field, localeValue)
        if (!validation.valid) {
          return {
            valid: false,
            error: `${validation.error} (locale '${localeKey}')`,
          }
        }
      }

      continue
    }

    if (field.required && isMissingFieldValue(field, value)) {
      return { valid: false, error: `Field '${field.name}' is required` }
    }

    if (!field.required && isMissingFieldValue(field, value)) {
      continue
    }

    const validation = validateFieldValueType(field, value)
    if (!validation.valid) {
      return validation
    }
  }

  return { valid: true }
}

function parsePopulateQuery(populate?: string, depth?: string): {
  fieldNames: string[] | null
  maxDepth: number
} {
  if (!populate) {
    return { fieldNames: null, maxDepth: 1 }
  }
  const fieldNames = populate
    .split(',')
    .map((field) => field.trim())
    .filter((field) => field.length > 0)
  const parsedDepth = depth ? Number(depth) : 1
  const maxDepth = Math.min(Math.max(Number.isFinite(parsedDepth) ? parsedDepth : 1, 1), 3)
  return { fieldNames, maxDepth }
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
    tenantId?: string
  ): Promise<ServiceResult<{ entries: EntryRow[]; total: number; page: number; perPage: number }>> {
    let effectiveCollectionId = filters.collectionId
    let validatedCollectionId: string | undefined
    if (!effectiveCollectionId && filters.collectionSlug) {
      const collectionBySlug = await collectionsRepository.findBySlug(db, filters.collectionSlug, tenantId)
      if (!collectionBySlug) {
        return {
          success: false,
          error: { code: 'NOT_FOUND', message: `Collection '${filters.collectionSlug}' not found` },
        }
      }
      effectiveCollectionId = collectionBySlug.id
      validatedCollectionId = collectionBySlug.id
    }

    // If collectionId is specified, validate it exists
    if (effectiveCollectionId && validatedCollectionId !== effectiveCollectionId) {
      const collection = await collectionsRepository.findById(db, effectiveCollectionId, tenantId)
      if (!collection) {
        return {
          success: false,
          error: { code: 'NOT_FOUND', message: `Collection '${effectiveCollectionId}' not found` },
        }
      }
    }

    // Validate status filter if provided
    if (filters.status && !isEntryStatus(filters.status)) {
      return {
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: `Invalid status '${filters.status}'. Valid values: ${VALID_STATUSES.join(', ')}`,
        },
      }
    }

    const rawPage = Math.floor(filters.page ?? 1)
    const rawPerPage = filters.perPage ?? 20
    const perPage = Math.min(100, Math.max(1, Number.isFinite(rawPerPage) ? Math.floor(rawPerPage) : 20))
    // Upper bound: page*perPage <= 10000 to stop unbounded OFFSET scans.
    const maxPage = Math.max(1, Math.floor(10000 / perPage))
    const page = Math.min(Math.max(1, Number.isFinite(rawPage) ? rawPage : 1), maxPage)
    const { rows, total } = await entriesRepository.findAll(db, {
      collectionId: effectiveCollectionId,
      tenantId,
      status: filters.status,
      page,
      perPage,
      extraConditions: filters.extraConditions,
      orderByClause: filters.orderByClause,
    })

    return {
      success: true,
      data: { entries: rows, total, page, perPage },
    }
  },

  /** Get multiple entries by ID in a single query. */
  async findByIds(
    db: Database,
    ids: string[],
    tenantId?: string
  ): Promise<ServiceResult<EntryRow[]>> {
    if (ids.length === 0) return { success: true, data: [] }
    if (ids.length > 50) {
      return {
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Maximum 50 IDs per batch request',
        },
      }
    }
    const data = await entriesRepository.findByIds(db, ids, tenantId)
    return { success: true, data }
  },

  /** Get an entry by ID. */
  async findById(db: Database, id: string, tenantId?: string): Promise<ServiceResult<EntryRow>> {
    const entry = await entriesRepository.findById(db, id, tenantId)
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
    locale?: string,
    tenantId?: string
  ): Promise<ServiceResult<EntryRow>> {
    const entry = await entriesRepository.findById(db, id, tenantId)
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
    const collection = await collectionsRepository.findById(db, entry.collectionId, tenantId)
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

  async findByIdWithLocaleAndPopulate(
    db: Database,
    id: string,
    options: { locale?: string; populate?: string; depth?: string } = {},
    tenantId?: string
  ): Promise<ServiceResult<EntryRow>> {
    const baseResult = await entriesService.findByIdWithLocale(db, id, options.locale, tenantId)
    if (!baseResult.success) {
      return baseResult
    }
    const { fieldNames, maxDepth } = parsePopulateQuery(options.populate, options.depth)
    if (!fieldNames || fieldNames.length === 0) {
      return baseResult
    }
    const populatedEntry = await relationsResolver.populate(
      db, baseResult.data, fieldNames, 1, maxDepth, new Set(), tenantId
    )
    return { success: true, data: populatedEntry }
  },

  /**
   * List entries with optional locale flattening.
   * If locale is provided, localizable fields are flattened to show only that locale's values.
   */
  async findAllWithLocale(
    db: Database,
    filters: EntryFilters & { locale?: string } = {},
    tenantId?: string
  ): Promise<ServiceResult<{ entries: EntryRow[]; total: number; page: number; perPage: number }>> {
    // Extract locale from filters
    const { locale, ...entryFilters } = filters

    // Get entries using existing findAll logic
    const result = await entriesService.findAll(db, entryFilters, tenantId)
    if (!result.success) {
      return result
    }

    // If no locale specified, return as-is
    if (!locale) {
      return result
    }

    // Flatten entries by locale
    // Batch collections in a single IN query (avoids N+1 per-collection lookups),
    // with per-id fallback for mock drivers lacking findByIds.
    const uniqueCollectionIds = Array.from(
      new Set(result.data.entries.map((entry) => entry.collectionId))
    )
    const batchedCollections =
      typeof collectionsRepository.findByIds === 'function'
        ? await collectionsRepository.findByIds(db, uniqueCollectionIds, tenantId)
        : (
            await Promise.all(
              uniqueCollectionIds.map((collectionId) =>
                collectionsRepository.findById(db, collectionId, tenantId)
              )
            )
          ).filter((c): c is NonNullable<typeof c> => Boolean(c))
    const collectionCache = new Map(batchedCollections.map((c) => [c.id, c]))

    const flattenedEntries = result.data.entries.map((entry) => {
      const collection = collectionCache.get(entry.collectionId)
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

  async findAllWithLocaleAndPopulate(
    db: Database,
    filters: EntryFilters & { locale?: string; populate?: string; depth?: string } = {},
    tenantId?: string
  ): Promise<ServiceResult<{ entries: EntryRow[]; total: number; page: number; perPage: number }>> {
    const { populate, depth, ...localeFilters } = filters
    const baseResult = await entriesService.findAllWithLocale(db, localeFilters, tenantId)
    if (!baseResult.success) {
      return baseResult
    }
    const { fieldNames, maxDepth } = parsePopulateQuery(populate, depth)
    if (!fieldNames || fieldNames.length === 0) {
      return baseResult
    }
    const populatedEntries = await relationsResolver.populateMany(
      db,
      baseResult.data.entries,
      fieldNames,
      1,
      maxDepth,
      new Set(),
      tenantId
    )
    return {
      success: true,
      data: {
        ...baseResult.data,
        entries: populatedEntries,
      },
    }
  },

  /** Create a new entry with auto-generated slug and ID. */
  async create(
    db: Database,
    input: CreateEntryInput,
    _userId?: string,
    tenantId?: string,
    effects?: PublishingEffectsOptions
  ): Promise<ServiceResult<EntryRow>> {
    // Validate collection exists
    const collection = await collectionsRepository.findById(db, input.collectionId, tenantId)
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

    const fieldValidation = validateEntryFieldData(input.data, collection.fields, true)
    if (!fieldValidation.valid) {
      return {
        success: false,
        error: { code: 'VALIDATION_ERROR', message: fieldValidation.error },
      }
    }

    // Validate status if provided
    const status = input.status ?? 'draft'
    if (!isEntryStatus(status)) {
      return {
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: `Invalid status '${status}'. Valid values: ${VALID_STATUSES.join(', ')}`,
        },
      }
    }

    // Direct REST creation must obey the same lifecycle rules as commands:
    // a new entry starts as draft, so any other status is a draft -> status
    // transition and must be allowed by the state machine.
    if (status !== 'draft') {
      const transition = validateTransition('draft', status)
      if (!transition.valid) {
        return {
          success: false,
          error: { code: 'INVALID_TRANSITION', message: transition.error },
        }
      }
    }

    // Generate slug: if explicitly provided, normalize only that value.
    // Otherwise, derive from data.title/data.name.
    let slug: string | null
    if (typeof input.slug === 'string') {
      slug = slugify(input.slug)
    } else {
      slug = deriveSlugFromData(input.data, collection.defaultLocale)
    }
    if (!slug) {
      slug = crypto.randomUUID().slice(0, 8)
    }

    // Resolve slug conflicts with a single prefix query; suffix computed in memory (max 100 attempts).
    let finalSlug = slug
    try {
      const existingSlugs = new Set(
        await entriesRepository.findSlugsByPrefix(db, input.collectionId, slug, tenantId)
      )
      if (existingSlugs.has(slug)) {
        let suffix = 1
        let candidate = `${slug}-${suffix}`
        let attempts = 0
        while (existingSlugs.has(candidate) && attempts < 100) {
          suffix++
          candidate = `${slug}-${suffix}`
          attempts++
        }
        finalSlug = candidate
      }
    } catch {
      // Fallback for mock drivers without findSlugsByPrefix: bounded sequential probe.
      let suffix = 1
      let attempts = 0
      while (
        attempts < 100 &&
        (await entriesRepository.findByCollectionAndSlug(db, input.collectionId, finalSlug, tenantId))
      ) {
        finalSlug = `${slug}-${suffix}`
        suffix++
        attempts++
      }
    }

    const now = new Date().toISOString()
    const id = crypto.randomUUID()

    try {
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
      await runPublishingEffects({
        db,
        effects,
        action: 'create',
        entryId: row.id,
        collectionId: input.collectionId,
        collectionSlug: collection.slug,
        after: row,
        tenantId,
      })
      return { success: true, data: row }
    } catch (err) {
      // UNIQUE race: slug claimed concurrently — retry once with a fresh suffix.
      if (err instanceof Error && /unique|UNIQUE/i.test(err.message)) {
        const retrySlug = `${slug}-${crypto.randomUUID().slice(0, 6)}`
        try {
          const row = await entriesRepository.create(db, {
            id,
            collectionId: input.collectionId,
            slug: retrySlug,
            status,
            data: input.data,
            version: 1,
            createdAt: now,
            updatedAt: now,
          })
          await runPublishingEffects({
            db,
            effects,
            action: 'create',
            entryId: row.id,
            collectionId: input.collectionId,
            collectionSlug: collection.slug,
            after: row,
            tenantId,
          })
          return { success: true, data: row }
        } catch {
          // fall through to DUPLICATE_SLUG below
        }
        return {
          success: false,
          error: { code: 'DUPLICATE_SLUG', message: `Slug '${slug}' already exists in this collection` },
        }
      }
      throw err
    }
  },

  /** Update an existing entry by ID. Increments version and creates a snapshot. */
  async update(
    db: Database,
    id: string,
    input: UpdateEntryInput,
    userId?: string,
    optimisticVersion?: number,
    tenantId?: string,
    effects?: PublishingEffectsOptions
  ): Promise<ServiceResult<EntryRow>> {
    const existing = await entriesRepository.findById(db, id, tenantId)
    if (!existing) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Entry '${id}' not found` },
      }
    }

    // Fetch collection to validate localized fields
    const collection = await collectionsRepository.findById(db, existing.collectionId, tenantId)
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

      const fieldValidation = validateEntryFieldData(input.data, collection.fields, false)
      if (!fieldValidation.valid) {
        return {
          success: false,
          error: { code: 'VALIDATION_ERROR', message: fieldValidation.error },
        }
      }
    }

    // Validate status if provided
    if (input.status && !isEntryStatus(input.status)) {
      return {
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: `Invalid status '${input.status}'. Valid values: ${VALID_STATUSES.join(', ')}`,
        },
      }
    }

    // Enforce the publish lifecycle state machine on direct REST updates,
    // matching the command path (commands/handlers/publishing-handlers).
    // Same-status updates are data edits, not transitions, and are allowed.
    if (input.status && input.status !== existing.status) {
      const transition = validateTransition(existing.status, input.status)
      if (!transition.valid) {
        return {
          success: false,
          error: { code: 'INVALID_TRANSITION', message: transition.error },
        }
      }
    }

    // Check slug uniqueness if changing slug
    if (input.slug && input.slug !== existing.slug) {
      const slugified = slugify(input.slug)
      const conflict = await entriesRepository.findByCollectionAndSlug(
        db,
        existing.collectionId,
        slugified,
        tenantId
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
    const snapshotId = crypto.randomUUID()

    // ATM-06: D1 has no interactive transactions. When db.batch() is
    // available, persist the entry update + version snapshot atomically.
    const hasBatch = typeof (db as unknown as { batch?: unknown }).batch === 'function'
    if (hasBatch) {
      try {
        // CONCURRENCY: `optimisticVersion` is optional, so two overlapping saves
        // used to read the same `existing.version`, both compute the same
        // `existing.version + 1`, and both try to insert that (entryId, version)
        // snapshot -> entry_versions_entry_version_unique violation. The loser's
        // write was dropped and reported as a bogus DUPLICATE_SLUG (or a 500 once
        // Drizzle wraps the driver error, hiding the constraint text in `cause`).
        // Letting SQLite assign the next version (`version = version + 1`) makes
        // every concurrent save land on its own version, so the snapshot key is
        // unique by construction while callers that omit optimisticVersion keep the
        // documented behavior: "Without optimisticVersion the last write wins"
        // (docs/public/commands.md:67). CAS callers are NOT weakened: their WHERE
        // pins entries.version = optimisticVersion, so the increment is exactly
        // optimisticVersion + 1 and a mismatch still returns VERSION_CONFLICT.
        const versionExpr = sql`${entries.version} + 1`
        const setPayload = {
          ...input,
          version: versionExpr,
          updatedAt: now,
        }
        const updateBuilder =
          optimisticVersion !== undefined
            ? db
                .update(entries)
                .set(setPayload)
                .where(and(eq(entries.id, id), eq(entries.version, optimisticVersion)))
                .returning()
            : db.update(entries).set(setPayload).where(eq(entries.id, id)).returning()
        // Snapshot the version the DATABASE wrote (post-update state), not this
        // request's stale in-memory number: retention's never-delete-current guard
        // and rollback provenance both match entry.version against version rows, so
        // the row must carry the version the update produced. The statement is built
        // in the same batch as the update, so the number is read back from the row.
        // DO NOTHING (never DO UPDATE) keeps an existing history row from being
        // overwritten when the update leg did not apply; the miss path below still
        // deletes the row this call created.
        const writtenVersion = sql`(SELECT ${entries.version} FROM ${entries} WHERE ${entries.id} = ${id})`
        const versionBuilder = db
          .insert(entryVersions)
          .values({
            id: snapshotId,
            entryId: id,
            tenantId: tenantId ?? null,
            version: writtenVersion as unknown as number,
            data: (input.data ?? existing.data) as Record<string, unknown>,
            createdBy: userId ?? null,
            createdAt: now,
          })
          .onConflictDoNothing({ target: [entryVersions.entryId, entryVersions.version] })
          .returning()
        const [updatedRows, snapshotRows] = (await db.batch([updateBuilder, versionBuilder])) as unknown as [
          EntryRow[],
          Array<{ id: string }>,
        ]
        const updated = updatedRows[0]
        if (!updated) {
          // The batch may already have inserted the snapshot row; remove the orphan
          // so a failed CAS/missing entry never leaves a phantom version behind.
          await deleteSnapshotByIdQuietly(db, snapshotId)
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
        if (snapshotRows.length === 0) {
          // The snapshot was skipped because a row already exists at the version the
          // DB wrote — only reachable from the legacy partial-batch state. The write
          // stands (last write wins) and retention still sees a row at entries.version.
          logger.warn('entry_snapshot_version_preexisting', {
            entryId: id,
            writtenVersion: updated.version,
            staleReadVersion: existing.version,
          })
        }
        scheduleDeferredWork(
          undefined,
          retentionService.enforceRetention(db, id, {}, tenantId),
          'version_retention'
        )
        await runPublishingEffects({
          db,
          effects,
          action: 'update',
          entryId: id,
          collectionId: existing.collectionId,
          collectionSlug: collection.slug,
          before: existing,
          after: updated,
          tenantId,
        })
        return { success: true, data: updated }
      } catch (err) {
        const errorText = collectErrorText(err)
        // A rejected batch is not guaranteed to be atomic on D1: the snapshot insert
        // may have applied even though the update leg failed. Remove this call's row
        // first so a failed update never orphans a snapshot.
        await deleteSnapshotByIdQuietly(db, snapshotId)
        // UNIQUE on the snapshot means another writer claimed that (entryId, version)
        // first — a concurrency signal, not a slug conflict and not a 500.
        if (isSnapshotUniqueViolation(errorText)) {
          logger.warn('entry_snapshot_version_conflict', {
            entryId: id,
            staleVersion: newVersion,
            error: errorText.slice(0, 240),
          })
          return {
            success: false,
            error: {
              code: 'VERSION_CONFLICT',
              message: `Concurrent update already wrote version ${newVersion} for entry '${id}'`,
            },
          }
        }
        // UNIQUE race on slug change: map constraint violation to DUPLICATE_SLUG, not 500.
        if (isSlugUniqueViolation(errorText)) {
          return {
            success: false,
            error: {
              code: 'DUPLICATE_SLUG',
              message: 'Slug already exists in this collection',
            },
          }
        }
        // Fall through to sequential path only for mock drivers whose batch
        // stub does not support returning payloads (no batch on real D1 fallback needed).
        const isRealD1 = typeof (db as unknown as { batch?: unknown }).batch === 'function'
        if (isRealD1 && !/batch/i.test(errorText)) {
          throw err
        }
      }
    }

    // Sequential fallback (mock drivers without batch only).
    let updated
    try {
      updated =
        optimisticVersion !== undefined
          ? await entriesRepository.updateWithVersion(db, id, optimisticVersion, {
              ...input,
              version: newVersion,
              updatedAt: now,
            }, tenantId)
          : await entriesRepository.update(db, id, {
              ...input,
              version: newVersion,
              updatedAt: now,
            }, tenantId)
    } catch (err) {
      const errorText = collectErrorText(err)
      if (isSnapshotUniqueViolation(errorText)) {
        logger.warn('entry_snapshot_version_conflict', {
          entryId: id,
          staleVersion: newVersion,
          error: errorText.slice(0, 240),
        })
        return {
          success: false,
          error: {
            code: 'VERSION_CONFLICT',
            message: `Concurrent update already wrote version ${newVersion} for entry '${id}'`,
          },
        }
      }
      if (isSlugUniqueViolation(errorText)) {
        return {
          success: false,
          error: {
            code: 'DUPLICATE_SLUG',
            message: 'Slug already exists in this collection',
          },
        }
      }
      throw err
    }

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

    // Create version snapshot of the written (post-update) state only after a
    // successful update. Label it with the version the row now carries
    // (`updated.version`, falling back to the computed one) rather than the stale
    // in-memory number, so retention's never-delete-current guard and rollback
    // provenance stay consistent. A snapshot insert that still collides on
    // (entryId, version) is a concurrency signal, never a 500.
    const snapshotVersion =
      typeof updated.version === 'number' && Number.isFinite(updated.version)
        ? updated.version
        : newVersion
    try {
      await entriesRepository.createVersion(db, {
        id: crypto.randomUUID(),
        entryId: id,
        tenantId: tenantId ?? null,
        version: snapshotVersion,
        data: updated.data,
        createdBy: userId ?? null,
        createdAt: now,
      })
    } catch (err) {
      const errorText = collectErrorText(err)
      if (!isSnapshotUniqueViolation(errorText)) {
        if (isSlugUniqueViolation(errorText)) {
          return {
            success: false,
            error: {
              code: 'DUPLICATE_SLUG',
              message: 'Slug already exists in this collection',
            },
          }
        }
        throw err
      }
      logger.warn('entry_snapshot_version_conflict', {
        entryId: id,
        version: snapshotVersion,
        error: errorText.slice(0, 240),
      })
      if (optimisticVersion !== undefined) {
        return {
          success: false,
          error: {
            code: 'VERSION_CONFLICT',
            message: `Version snapshot ${snapshotVersion} for entry '${id}' already exists`,
          },
        }
      }
      // CAS-less caller: the entry write is committed and a version row already
      // exists at that version, so honor the documented last-write-wins contract
      // instead of failing the request.
    }

    scheduleDeferredWork(
      undefined,
      retentionService.enforceRetention(db, id, {}, tenantId),
      'version_retention'
    )

    await runPublishingEffects({
      db,
      effects,
      action: 'update',
      entryId: id,
      collectionId: existing.collectionId,
      collectionSlug: collection.slug,
      before: existing,
      after: updated,
      tenantId,
    })

    return { success: true, data: updated }
  },

  /** Delete an entry by ID. */
  async deleteById(
    db: Database,
    id: string,
    tenantId?: string,
    effects?: PublishingEffectsOptions
  ): Promise<ServiceResult<{ id: string }>> {
    const existing = await entriesRepository.findById(db, id, tenantId)
    if (!existing) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Entry '${id}' not found` },
      }
    }
    const deleted = await entriesRepository.deleteById(db, id, tenantId)
    if (!deleted) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Entry '${id}' not found` },
      }
    }
    await runPublishingEffects({
      db,
      effects,
      action: 'delete',
      entryId: id,
      collectionId: existing.collectionId,
      before: existing,
      after: null,
      tenantId,
    })
    return { success: true, data: { id } }
  },

  /** Duplicate an entry by ID. Creates a copy with draft status and new slug. */
  async duplicate(
    db: Database,
    entryId: string,
    _userId?: string,
    tenantId?: string
  ): Promise<ServiceResult<EntryRow>> {
    const existing = await entriesRepository.findById(db, entryId, tenantId)
    if (!existing) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Entry '${entryId}' not found` },
      }
    }

    // Generate unique slug with -copy suffix via single prefix query (bounded in-memory suffix).
    const baseSlug = `${existing.slug}-copy`
    let slug = baseSlug
    try {
      const existingSlugs = new Set(
        await entriesRepository.findSlugsByPrefix(db, existing.collectionId, baseSlug, tenantId)
      )
      if (existingSlugs.has(baseSlug)) {
        let suffix = 1
        let attempts = 0
        let candidate = `${baseSlug}-${suffix}`
        while (existingSlugs.has(candidate) && attempts < 100) {
          suffix++
          candidate = `${baseSlug}-${suffix}`
          attempts++
        }
        slug = candidate
      }
    } catch {
      let suffix = 1
      let attempts = 0
      while (
        attempts < 100 &&
        (await entriesRepository.findByCollectionAndSlug(db, existing.collectionId, slug, tenantId))
      ) {
        slug = `${baseSlug}-${suffix}`
        suffix++
        attempts++
      }
    }

    const id = crypto.randomUUID()
    const now = new Date().toISOString()

    try {
      const newEntry = await entriesRepository.create(db, {
        id,
        collectionId: existing.collectionId,
        slug,
        status: 'draft',
        data: existing.data,
        version: 1,
        createdAt: now,
        updatedAt: now,
      })
      return { success: true, data: newEntry }
    } catch (err) {
      if (err instanceof Error && /unique|UNIQUE/i.test(err.message)) {
        return {
          success: false,
          error: { code: 'DUPLICATE_SLUG', message: `Slug '${slug}' already exists in this collection` },
        }
      }
      throw err
    }
  },
}
