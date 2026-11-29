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

const VALID_STATUSES = entryStatuses

interface CreateEntryInput {
  collectionId: string
  slug?: string
  status?: string
  data: Record<string, unknown>
}

interface UpdateEntryInput {
  slug?: string
  status?: string
  data?: Record<string, unknown>
  publishAt?: string | null
  unpublishAt?: string | null
}

function deriveSlugFromData(data: Record<string, unknown>, defaultLocale?: string): string | null {
  const candidate = data.title ?? data.name

  if (typeof candidate === 'string' && candidate.length > 0) {
    return slugify(candidate)
  }

  if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
    const localeValue = (candidate as Record<string, unknown>)[defaultLocale ?? 'en']
    if (typeof localeValue === 'string' && localeValue.length > 0) {
      return slugify(localeValue)
    }
  }

  return null
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validateSupportedLocaleKeys(
  fieldName: string,
  localeKeys: string[],
  supportedLocales: string[]
): FieldValidationResult {
  for (const localeKey of localeKeys) {
    if (!supportedLocales.includes(localeKey)) {
      return {
        valid: false,
        error: `Field '${fieldName}' contains unsupported locale '${localeKey}'. Supported locales: ${supportedLocales.join(', ')}`,
      }
    }
  }

  return { valid: true }
}

function validateLocalizedFieldValue(
  fieldName: string,
  value: unknown,
  supportedLocales: string[]
): FieldValidationResult {
  if (!isPlainRecord(value)) {
    return {
      valid: false,
      error: `Field '${fieldName}' is localizable and must be an object with locale keys (e.g., { en: "value", fr: "valeur" })`,
    }
  }

  const localeKeys = Object.keys(value)
  if (localeKeys.length === 0) {
    return { valid: false, error: `Field '${fieldName}' is localizable but has no locale values` }
  }

  return validateSupportedLocaleKeys(fieldName, localeKeys, supportedLocales)
}

