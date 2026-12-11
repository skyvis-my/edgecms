import { and, eq, sql } from 'drizzle-orm'
import { collectionsRepository } from '@/collections/collections.repository'
import { scheduleDeferredWork } from '@/commands/deferred-work'
import type { Database } from '@/database/db'
import { collections, entries, entryVersions } from '@/database/schema'
import { logger } from '@/observability/logger'
import {
  ADMIN_POPULATE_MAX_RELATION_ROWS,
  ADMIN_POPULATE_MAX_RELATION_STATEMENTS,
  relationsResolver,
  runWithPopulateBudget,
} from '@/relations/relations.resolver'
import { validateTransition } from '@/scheduling/lifecycle.service'
import { flattenLocaleFields } from '@/shared/locale'
import type { ServiceResult } from '@/shared/types/result'
import { entryStatuses, isEntryStatus } from '@/shared/schemas/entry'
import { slugify } from '@/shared/utils/slugify'
import { retentionService } from '@/versioning/retention.service'
import { snapshotTenantId } from '@/versioning/versioning.service'
import { type EntryFilters, type EntryRow, entriesRepository } from './entries.repository'
import { type PublishingEffectsOptions, runPublishingEffects } from './publishing-effects'

/** Valid entry status values. */
const VALID_STATUSES = entryStatuses

/**
 * Serialized-size ceiling for entry `data` (1 MiB of JSON). Entry write
 * schemas carry unbounded records and the declared-length request gate is
 * bypassed by chunked/internal callers; without a service cap every write
 * also snapshots the blob into entry_versions. Measured on the JSON
 * encoding that is actually stored.
 */
const ENTRY_DATA_MAX_BYTES = 1024 * 1024
const entryDataUtf8Encoder = new TextEncoder()

function entryDataExceedsLimit(data: unknown): boolean {
  try {
    return entryDataUtf8Encoder.encode(JSON.stringify(data ?? null)).length > ENTRY_DATA_MAX_BYTES
  } catch {
    // Unserializable payloads fail downstream at bind time; the size gate
    // only bounds the serializable case.
    return false
  }
}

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

/**
 * The `table.column` list SQLite prints after "UNIQUE constraint failed:".
 *
 * A unique index belongs to exactly one table, so a non-empty list names the failing
 * constraint unambiguously. A bare table-name mention does NOT: Drizzle's
 * "Failed query: <sql>\nparams: <values>" text carries the caller's `data` JSON as a
 * bound param, so user content can (and did) inject "entry_versions" into a slug
 * collision's text and invert the attribution below.
 */
