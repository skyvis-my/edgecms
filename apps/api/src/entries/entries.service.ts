import { and, eq } from 'drizzle-orm'
import { collectionsRepository } from '@/collections/collections.repository'
import { scheduleDeferredWork } from '@/commands/deferred-work'
import type { Database } from '@/database/db'
import { entries, entryVersions } from '@/database/schema'
import { relationsResolver } from '@/relations/relations.resolver'
import { flattenLocaleFields } from '@/shared/locale'
import type { ServiceResult } from '@/shared/types/result'
import { entryStatuses, isEntryStatus } from '@/shared/schemas/entry'
import { slugify } from '@/shared/utils/slugify'
import { retentionService } from '@/versioning/retention.service'
import { type EntryFilters, type EntryRow, entriesRepository } from './entries.repository'

/** Valid entry status values. */
const VALID_STATUSES = entryStatuses

/** Input for creating an entry. */
interface CreateEntryInput {
  collectionId: string
  slug?: string
  status?: string
  data: Record<string, unknown>
}

/** Input for updating an entry. */
interface UpdateEntryInput {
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

/** Field types where an empty/whitespace string counts as a missing value. */
const BLANK_STRING_TYPES = new Set(['text', 'richtext', 'date', 'media'])

function isMissingFieldValue(field: FieldDefinitionValidation, value: unknown): boolean {
  if (value === undefined || value === null) return true

  if (BLANK_STRING_TYPES.has(field.type)) {
    return typeof value === 'string' && value.trim().length === 0
  }
  if (field.type === 'relation') {
    if (normalizeRelationType(field) === 'one-to-one') {
      return typeof value === 'string' && value.trim().length === 0
    }
    return Array.isArray(value) && value.length === 0
  }
  // number, boolean, json and unknown types never treat a present value as missing.
  return false
}

type FieldValidationResult = { valid: true } | { valid: false; error: string }

/** Media fields accept a non-empty URL string or an object carrying `assetId`. */
function validateMediaFieldValue(
  field: FieldDefinitionValidation,
  value: unknown
): FieldValidationResult {
  if (typeof value === 'string' && value.trim().length > 0) {
    return { valid: true }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {
      valid: false,
      error: `Field '${field.name}' must be a media URL string or object with assetId`,
    }
  }
  const record = value as Record<string, unknown>
  const assetId = record.assetId
  if (typeof assetId !== 'string' || assetId.trim().length === 0) {
    return { valid: false, error: `Field '${field.name}' media object must include assetId` }
  }
  if (record.variant !== undefined && typeof record.variant !== 'string') {
    return { valid: false, error: `Field '${field.name}' media variant must be a string` }
  }
  return { valid: true }
}

/** Relation fields store an entry id string (one-to-one) or an array of them. */
function validateRelationFieldValue(
  field: FieldDefinitionValidation,
  value: unknown
): FieldValidationResult {
  if (normalizeRelationType(field) === 'one-to-one') {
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
      return validateMediaFieldValue(field, value)

    case 'relation':
      return validateRelationFieldValue(field, value)

    case 'json':
      try {
        JSON.stringify(value)
        return { valid: true }
      } catch {
        return { valid: false, error: `Field '${field.name}' must be JSON-serializable` }
      }

    default:
      return { valid: true }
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
/** Validate a requested status value against the entry status enum. */
function validateEntryStatus(status: string): { valid: true; status: string } | { valid: false; error: ServiceError } {
  if (!isEntryStatus(status)) {
    return {
      valid: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: `Invalid status '${status}'. Valid values: ${VALID_STATUSES.join(', ')}`,
      },
    }
  }
  return { valid: true, status }
}

/** Localizable + per-field data validation against the collection schema. */
function validateEntryDataAgainstCollection(
  data: Record<string, unknown>,
  collection: { fields: FieldDefinitionValidation[]; supportedLocales: string[] },
  requireRequiredFields: boolean
): { valid: true } | { valid: false; error: ServiceError } {
  const localeValidation = validateLocalizedFields(
    data,
    collection.fields,
    collection.supportedLocales
  )
  if (!localeValidation.valid) {
    return { valid: false, error: { code: 'VALIDATION_ERROR', message: localeValidation.error } }
  }
  const fieldValidation = validateEntryFieldData(data, collection.fields, requireRequiredFields)
  if (!fieldValidation.valid) {
    return { valid: false, error: { code: 'VALIDATION_ERROR', message: fieldValidation.error } }
  }
  return { valid: true }
}

/**
 * Produce an unused slug within a collection. Prefers a batched prefix query;
 * falls back to sequential existence checks when that read is unavailable.
 */
async function generateUniqueSlug(
  db: Database,
  collectionId: string,
  baseSlug: string,
  tenantId?: string
): Promise<string> {
  let finalSlug = baseSlug
  try {
    const existingSlugs = new Set(
      await entriesRepository.findSlugsByPrefix(db, collectionId, baseSlug, tenantId)
    )
    if (!existingSlugs.has(baseSlug)) return baseSlug
    let suffix = 1
    let attempts = 0
    let candidate = `${baseSlug}-${suffix}`
    while (existingSlugs.has(candidate) && attempts < 100) {
      suffix++
      candidate = `${baseSlug}-${suffix}`
      attempts++
    }
    return candidate
  } catch {
    let suffix = 1
    let attempts = 0
    while (
      attempts < 100 &&
      (await entriesRepository.findByCollectionAndSlug(db, collectionId, finalSlug, tenantId))
    ) {
      finalSlug = `${baseSlug}-${suffix}`
      suffix++
      attempts++
    }
    return finalSlug
  }
}

/** Create an entry row, retrying once with a random slug suffix on a UNIQUE clash. */
async function createEntryWithSlugRetry(
  db: Database,
  base: {
    id: string
    collectionId: string
    status: string
    data: Record<string, unknown>
    createdAt: string
    updatedAt: string
  },
  slug: string,
  originalSlug: string
): Promise<ServiceResult<EntryRow>> {
  try {
    const row = await entriesRepository.create(db, { ...base, slug, version: 1 })
    return { success: true, data: row }
  } catch (err) {
    if (!(err instanceof Error) || !/unique|UNIQUE/i.test(err.message)) throw err
    const retrySlug = `${originalSlug}-${crypto.randomUUID().slice(0, 6)}`
    try {
      const row = await entriesRepository.create(db, { ...base, slug: retrySlug, version: 1 })
      return { success: true, data: row }
    } catch {
      return {
        success: false,
        error: {
          code: 'DUPLICATE_SLUG',
          message: `Slug '${originalSlug}' already exists in this collection`,
        },
      }
    }
  }
}

/** Optimistic-concurrency / not-found result when an update matched no row. */
function updateMissResult(
  id: string,
  optimisticVersion: number | undefined,
  existingVersion: number
): { success: false; error: ServiceError } {
  if (optimisticVersion !== undefined) {
    return {
      success: false,
      error: {
        code: 'VERSION_CONFLICT',
        message: `Expected version ${optimisticVersion} but found ${existingVersion}`,
      },
    }
  }
  return { success: false, error: { code: 'NOT_FOUND', message: `Entry '${id}' not found` } }
}

const DUPLICATE_SLUG_ERROR: ServiceError = {
  code: 'DUPLICATE_SLUG',
  message: 'Slug already exists in this collection',
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Error && /unique|UNIQUE/i.test(err.message)
}

/** Slug-change validation: normalizes input.slug and rejects collisions. */
async function validateSlugChange(
  db: Database,
  existing: EntryRow,
  input: UpdateEntryInput,
  id: string,
  tenantId?: string
): Promise<ServiceError | null> {
  if (!input.slug || input.slug === existing.slug) return null
  const slugified = slugify(input.slug)
  const conflict = await entriesRepository.findByCollectionAndSlug(
    db,
    existing.collectionId,
    slugified,
    tenantId
  )
  if (conflict && conflict.id !== id) {
    return {
      code: 'DUPLICATE_SLUG',
      message: `Slug '${slugified}' already exists in this collection`,
    }
  }
  input.slug = slugified
  return null
}

/**
 * Atomic batch path for updates (entry row + version snapshot in one D1 batch).
 * Returns a result when the batch produced an updated row; null means the
 * caller should fall through to the sequential repository path (mock drivers).
 */
async function updateViaBatch(
  db: Database,
  id: string,
  input: UpdateEntryInput,
  existing: EntryRow,
  userId: string | undefined,
  optimisticVersion: number | undefined,
  now: string
): Promise<ServiceResult<EntryRow> | null> {
  const newVersion = existing.version + 1
  try {
    const setPayload = { ...input, version: newVersion, updatedAt: now }
    const updateBuilder =
      optimisticVersion !== undefined
        ? db
            .update(entries)
            .set(setPayload)
            .where(and(eq(entries.id, id), eq(entries.version, optimisticVersion)))
            .returning()
        : db.update(entries).set(setPayload).where(eq(entries.id, id)).returning()
    const versionBuilder = db
      .insert(entryVersions)
      .values({
        id: crypto.randomUUID(),
        entryId: id,
        version: existing.version,
        data: existing.data,
        createdBy: userId ?? null,
        createdAt: now,
      })
      .returning()
    const [updatedRows] = (await db.batch([updateBuilder, versionBuilder])) as unknown as [
      EntryRow[],
    ]
    const updated = updatedRows[0]
    if (!updated) {
      return updateMissResult(id, optimisticVersion, existing.version)
    }
    scheduleDeferredWork(undefined, retentionService.enforceRetention(db, id), 'version_retention')
    return { success: true, data: updated }
  } catch (err) {
    if (isUniqueViolation(err)) {
      return { success: false, error: DUPLICATE_SLUG_ERROR }
    }
    // Fall through to sequential path only for mock drivers whose batch
    // stub does not support returning payloads (no batch on real D1 fallback needed).
    const isRealD1 = typeof (db as unknown as { batch?: unknown }).batch === 'function'
    if (isRealD1 && !(err instanceof Error && /batch/i.test(err.message))) {
      throw err
    }
    return null
  }
}

/** Sequential repository update path; UNIQUE clash maps to DUPLICATE_SLUG. */
async function updateEntrySequentially(
  db: Database,
  id: string,
  input: UpdateEntryInput,
  newVersion: number,
  now: string,
  optimisticVersion: number | undefined,
  tenantId?: string
): Promise<{ success: true; data: EntryRow | undefined } | { success: false; error: ServiceError }> {
  const payload = { ...input, version: newVersion, updatedAt: now }
  try {
    const updated =
      optimisticVersion !== undefined
        ? await entriesRepository.updateWithVersion(db, id, optimisticVersion, payload, tenantId)
        : await entriesRepository.update(db, id, payload, tenantId)
    return { success: true, data: updated }
  } catch (err) {
    if (isUniqueViolation(err)) {
      return { success: false, error: DUPLICATE_SLUG_ERROR }
    }
    throw err
  }
}

type ServiceError = { code: string; message: string }

export const entriesService = {
  /** List entries with optional filtering and pagination. */
  async findAll(
    db: Database,
    filters: EntryFilters = {},
    tenantId?: string
  ): Promise<ServiceResult<{ entries: EntryRow[]; total: number; page: number; perPage: number }>> {
    // Admin routes pass an id-or-slug identifier, so an unknown id falls back to a slug lookup.
    let effectiveCollectionId: string | undefined
    const collectionIdentifier = filters.collectionId ?? filters.collectionSlug
    if (collectionIdentifier) {
      const collection =
        (filters.collectionId
          ? await collectionsRepository.findById(db, filters.collectionId, tenantId)
          : undefined) ??
        (await collectionsRepository.findBySlug(
          db,
          filters.collectionSlug ?? collectionIdentifier,
          tenantId
        ))
      if (!collection) {
        return {
          success: false,
          error: { code: 'NOT_FOUND', message: `Collection '${collectionIdentifier}' not found` },
        }
      }
      effectiveCollectionId = collection.id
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
    const page = Math.max(1, Number.isFinite(rawPage) ? rawPage : 1)
    const rawPerPage = filters.perPage ?? 20
    const perPage = Math.min(100, Math.max(1, Number.isFinite(rawPerPage) ? Math.floor(rawPerPage) : 20))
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
    const populatedEntries =
      typeof relationsResolver.populateMany === 'function'
        ? await relationsResolver.populateMany(
            db,
            baseResult.data.entries,
            fieldNames,
            1,
            maxDepth,
            new Set(),
            tenantId
          )
        : await Promise.all(
            baseResult.data.entries.map((entry) =>
              relationsResolver.populate(
                db,
                entry,
                fieldNames,
                maxDepth,
                1,
                new Set(),
                tenantId
              )
            )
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
    tenantId?: string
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
    const dataValidation = validateEntryDataAgainstCollection(input.data, collection, true)
    if (!dataValidation.valid) {
      return { success: false, error: dataValidation.error }
    }

    // Validate status if provided
    const statusResult = validateEntryStatus(input.status ?? 'draft')
    if (!statusResult.valid) {
      return { success: false, error: statusResult.error }
    }
    const status = statusResult.status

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

    const finalSlug = await generateUniqueSlug(db, input.collectionId, slug, tenantId)

    const now = new Date().toISOString()
    return createEntryWithSlugRetry(
      db,
      {
        id: crypto.randomUUID(),
        collectionId: input.collectionId,
        status,
        data: input.data,
        createdAt: now,
        updatedAt: now,
      },
      finalSlug,
      slug
    )
  },

  async update(
    db: Database,
    id: string,
    input: UpdateEntryInput,
    userId?: string,
    optimisticVersion?: number,
    tenantId?: string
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
      const dataValidation = validateEntryDataAgainstCollection(input.data, collection, false)
      if (!dataValidation.valid) {
        return { success: false, error: dataValidation.error }
      }
    }

    // Validate status if provided
    if (input.status) {
      const statusResult = validateEntryStatus(input.status)
      if (!statusResult.valid) {
        return { success: false, error: statusResult.error }
      }
    }

    // Check slug uniqueness if changing slug
    const slugError = await validateSlugChange(db, existing, input, id, tenantId)
    if (slugError) return { success: false, error: slugError }

    const now = new Date().toISOString()
    const newVersion = existing.version + 1

    // ATM-06: D1 has no interactive transactions. When db.batch() is
    // available, persist the entry update + version snapshot atomically.
    if (typeof (db as unknown as { batch?: unknown }).batch === 'function') {
      const batchResult = await updateViaBatch(db, id, input, existing, userId, optimisticVersion, now)
      if (batchResult) return batchResult
      // Batch driver returned no rows (mock) — fall through to sequential path.
    }

    const updated = await updateEntrySequentially(
      db,
      id,
      input,
      newVersion,
      now,
      optimisticVersion,
      tenantId
    )
    if (!updated.success) return updated
    if (!updated.data) {
      return updateMissResult(id, optimisticVersion, existing.version)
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

    scheduleDeferredWork(
      undefined,
      retentionService.enforceRetention(db, id),
      'version_retention'
    )

    return { success: true, data: updated.data }
  },

  /** Delete an entry by ID. */
  async deleteById(db: Database, id: string, tenantId?: string): Promise<ServiceResult<{ id: string }>> {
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
    const slug = await generateUniqueSlug(db, existing.collectionId, baseSlug, tenantId)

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
      if (isUniqueViolation(err)) {
        return {
          success: false,
          error: { code: 'DUPLICATE_SLUG', message: `Slug '${slug}' already exists in this collection` },
        }
      }
      throw err
    }
  },
}