function validateLocalizedFields(
  data: Record<string, unknown>,
  fields: Array<{ name: string; localizable: boolean }>,
  supportedLocales: string[]
): FieldValidationResult {
  for (const field of fields) {
    const value = data[field.name]

    if (value === undefined) continue

    if (!field.localizable) continue

    const validation = validateLocalizedFieldValue(field.name, value, supportedLocales)
    if (!validation.valid) return validation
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
  return false
}

type FieldValidationResult = { valid: true } | { valid: false; error: string }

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

function validateLocalizableEntryValue(
  field: FieldDefinitionValidation,
  value: unknown
): FieldValidationResult {
  if (!isPlainRecord(value)) {
    return {
      valid: false,
      error: `Field '${field.name}' is localizable and must be an object with locale keys`,
    }
  }
  return { valid: true }
}

function validateRequiredLocaleCoverage(
  field: FieldDefinitionValidation,
  localeMap: Record<string, unknown>
): FieldValidationResult {
  if (!field.required) return { valid: true }

  const hasAnyMeaningfulLocaleValue = Object.values(localeMap).some(
    (localeValue) => !isMissingFieldValue(field, localeValue)
  )
  if (hasAnyMeaningfulLocaleValue) return { valid: true }

  return { valid: false, error: `Field '${field.name}' is required` }
}

function validateLocaleEntriesAgainstType(
  field: FieldDefinitionValidation,
  localeMap: Record<string, unknown>
): FieldValidationResult {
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

  return { valid: true }
}

function validateLocalizableEntryField(
  field: FieldDefinitionValidation,
  value: unknown
): FieldValidationResult {
  const shapeValidation = validateLocalizableEntryValue(field, value)
  if (!shapeValidation.valid) return shapeValidation

  const localeMap = value as Record<string, unknown>
  const coverageValidation = validateRequiredLocaleCoverage(field, localeMap)
  if (!coverageValidation.valid) return coverageValidation

  return validateLocaleEntriesAgainstType(field, localeMap)
}

function validateAbsentFieldValue(
  field: FieldDefinitionValidation,
  requireRequiredFields: boolean
): FieldValidationResult {
  if (requireRequiredFields && field.required) {
    return { valid: false, error: `Missing required field '${field.name}'` }
  }
  return { valid: true }
}

function validateBlankFieldValue(field: FieldDefinitionValidation): FieldValidationResult {
  if (field.required) {
    return { valid: false, error: `Field '${field.name}' is required` }
  }
  return { valid: true }
}

function validatePresentFieldValue(
  field: FieldDefinitionValidation,
  value: unknown
): FieldValidationResult {
  if (field.localizable) {
    return validateLocalizableEntryField(field, value)
  }

  if (isMissingFieldValue(field, value)) {
    return validateBlankFieldValue(field)
  }

  return validateFieldValueType(field, value)
}

function validateEntryFieldData(
  data: Record<string, unknown>,
  fields: FieldDefinitionValidation[],
  requireRequiredFields: boolean
): FieldValidationResult {
  for (const field of fields) {
    const value = data[field.name]

    const validation =
      value === undefined
        ? validateAbsentFieldValue(field, requireRequiredFields)
        : validatePresentFieldValue(field, value)

    if (!validation.valid) return validation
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
    const isRealD1 = typeof (db as unknown as { batch?: unknown }).batch === 'function'
    if (isRealD1 && !(err instanceof Error && /batch/i.test(err.message))) {
      throw err
    }
    return null
  }
}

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
  async findAll(
    db: Database,
    filters: EntryFilters = {},
    tenantId?: string
  ): Promise<ServiceResult<{ entries: EntryRow[]; total: number; page: number; perPage: number }>> {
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

    if (!locale) {
      return { success: true, data: entry }
    }

    const collection = await collectionsRepository.findById(db, entry.collectionId, tenantId)
    if (!collection) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Collection '${entry.collectionId}' not found` },
      }
    }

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

  async findAllWithLocale(
    db: Database,
    filters: EntryFilters & { locale?: string } = {},
    tenantId?: string
  ): Promise<ServiceResult<{ entries: EntryRow[]; total: number; page: number; perPage: number }>> {
    const { locale, ...entryFilters } = filters

    const result = await entriesService.findAll(db, entryFilters, tenantId)
    if (!result.success) {
      return result
    }

    if (!locale) {
      return result
    }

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
        return entry
      }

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

  async create(
    db: Database,
    input: CreateEntryInput,
    _userId?: string,
    tenantId?: string
  ): Promise<ServiceResult<EntryRow>> {
    const collection = await collectionsRepository.findById(db, input.collectionId, tenantId)
    if (!collection) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Collection '${input.collectionId}' not found` },
      }
    }

    const dataValidation = validateEntryDataAgainstCollection(input.data, collection, true)
    if (!dataValidation.valid) {
      return { success: false, error: dataValidation.error }
    }

    const statusResult = validateEntryStatus(input.status ?? 'draft')
    if (!statusResult.valid) {
      return { success: false, error: statusResult.error }
    }
    const status = statusResult.status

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

    const collection = await collectionsRepository.findById(db, existing.collectionId, tenantId)
    if (!collection) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Collection '${existing.collectionId}' not found` },
      }
    }

    if (input.data) {
      const dataValidation = validateEntryDataAgainstCollection(input.data, collection, false)
      if (!dataValidation.valid) {
        return { success: false, error: dataValidation.error }
      }
    }

    if (input.status) {
      const statusResult = validateEntryStatus(input.status)
      if (!statusResult.valid) {
        return { success: false, error: statusResult.error }
      }
    }

    const slugError = await validateSlugChange(db, existing, input, id, tenantId)
    if (slugError) return { success: false, error: slugError }

    const now = new Date().toISOString()
    const newVersion = existing.version + 1

    if (typeof (db as unknown as { batch?: unknown }).batch === 'function') {
      const batchResult = await updateViaBatch(db, id, input, existing, userId, optimisticVersion, now)
      if (batchResult) return batchResult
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