function uniqueConstraintTargets(errorText: string): string[] {
  const match = /unique constraint failed:\s*([^\n"']*)/i.exec(errorText)
  const listed = match?.[1]
  if (!listed) return []
  return listed
    .split(',')
    .map((target) => target.trim().toLowerCase())
    .filter((target) => target.length > 0)
}

/** True for any SQLite/D1 uniqueness violation, whether or not the text names its columns. */
function isUniqueViolation(errorText: string): boolean {
  return (
    /unique constraint failed/i.test(errorText) ||
    /sqlite_constraint/i.test(errorText) ||
    /entries_collection_slug_unique|entry_versions_entry_version_unique/i.test(errorText) ||
    (/unique/i.test(errorText) && /(violat|failed)/i.test(errorText))
  )
}

/** True when the error is a (entryId, version) snapshot uniqueness violation. */
function isSnapshotUniqueViolation(errorText: string): boolean {
  const targets = uniqueConstraintTargets(errorText)
  if (targets.length > 0) return targets.some((target) => target.startsWith('entry_versions.'))
  return (
    /entry_versions_entry_version_unique/i.test(errorText) ||
    (isUniqueViolation(errorText) && /entry_versions/i.test(errorText))
  )
}

/**
 * True when the error is the entries slug uniqueness violation.
 *
 * Ambiguity that text cannot resolve: a violation carrying no column list (D1 surfaces
 * some constraint errors as a bare code) names no target at all, so the failing batch
 * leg cannot be identified from the message — the last resort below is the legacy
 * table-mention heuristic, and callers that need certainty must isolate the leg.
 */
function isSlugUniqueViolation(errorText: string): boolean {
  const targets = uniqueConstraintTargets(errorText)
  if (targets.length > 0) return targets.some((target) => target.startsWith('entries.'))
  return (
    /entries_collection_slug_unique/i.test(errorText) ||
    (isUniqueViolation(errorText) && !/entry_versions/i.test(errorText))
  )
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

/**
 * Record the state of a freshly written entry as its version row (never throws).
 *
 * Provenance comes from the row the database returned, so the version label and the
 * payload always describe the same write. Collision-safe by construction: a row already
 * at that version is left alone. A missing snapshot must not fail the entry write it
 * would describe — retention fails closed on the gap instead.
 */
async function recordSnapshotQuietly(
  db: Database,
  row: { id: string; version: number; data: Record<string, unknown>; tenantId?: string | null },
  userId: string | undefined,
  tenantId: string | undefined,
  createdAt: string
): Promise<void> {
  try {
    await db
      .insert(entryVersions)
      .values({
        id: crypto.randomUUID(),
        entryId: row.id,
        // Never NULL: a snapshot with no tenant scope is unfindable for every
        // tenant_id predicate, and 'global' is what the backfill migration uses.
        tenantId: snapshotTenantId(tenantId, row),
        version: row.version,
        data: row.data,
        createdBy: userId ?? null,
        createdAt,
      })
      .onConflictDoNothing({ target: [entryVersions.entryId, entryVersions.version] })
  } catch {
    logger.warn('entry_initial_snapshot_failed', { entryId: row.id, version: row.version })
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
export function validateLocalizedFields(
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

export function validateEntryFieldData(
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
  /** `*` was requested: resolve EVERY relation field instead of a name list. */
  resolveAll: boolean
  maxDepth: number
} {
  if (!populate) {
    return { fieldNames: null, resolveAll: false, maxDepth: 1 }
  }
  const requested = populate
    .split(',')
    .map((field) => field.trim())
    .filter((field) => field.length > 0)

  // R8-λ2: `'*'` is a WILDCARD, not a field name. Until here it was kept as a literal and
  // handed to `relations.repository.findBySourceEntries`, which turned it into
  // `field_name IN ('*')` — a predicate that matches no row — so `?populate=*` silently
  // returned entries with their stored ids on the admin surface while working on the public
  // one. The translation existed in exactly one place (`cache/snapshot.service.ts:428`,
  // `['*'] -> []`), and the public LIST path only worked by accident because it passes `[]`.
  // Normalizing here (the parser) means admin and public agree on one definition.
  const resolveAll = requested.includes('*')
  const fieldNames = requested.filter((field) => field !== '*')

  const parsedDepth = depth ? Number(depth) : 1
  const maxDepth = Math.min(Math.max(Number.isFinite(parsedDepth) ? parsedDepth : 1, 1), 3)
  // `*` SUBSUMES any co-listed name on purpose: the resolver issues ONE relation query per
  // source either way, so keeping `tags` alongside `*` would duplicate no work but could
  // contradict the wildcard if a later change re-narrows the predicate. `populate=tags,*`
  // therefore behaves exactly like `populate=*`.
  return {
    fieldNames: resolveAll ? [] : fieldNames,
    resolveAll,
    maxDepth,
  }
}

/**
 * Truncation report attached to the two admin populate results.
 *
 * Keys are ABSENT (not `false`) when the request fit every cap, so a complete admin payload
 * keeps the exact body shape it had before R8-λ2. `populateTruncated` is the umbrella signal
 * the public surface already uses; the detail object says WHICH cap fired, because "I hit a
 * row cap", "I ran out of statements" and "there was nothing to link" must not be the same
 * answer.
 */
export type PopulateTruncationReport = {
  populateTruncated?: true
  populateTruncation?: {
    reason: 'statements' | 'sources' | 'rows' | 'row_cap' | 'multiple'
    statementsExhausted: boolean
    sourcesDropped: number
    sourcesAtRowCap: number
    rowsExhausted: boolean
    statementsUsed: number
    maxStatements: number
  }
}

function summarizePopulateTruncation(outcome: {
  truncated: boolean
  statementsExhausted?: boolean
  sourcesDropped: number
  sourcesAtRowCap: number
  rowsExhausted?: boolean
  statementsUsed: number
  maxStatements: number
}): PopulateTruncationReport {
  if (!outcome.truncated) return {}
  const fired = [
    outcome.statementsExhausted === true ? 'statements' : null,
    outcome.sourcesDropped > 0 ? 'sources' : null,
    outcome.rowsExhausted === true ? 'rows' : null,
    outcome.sourcesAtRowCap > 0 ? 'row_cap' : null,
  ].filter((r): r is 'statements' | 'sources' | 'rows' | 'row_cap' => r !== null)
  const only = fired.length === 1 ? fired[0] : undefined
  return {
    populateTruncated: true,
    populateTruncation: {
      reason: only ?? 'multiple',
      statementsExhausted: outcome.statementsExhausted === true,
      sourcesDropped: outcome.sourcesDropped,
      sourcesAtRowCap: outcome.sourcesAtRowCap,
      rowsExhausted: outcome.rowsExhausted === true,
      statementsUsed: outcome.statementsUsed,
      maxStatements: outcome.maxStatements,
    },
  }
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
  ): Promise<ServiceResult<EntryRow> & PopulateTruncationReport> {
    const baseResult = await entriesService.findByIdWithLocale(db, id, options.locale, tenantId)
    if (!baseResult.success) {
      return baseResult
    }
    const { fieldNames, resolveAll, maxDepth } = parsePopulateQuery(options.populate, options.depth)
    if (!fieldNames || (fieldNames.length === 0 && !resolveAll)) {
      return baseResult
    }
    // R8-λ2: this call used to run with NO budget ancestor, so `consumeStatements` returned
    // true unconditionally and the resolver's truncation reports had nowhere to land — a
    // capped payload looked exactly like a complete one. Same wrap as the public routes,
    // with the wider ADMIN_* ceilings (see relations.resolver for the sizing).
    const outcome = await runWithPopulateBudget(
      ADMIN_POPULATE_MAX_RELATION_STATEMENTS,
      () =>
        relationsResolver.populate(
          db, baseResult.data, fieldNames, 1, maxDepth, new Set(), tenantId
        ),
      { locale: options.locale, maxRows: ADMIN_POPULATE_MAX_RELATION_ROWS }
    )
    return { success: true, data: outcome.entries, ...summarizePopulateTruncation(outcome) }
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
  ): Promise<
    ServiceResult<{ entries: EntryRow[]; total: number; page: number; perPage: number }> &
      PopulateTruncationReport
  > {
    const { populate, depth, ...localeFilters } = filters
    const baseResult = await entriesService.findAllWithLocale(db, localeFilters, tenantId)
    if (!baseResult.success) {
      return baseResult
    }
    const { fieldNames, resolveAll, maxDepth } = parsePopulateQuery(populate, depth)
    if (!fieldNames || (fieldNames.length === 0 && !resolveAll)) {
      return baseResult
    }
    // See the note on findByIdWithLocaleAndPopulate: identical gap, identical wrap.
    const outcome = await runWithPopulateBudget(
      ADMIN_POPULATE_MAX_RELATION_STATEMENTS,
      () =>
        relationsResolver.populateMany(
          db,
          baseResult.data.entries,
          fieldNames,
          1,
          maxDepth,
          new Set(),
          tenantId
        ),
      { locale: filters.locale, maxRows: ADMIN_POPULATE_MAX_RELATION_ROWS }
    )
    return {
      success: true,
      data: {
        ...baseResult.data,
        entries: outcome.entries,
      },
      ...summarizePopulateTruncation(outcome),
    }
  },

  /** Create a new entry with auto-generated slug and ID. */
  async create(
    db: Database,
    input: CreateEntryInput,
    userId?: string,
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

    if (entryDataExceedsLimit(input.data)) {
      return {
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: `Entry data exceeds the ${ENTRY_DATA_MAX_BYTES} byte serialized limit`,
        },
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

    // 'scheduled' at create can never be armed: CreateEntryInput carries no
    // publishAt and REST has no scheduler call, so the row would sit
    // scheduled forever with no intent/DO arm (slice-14 P2-3). The state
    // machine allows draft->scheduled, but only schedulePublish may use it.
    if (status === 'scheduled') {
      return {
        success: false,
        error: {
          code: 'INVALID_TRANSITION',
          message:
            "Creating an entry directly in 'scheduled' status requires the schedulePublish command (publishAt plus scheduler arm); create as draft and schedule it instead",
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
        // Populate the denormalized tenant column at the writer (W5-03 P3;
        // readers still JOIN until the backfill completes — owner-gated).
        tenantId: collection.tenantId,
        collectionId: input.collectionId,
        slug: finalSlug,
        status,
        data: input.data,
        version: 1,
        createdAt: now,
        updatedAt: now,
      })
      await recordSnapshotQuietly(db, row, userId, tenantId, now)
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
      // This call writes only `entries`, so any uniqueness violation that is not the
      // snapshot index is a slug/id race. Gated on collectErrorText because Drizzle
      // keeps the constraint text on `cause` (see :20-28).
      const errorText = collectErrorText(err)
      if (isUniqueViolation(errorText) && !isSnapshotUniqueViolation(errorText)) {
        const retrySlug = `${slug}-${crypto.randomUUID().slice(0, 6)}`
        try {
          const row = await entriesRepository.create(db, {
            id,
            tenantId: collection.tenantId,
            collectionId: input.collectionId,
            slug: retrySlug,
            status,
            data: input.data,
            version: 1,
            createdAt: now,
            updatedAt: now,
          })
          await recordSnapshotQuietly(db, row, userId, tenantId, now)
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
  ): Promise<
    ServiceResult<EntryRow & { scheduleSuperseded?: true; schedulerSyncRequired?: true }>
  > {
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

      if (entryDataExceedsLimit(input.data)) {
        return {
          success: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: `Entry data exceeds the ${ENTRY_DATA_MAX_BYTES} byte serialized limit`,
          },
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
    //
    // PARITY IS NOT COMPLETE HERE, AND THAT IS THE POINT: accepting the
    // transition is only half of what the command path does. `handlePublishNow`
    // / `handleUnpublishNow` also NULL the timestamps and de-arm the Durable
    // Object, because the row keeping `publishAt` is not the only state a
    // schedule owns. A PUT `status:'draft'` on a scheduled entry would otherwise
    // pass validation, keep `publishAt`, and let the already-armed alarm fire
    // `draft -> published` (valid per lifecycle.service.ts) AHEAD of its own
    // publishAt. So the arm is taken down too: this layer decides and clears the
    // columns (it is the only place that sees both `existing` and `input`) and
    // reports `scheduleSuperseded` so the caller, which owns the scheduler DO
    // binding, can cancel it.
    if (input.status && input.status !== existing.status) {
      const transition = validateTransition(existing.status, input.status)
      if (!transition.valid) {
        return {
          success: false,
          error: { code: 'INVALID_TRANSITION', message: transition.error },
        }
      }
      // Moving INTO 'scheduled' without a resulting publishAt would strand
      // the row armed-by-nobody (no intent, no DO): only schedulePublish
      // (which always supplies publishAt) may land here. REST PUT bodies
      // carry no publishAt, so REST scheduled transitions fail closed.
      if (input.status === 'scheduled') {
        // This update itself must supply publishAt (W5-08 P3): accepting a
        // pre-existing publishAt would let a generic update strand the row
        // in 'scheduled' with no intent/DO arm — only schedulePublish,
        // which always supplies it, may land here.
        if (!input.publishAt) {
          return {
            success: false,
            error: {
              code: 'INVALID_TRANSITION',
              message:
                "Transition to 'scheduled' requires a publishAt timestamp via the schedulePublish command; generic updates cannot arm a schedule",
            },
          }
        }
      }
    }

    // A row is "armed" the same way the publishing handlers define it
    // (commands/handlers/publishing-handlers.ts:19-28): status 'scheduled' got
    // there via schedulePublish, and any non-null publishAt/unpublishAt is a
    // timestamp the DO was handed. Moving to any status other than 'scheduled'
    // supersedes both transitions.
    const scheduleSuperseded =
      input.status !== undefined &&
      input.status !== existing.status &&
      input.status !== 'scheduled' &&
      (existing.status === 'scheduled' ||
        typeof existing.publishAt === 'string' ||
        typeof existing.unpublishAt === 'string')
    if (scheduleSuperseded) {
      input.publishAt = null
      input.unpublishAt = null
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
        // P2-4: a request carrying a lifecycle status CASes on the status it
        // read, so two interleaved publish/unpublish calls cannot both apply;
        // the loser matches 0 rows and reports INVALID_TRANSITION below.
        // P3-7: the batch leg carries the same tenant EXISTS predicate the
        // repository's sequential update enforces in a single statement.
        const writeConditions = [
          eq(entries.id, id),
          ...(optimisticVersion !== undefined ? [eq(entries.version, optimisticVersion)] : []),
          ...(input.status !== undefined ? [eq(entries.status, existing.status)] : []),
          sql`EXISTS (SELECT 1 FROM ${collections} WHERE ${collections.id} = ${entries.collectionId} AND ${collections.tenantId} = ${tenantId ?? collection.tenantId})`,
        ]
        const updateBuilder = db
          .update(entries)
          .set(setPayload)
          .where(and(...writeConditions))
          .returning()
        // Snapshot what the DATABASE wrote, not this request's in-memory values:
        // retention's never-delete-current guard and rollback provenance both match
        // entry.version against version rows, so a version row must describe the row that
        // carries that version. Label and payload come from correlated subqueries against
        // `entries` in the same statement as the update leg, so they cannot end up paired
        // from two different writers (D1 batches are neither atomic nor isolated).
        // DO NOTHING (never DO UPDATE) keeps an existing history row from being
        // overwritten when the update leg did not apply; the miss path below deletes the
        // row this call created, and the skip path repairs only once the write is known
        // to have applied.
        const writtenVersion = sql`(SELECT ${entries.version} FROM ${entries} WHERE ${entries.id} = ${id})`
        const writtenData = sql`(SELECT ${entries.data} FROM ${entries} WHERE ${entries.id} = ${id})`
        const versionBuilder = db
          .insert(entryVersions)
          .values({
            id: snapshotId,
            entryId: id,
            tenantId: snapshotTenantId(tenantId, existing),
            version: writtenVersion as unknown as number,
            data: writtenData as unknown as Record<string, unknown>,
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
          if (input.status !== undefined) {
            const current = await entriesRepository
              .findById(db, id, tenantId)
              .catch(() => undefined)
            if (current) {
              return {
                success: false,
                error: {
                  code: 'INVALID_TRANSITION',
                  message: `Entry '${id}' status changed concurrently (expected '${existing.status}', found '${current.status}')`,
                },
              }
            }
          }
          return {
            success: false,
            error: { code: 'NOT_FOUND', message: `Entry '${id}' not found` },
          }
        }
        if (snapshotRows.length === 0) {
          // The insert was skipped: a row already sits at the version SQLite assigned this
          // write. Since the version came from SQLite's own increment, no other applied
          // write shares it, so that pre-existing row cannot describe this state — warn and
          // re-derive it from the written row instead of leaving the committed state with no
          // snapshot (retention/rollback both key on that row).
          logger.warn('entry_snapshot_version_preexisting', {
            entryId: id,
            writtenVersion: updated.version,
            staleReadVersion: existing.version,
          })
          try {
            await db
              .update(entryVersions)
              .set({ data: writtenData, createdBy: userId ?? null })
              .where(
                and(
                  eq(entryVersions.entryId, id),
                  sql`${entryVersions.version} = ${writtenVersion}`
                )
              )
          } catch {
            logger.warn('entry_snapshot_repair_failed', { entryId: id, writtenVersion: updated.version })
          }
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
        return {
          success: true,
          data: scheduleSuperseded
            ? { ...updated, scheduleSuperseded: true as const }
            : updated,
        }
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
          ? await entriesRepository.updateWithVersion(
              db,
              id,
              optimisticVersion,
              {
                ...input,
                version: newVersion,
                updatedAt: now,
              },
              tenantId,
              input.status !== undefined ? existing.status : undefined
            )
          : await entriesRepository.update(
              db,
              id,
              {
                ...input,
                version: newVersion,
                updatedAt: now,
              },
              tenantId,
              input.status !== undefined ? existing.status : undefined
            )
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
      if (input.status !== undefined) {
        const current = await entriesRepository.findById(db, id, tenantId).catch(() => undefined)
        if (current) {
          return {
            success: false,
            error: {
              code: 'INVALID_TRANSITION',
              message: `Entry '${id}' status changed concurrently (expected '${existing.status}', found '${current.status}')`,
            },
          }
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
        tenantId: snapshotTenantId(tenantId, updated),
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

    return {
      success: true,
      data: scheduleSuperseded
        ? { ...updated, scheduleSuperseded: true as const }
        : updated,
    }
  },

  /**
   * Delete an entry by ID.
   *
   * `hadArmedSchedule` tells the caller whether the row carried a scheduler arm
   * (status 'scheduled' or a non-null publishAt/unpublishAt) at the moment it was
   * removed. The DO handle lives on the request/command context, not on `db`, so
   * this layer can only report the need — entries.controller.ts (REST) and
   * commands/handlers/entry-handlers.ts (command plane) are the two callers that
   * can actually cancel, and without this flag they would have to re-read a row
   * that no longer exists or cancel unconditionally and litter schedule_intents
   * with 'cancelled' rows for entries that were never scheduled.
   */
  async deleteById(
    db: Database,
    id: string,
    tenantId?: string,
    effects?: PublishingEffectsOptions
  ): Promise<
    ServiceResult<{ id: string; hadArmedSchedule?: boolean; schedulerSyncRequired?: true }>
  > {
    const existing = await entriesRepository.findById(db, id, tenantId)
    if (!existing) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Entry '${id}' not found` },
      }
    }
    const hadArmedSchedule =
      existing.status === 'scheduled' ||
      typeof existing.publishAt === 'string' ||
      typeof existing.unpublishAt === 'string'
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
    return { success: true, data: { id, hadArmedSchedule } }
  },

  /** Duplicate an entry by ID. Creates a copy with draft status and new slug. */
  async duplicate(
    db: Database,
    entryId: string,
    userId?: string,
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
        tenantId: snapshotTenantId(tenantId, existing),
        collectionId: existing.collectionId,
        slug,
        status: 'draft',
        data: existing.data,
        version: 1,
        createdAt: now,
        updatedAt: now,
      })
      await recordSnapshotQuietly(db, newEntry, userId, tenantId, now)
      return { success: true, data: newEntry }
    } catch (err) {
      // Only `entries` is written here, so a uniqueness violation that is not the
      // snapshot index is the copied slug being claimed concurrently. Drizzle moves
      // the constraint text to `cause`, so match the flattened chain, not err.message.
      const errorText = collectErrorText(err)
      if (isUniqueViolation(errorText) && !isSnapshotUniqueViolation(errorText)) {
        return {
          success: false,
          error: { code: 'DUPLICATE_SLUG', message: `Slug '${slug}' already exists in this collection` },
        }
      }
      throw err
    }
  },
}
