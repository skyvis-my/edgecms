import { logger } from '@/observability/logger'
import { and, eq, sql } from 'drizzle-orm'
import { collectionsRepository } from '@/collections/collections.repository'
import { projectEntryDataWithSchema } from './schema-projection'
import {
  normalizeRelationType,
  validateEntryFieldData,
  RELATION_IDS_MAX,
  isPlainRecord,
  type FieldDefinitionValidation,
  type FieldValidationResult,
} from './field-validation'

export { validateEntryFieldData } from './field-validation'
import { validateTransition } from '@/scheduling/lifecycle.service'
import { scheduleDeferredWork } from '@/commands/deferred-work'
import type { Database } from '@/database/db'
import { collections, entries, entryVersions } from '@/database/schema'
import { relationsRepository } from '@/relations/relations.repository'
import { newPopulateBudget, relationsResolver } from '@/relations/relations.resolver'
import { flattenLocaleFields } from '@/shared/locale'
import type { ServiceResult } from '@/shared/types/result'
import { entryStatuses, isEntryStatus } from '@/shared/schemas/entry'
import { slugify } from '@/shared/utils/slugify'
import { retentionService } from '@/versioning/retention.service'
import { ftsService } from '@/search/fts.service'
import { type EntryFilters, type EntryRow, entriesRepository } from './entries.repository'
import { assetsRepository } from '@/assets/assets.repository'
import { type PublishingEffectsOptions, runPublishingEffects } from './publishing-effects'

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

export function entryDataExceedsLimit(data: unknown): boolean {
  try {
    return entryDataUtf8Encoder.encode(JSON.stringify(data ?? null)).length > ENTRY_DATA_MAX_BYTES
  } catch {
    // Unserializable payloads fail downstream at bind time; the size gate
    // only bounds the serializable case.
    return false
  }
}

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
    const localeMap = candidate as Record<string, unknown>
    const localeValue = localeMap[defaultLocale ?? 'en']
    if (typeof localeValue === 'string' && localeValue.length > 0) {
      return slugify(localeValue)
    }
    // R35 P3-AD: fall back to any non-empty locale value instead of null.
    for (const value of Object.values(localeMap)) {
      if (typeof value === 'string' && value.length > 0) {
        return slugify(value)
      }
    }
  }

  return null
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

function extractRelationIds(field: FieldDefinitionValidation, value: unknown): string[] {
  if (value === undefined || value === null) return []
  // R10 P1-05 (MAIN parity): localizable values are per-locale maps; the
  // relations table has no locale column, so validate/sync use the union.
  if (field.localizable && typeof value === 'object' && !Array.isArray(value)) {
    const ids: string[] = []
    for (const localeValue of Object.values(value as Record<string, unknown>)) {
      ids.push(...extractRelationIds({ ...field, localizable: false }, localeValue))
    }
    return ids
  }
  if (normalizeRelationType(field) === 'one-to-one') {
    return typeof value === 'string' && value.length > 0 ? [value] : []
  }
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0)
}

async function resolveRelationTargetCollectionId(
  db: Database,
  field: FieldDefinitionValidation,
  tenantScope: string
): Promise<string | undefined> {
  const byId = field.options?.targetCollectionId
  if (typeof byId === 'string' && byId.length > 0) return byId
  const bySlug = field.options?.targetCollectionSlug
  if (typeof bySlug === 'string' && bySlug.length > 0) {
    const target = await collectionsRepository.findBySlug(db, bySlug, tenantScope)
    return target?.id
  }
  return undefined
}

interface RelationTargetValidationContext {
  fields: readonly FieldDefinitionValidation[]
  tenantId?: string
}

/**
 * Validate relation-field ids in `data` against their configured target
 * collections (tenant-scoped existence + collection match). Fields
 * without a configured target are existence-checked only. Localizable
 * fields are skipped (per-locale maps are a separate shape; see P3).
 * Returns an error message, or null when valid.
 */
export async function validateEntryRelationTargets(
  db: Database,
  collection: RelationTargetValidationContext & { tenantId?: string },
  data: Record<string, unknown>,
  tenantId?: string
): Promise<string | null> {
  const tenantScope = tenantId ?? collection.tenantId ?? 'global'
  for (const field of collection.fields) {
    if (field.type !== 'relation') continue
    if (!(field.name in data)) continue
    const ids = extractRelationIds(field, data[field.name])
    if (ids.length === 0) continue
    const uniqueIds = [...new Set(ids)]
    // R17 P1-01: a one-to-one field may link at most ONE distinct entry
    // across all locales — the relations table has no locale column and
    // a unique (source, field) constraint, so a multi-locale union could
    // never sync faithfully (later links threw and were swallowed).
    if (normalizeRelationType(field) === 'one-to-one' && uniqueIds.length > 1) {
      return `Field '${field.name}' is one-to-one but links ${uniqueIds.length} distinct entries across locales`
    }
    if (uniqueIds.length > RELATION_IDS_MAX) {
      return `Field '${field.name}' exceeds the maximum of ${RELATION_IDS_MAX} relation ids`
    }
    const configuredTargetId = await resolveRelationTargetCollectionId(db, field, tenantScope)
    const targets = await entriesRepository.findByIds(db, uniqueIds, tenantScope)
    const byId = new Map(targets.map((row) => [row.id, row]))
    for (const id of uniqueIds) {
      const target = byId.get(id)
      if (!target) {
        return `Field '${field.name}' references entry '${id}' which does not exist in this tenant`
      }
      if (configuredTargetId && target.collectionId !== configuredTargetId) {
        return `Field '${field.name}' entry '${id}' does not belong to the configured target collection`
      }
    }
  }
  return null
}

/**
 * R41 PE-111: enforce media field `accept` / `maxSizeBytes` options (the
 * field editor exposes them; nothing enforced them). Only explicit
 * {assetId} references are checked — string values may be external URLs.
 * Missing explicit references are errors (relation-target contract).
 */
function collectExplicitMediaAssetIds(value: unknown, into = new Set<string>()): string[] {
  if (Array.isArray(value)) {
    for (const item of value) collectExplicitMediaAssetIds(item, into)
    return [...into]
  }
  if (!value || typeof value !== 'object') return [...into]
  const rec = value as Record<string, unknown>
  if (typeof rec.assetId === 'string' && rec.assetId.trim().length > 0) {
    into.add(rec.assetId)
  }
  for (const child of Object.values(rec)) collectExplicitMediaAssetIds(child, into)
  return [...into]
}

function mediaMimeAccepted(
  asset: { mimeType?: unknown; filename?: unknown },
  tokens: string[]
): boolean {
  const mime = typeof asset.mimeType === 'string' ? asset.mimeType.toLowerCase() : ''
  const filename = typeof asset.filename === 'string' ? asset.filename.toLowerCase() : ''
  for (const token of tokens) {
    if (token.startsWith('.')) {
      if (filename.endsWith(token)) return true
    } else if (token.endsWith('/*')) {
      if (mime.startsWith(token.slice(0, -1))) return true
    } else if (mime === token) {
      return true
    }
  }
  return false
}

// R43 PE-232: the field editor writes `accept` as string[] while API
// consumers historically wrote a comma string — enforce both forms.
function parseMediaAcceptTokens(accept: unknown): string[] {
  const parts =
    typeof accept === 'string'
      ? accept.split(',')
      : Array.isArray(accept)
        ? accept.flatMap((token) => (typeof token === 'string' ? token.split(',') : []))
        : []
  return parts.map((token) => token.trim().toLowerCase()).filter(Boolean)
}

export async function validateEntryMediaAssets(
  db: Database,
  collection: {
    fields: Array<{ name: string; type: string; options?: Record<string, unknown> }>
    tenantId?: string
  },
  data: Record<string, unknown>,
  tenantId?: string
): Promise<string | null> {
  const tenantScope = tenantId ?? collection.tenantId ?? 'global'
  const checkValue = async (
    path: string,
    options: Record<string, unknown>,
    value: unknown
  ): Promise<string | null> => {
    const acceptTokens = parseMediaAcceptTokens(options.accept)
    const maxSizeBytes =
      typeof options.maxSizeBytes === 'number' && options.maxSizeBytes > 0
        ? options.maxSizeBytes
        : null
    // R42 PE-134: existence-check explicit refs even when the field
    // declares no accept/maxSizeBytes (contract above); MIME/size
    // checks below stay conditional on configuration.
    const assetIds = collectExplicitMediaAssetIds(value)
    if (assetIds.length === 0) return null
    const assets = await assetsRepository.findByIds(db, assetIds, tenantScope)
    const byId = new Map(assets.map((asset) => [asset.id, asset]))
    for (const id of assetIds) {
      const asset = byId.get(id)
      if (!asset) {
        return `Field '${path}' references asset '${id}' which does not exist in this tenant`
      }
      if (acceptTokens.length > 0 && !mediaMimeAccepted(asset, acceptTokens)) {
        return `Field '${path}' asset '${id}' MIME type '${asset.mimeType}' is not in accepted types (${acceptTokens.join(', ')})`
      }
      if (maxSizeBytes && asset.size > maxSizeBytes) {
        return `Field '${path}' asset '${id}' exceeds the max size of ${maxSizeBytes} bytes`
      }
    }
    return null
  }
  for (const field of collection.fields ?? []) {
    if (!(field.name in data)) continue
    if (field.type === 'media') {
      const err = await checkValue(
        field.name,
        (field.options ?? {}) as Record<string, unknown>,
        data[field.name]
      )
      if (err) return err
    } else if (field.type === 'array' && Array.isArray(data[field.name])) {
      // R43 PE-217: array itemFields media subfields were never visited
      // (SAAS field-tree walk parity); itemField options carry
      // accept/maxSizeBytes when the editor set them.
      const itemFields = (((field.options ?? {}).itemFields ?? []) as Array<{
        name: string
        type: string
        options?: Record<string, unknown>
      }>)
      const items = data[field.name] as unknown[]
      for (let idx = 0; idx < items.length; idx++) {
        const item = items[idx]
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue
        const record = item as Record<string, unknown>
        for (const itemField of itemFields) {
          if (itemField.type !== 'media' || !(itemField.name in record)) continue
          const err = await checkValue(
            `${field.name}[${idx}].${itemField.name}`,
            (itemField.options ?? {}) as Record<string, unknown>,
            record[itemField.name]
          )
          if (err) return err
        }
      }
    }
  }
  return null
}

/**
 * Reconcile relations-table rows for one entry to match its committed
 * data. Best-effort by contract (callers invoke post-commit): failures
 * are logged loudly, never thrown into a committed write. Targets that
 * no longer resolve are pruned rather than linked.
 */
export async function syncEntryRelationRows(
  db: Database,
  collection: RelationTargetValidationContext & { tenantId?: string; id: string },
  entryId: string,
  data: Record<string, unknown>,
  tenantId?: string
): Promise<void> {
  const tenantScope = tenantId ?? collection.tenantId ?? 'global'
  try {
    for (const field of collection.fields) {
      if (field.type !== 'relation') continue
      const ids = extractRelationIds(field, data[field.name])
      const uniqueIds = [...new Set(ids)]
      // R17 P1-01: abort this field on a multi-target one-to-one union
      // (rollback/duplicate paths bypass validation) — linking the first
      // and swallowing the unique violation left half-synced rows.
      if (normalizeRelationType(field) === 'one-to-one' && uniqueIds.length > 1) {
        logger.error('relation_sync_one_to_one_union_rejected', {
          entryId,
          field: field.name,
          distinctTargets: uniqueIds.length,
        })
        continue
      }
      const configuredTargetId = await resolveRelationTargetCollectionId(db, field, tenantScope)
      const targetsById = new Map<string, EntryRow>()
      let validIds = uniqueIds
      if (uniqueIds.length > 0) {
        // R10 P2-13 (MAIN parity): a failed read aborts this field's sync
        // instead of emptying validIds and unlinking every row.
        let targets: Awaited<ReturnType<typeof entriesRepository.findByIds>>
        try {
          // R21 P2-11: fetch EVERY id in batch-capped chunks. Slicing to
          // the first 100 then filtering the full list treated ids 101+
          // as dead and unlinked their live rows (reachable via
          // duplicate/rollback copying >100-id data verbatim).
          targets = []
          for (let i = 0; i < uniqueIds.length; i += RELATION_IDS_MAX) {
            targets.push(
              ...(await entriesRepository.findByIds(
                db,
                uniqueIds.slice(i, i + RELATION_IDS_MAX),
                tenantScope
              ))
            )
          }
        } catch (err) {
          logger.error('relation_sync_read_failed', {
            entryId,
            field: field.name,
            error: err instanceof Error ? err.message : String(err),
          })
          continue
        }
        for (const row of targets) targetsById.set(row.id, row)
        validIds = uniqueIds.filter((id) => {
          const target = targetsById.get(id)
          return target !== undefined && (!configuredTargetId || target.collectionId === configuredTargetId)
        })
      }
      const existing = await relationsRepository.findBySourceEntry(
        db,
        entryId,
        field.name,
        tenantScope
      )
      const existingTargets = new Set(existing.map((row) => row.targetEntryId))
      for (const row of existing) {
        if (!validIds.includes(row.targetEntryId)) {
          await relationsRepository.unlinkByEntries(db, entryId, row.targetEntryId, field.name, tenantScope)
        }
      }
      const now = new Date().toISOString()
      for (const [index, targetId] of validIds.entries()) {
        if (existingTargets.has(targetId)) {
          // R37 P2-8: reconcile order for surviving rows (reorder via save
          // previously never reached populated order).
          const existingRow = existing.find((row) => row.targetEntryId === targetId)
          if (existingRow && (existingRow.sortOrder ?? 0) !== index) {
            await Promise.resolve()
              .then(() =>
                relationsRepository.updateSortOrder?.(
                  db,
                  entryId,
                  targetId,
                  field.name,
                  index,
                  tenantId
                )
              )
              .catch(() => undefined)
          }
          continue
        }
        await relationsRepository.link(db, {
          id: crypto.randomUUID(),
          sourceEntryId: entryId,
          targetEntryId: targetId,
          sourceCollectionId: collection.id,
          targetCollectionId: configuredTargetId ?? targetsById.get(targetId)?.collectionId ?? collection.id,
          relationType: normalizeRelationType(field),
          fieldName: field.name,
          sortOrder: index,
          tenantId: tenantScope,
          createdAt: now,
          updatedAt: now,
        })
      }
    }
  } catch (err) {
    console.error('entry_relation_rows_sync_failed', {
      entryId,
      error: err instanceof Error ? err.message : String(err),
    })
    // R41 PE-76: propagate — callers (create/update/env-push) must not
    // report success while populate reads stale relation rows. The
    // entry row itself is already written; a retry of the save
    // reconciles relations idempotently.
    throw err
  }
}

function parsePopulateQuery(populate?: string, depth?: string): {
  fieldNames: string[] | null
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
  // R15 P2-29 (MAIN parity): '*' is a wildcard, not a field name — passing
  // it through made the relations repository query field_name IN ('*'),
  // so ?populate=* populated nothing on the admin surface. resolveAll
  // maps to the resolver's fieldNames=[] (resolve every relation field);
  // '*' subsumes co-listed names exactly like MAIN.
  const resolveAll = requested.includes('*')
  const fieldNames = requested.filter((field) => field !== '*')
  const parsedDepth = depth ? Number(depth) : 1
  const maxDepth = Math.min(Math.max(Number.isFinite(parsedDepth) ? parsedDepth : 1, 1), 3)
  return { fieldNames: resolveAll ? [] : fieldNames, resolveAll, maxDepth }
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
    if (!existingSlugs.has(baseSlug)) {
      // R36 AB: the base slug itself can sit outside the capped window.
      const baseTaken = await Promise.resolve()
        .then(() =>
          entriesRepository.findByCollectionAndSlug(db, collectionId, baseSlug, tenantId)
        )
        .catch(() => undefined)
      if (!baseTaken) return baseSlug
    }
    let suffix = 1
    let attempts = 0
    let candidate = `${baseSlug}-${suffix}`
    while (existingSlugs.has(candidate) && attempts < 100) {
      suffix++
      candidate = `${baseSlug}-${suffix}`
      attempts++
    }
    // R36 AB: exact-probe the candidate outside the capped prefix window.
    let probe = candidate
    let probeAttempts = 0
    while (
      probeAttempts < 1000 &&
      (await Promise.resolve()
        .then(() =>
          entriesRepository.findByCollectionAndSlug(db, collectionId, probe, tenantId)
        )
        .catch(() => undefined))
    ) {
      probe = `${baseSlug}-${suffix + probeAttempts + 1}`
      probeAttempts++
    }
    return probe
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
  originalSlug: string,
  // R9 P1-05: when set, a UNIQUE loss means the canonical singleton row
  // won the race — report SINGLETON_EXISTS instead of suffix-retrying.
  singletonCollectionSlug?: string
): Promise<ServiceResult<EntryRow>> {
  try {
    const row = await entriesRepository.create(db, { ...base, slug, version: 1 })
    return { success: true, data: row }
  } catch (err) {
    if (!isUniqueViolation(err)) throw err
    if (singletonCollectionSlug) {
      return {
        success: false,
        error: {
          code: 'SINGLETON_EXISTS',
          message: `Collection '${singletonCollectionSlug}' is a singleton and already has an entry; use updateSingleton`,
        },
      }
    }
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

async function updateMissResultForStatusCas(
  db: Database,
  id: string,
  input: UpdateEntryInput,
  existing: EntryRow,
  optimisticVersion: number | undefined,
  tenantId?: string
): Promise<{ success: false; error: ServiceError }> {
  // P2-4: a lifecycle write that CASed on the read status and matched 0 rows
  // lost to a concurrent transition; report that instead of NOT_FOUND.
  if (optimisticVersion === undefined && input.status !== undefined) {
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
  return updateMissResult(id, optimisticVersion, existing.version)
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

/**
 * R13 P1-2 (MAIN parity): Drizzle wraps driver failures in DrizzleQueryError
 * whose message is only the SQL + params; the SQLite/D1 constraint text lives
 * on `cause`. Walk the chain so uniqueness classification is not dead code.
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

function uniqueConstraintTargets(errorText: string): string[] {
  const match = /unique constraint failed:\s*([^\n"']*)/i.exec(errorText)
  const listed = match?.[1]
  if (!listed) return []
  return listed
    .split(',')
    .map((target) => target.trim().toLowerCase())
    .filter((target) => target.length > 0)
}

function isUniqueViolation(err: unknown): boolean {
  const errorText = collectErrorText(err)
  return (
    /unique constraint failed/i.test(errorText) ||
    /sqlite_constraint/i.test(errorText) ||
    /entries_collection_slug_unique|entry_versions_entry_version_unique/i.test(errorText) ||
    (/unique/i.test(errorText) && /(violat|failed)/i.test(errorText))
  )
}

function isSnapshotUniqueViolation(err: unknown): boolean {
  const errorText = collectErrorText(err)
  const targets = uniqueConstraintTargets(errorText)
  if (targets.length > 0) return targets.some((target) => target.startsWith('entry_versions.'))
  return (
    /entry_versions_entry_version_unique/i.test(errorText) ||
    (isUniqueViolation(err) && /entry_versions/i.test(errorText))
  )
}

/** R13 P1-1 (MAIN parity): snapshot the WRITTEN row so every version has a
 * history row describing the state that carries it; never fails the write. */
async function recordSnapshotQuietly(
  db: Database,
  row: { id: string; version: number; data: Record<string, unknown> },
  userId: string | undefined,
  createdAt: string
): Promise<void> {
  try {
    await db
      .insert(entryVersions)
      .values({
        id: crypto.randomUUID(),
        entryId: row.id,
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

async function validateSlugChange(
  db: Database,
  existing: EntryRow,
  input: UpdateEntryInput,
  id: string,
  tenantId?: string
): Promise<ServiceError | null> {
  // R36 P2: literal empty-string slug must reach the slugify-empty
  if (input.slug === undefined || input.slug === existing.slug) return null
  const slugified = slugify(input.slug)
  // R35 P2-7: never store an empty slug ('!!!' slugifies to '').
  if (!slugified) {
    return { code: 'VALIDATION_ERROR', message: 'Slug must contain at least one letter or digit' }
  }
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
  now: string,
  tenantScope?: string
): Promise<ServiceResult<EntryRow> | null> {
  const newVersion = existing.version + 1
  const snapshotId = crypto.randomUUID()
  try {
    // SQL-assigned increment (MAIN parity): concurrent CAS-less saves must not
    // collide on the snapshot key and be misreported as DUPLICATE_SLUG.
    const setPayload = {
      ...input,
      version: sql`${entries.version} + 1` as unknown as number,
      updatedAt: now,
    }
    // P2-4 status CAS + P3-7 tenant EXISTS, mirroring the repository update.
    const writeConditions = [
      eq(entries.id, id),
      ...(optimisticVersion !== undefined ? [eq(entries.version, optimisticVersion)] : []),
      ...(input.status !== undefined ? [eq(entries.status, existing.status)] : []),
      ...(tenantScope !== undefined
        ? [
            sql`EXISTS (SELECT 1 FROM ${collections} WHERE ${collections.id} = ${entries.collectionId} AND ${collections.tenantId} = ${tenantScope})`,
          ]
        : []),
    ]
    const updateBuilder = db.update(entries).set(setPayload).where(and(...writeConditions)).returning()
    // R13 P1-1 (MAIN parity): snapshot the WRITTEN row via correlated
    // subqueries in the same statement, not the pre-update row.
    const writtenVersion = sql`(SELECT ${entries.version} FROM ${entries} WHERE ${entries.id} = ${id})`
    const writtenData = sql`(SELECT ${entries.data} FROM ${entries} WHERE ${entries.id} = ${id})`
    const versionBuilder = db
      .insert(entryVersions)
      .values({
        id: snapshotId,
        entryId: id,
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
      // Remove a snapshot this call inserted but whose write missed (MAIN parity).
      try {
        await db.delete(entryVersions).where(eq(entryVersions.id, snapshotId))
      } catch {
        // Best-effort orphan cleanup.
      }
      return updateMissResultForStatusCas(db, id, input, existing, optimisticVersion, tenantScope)
    }
    if (snapshotRows.length === 0) {
      // R42 PE-179 (MAIN parity): the snapshot insert was skipped — a row
      // already sits at the version this write landed on, describing some
      // other state. Repair it from the written row (retention/rollback
      // key on that row).
      logger.warn('entry_snapshot_version_preexisting', {
        entryId: id,
        writtenVersion: updated.version,
      })
      try {
        await db
          .update(entryVersions)
          .set({ data: writtenData as unknown as Record<string, unknown>, createdBy: userId ?? null })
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
    scheduleDeferredWork(undefined, retentionService.enforceRetention(db, id, {}, tenantScope), 'version_retention')
    return { success: true, data: updated }
  } catch (err) {
    if (isUniqueViolation(err)) {
      // Snapshot-key collisions are version conflicts, never slug conflicts.
      if (isSnapshotUniqueViolation(err)) {
        return {
          success: false,
          error: {
            code: 'VERSION_CONFLICT',
            message: `Entry '${id}' was modified concurrently (expected version ${existing.version})`,
          },
        }
      }
      return { success: false, error: DUPLICATE_SLUG_ERROR }
    }
    const isRealD1 = typeof (db as unknown as { batch?: unknown }).batch === 'function'
    if (isRealD1 && !/batch/i.test(collectErrorText(err))) {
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
  tenantId?: string,
  expectedStatus?: string
): Promise<{ success: true; data: EntryRow | undefined } | { success: false; error: ServiceError }> {
  const payload = { ...input, version: newVersion, updatedAt: now }
  try {
    const updated =
      optimisticVersion !== undefined
        ? await entriesRepository.updateWithVersion(db, id, optimisticVersion, payload, tenantId, expectedStatus)
        : await entriesRepository.update(db, id, payload, tenantId, expectedStatus)
    return { success: true, data: updated }
  } catch (err) {
    if (isUniqueViolation(err)) {
      return { success: false, error: DUPLICATE_SLUG_ERROR }
    }
    throw err
  }
}

type ServiceError = { code: string; message: string }

function scheduleFtsSync(
  db: Database,
  row: Pick<EntryRow, 'id' | 'collectionId' | 'status' | 'data' | 'slug'>,
  tenantScope?: string | null
): void {
  const promise =
    row.status === 'published'
      ? ftsService.syncPublishedEntry(
          db,
          {
            id: row.id,
            tenantId: tenantScope ?? undefined,
            collectionId: row.collectionId,
            data: row.data,
            slug: row.slug,
          }
        )
      : ftsService.removeEntry(db, row.id, tenantScope ?? undefined)
  scheduleDeferredWork(undefined, promise, 'fts_sync')
}

// R38 P2: apply the renamedFrom/defaultValue schema projection on reads
// (rollback already did). Without it a field rename strands entry data
// under the old key on every normal read path. Collections are cached
// per call; rows are fresh Drizzle results, safe to project in place.
type ProjectableCollection = Awaited<ReturnType<typeof collectionsRepository.findById>>

async function projectEntryRows(
  db: Database,
  rows: EntryRow[],
  tenantId?: string,
  cache: Map<string, ProjectableCollection | undefined> = new Map()
): Promise<void> {
  for (const row of rows) {
    if (!cache.has(row.collectionId)) {
      const collection = await Promise.resolve()
        .then(() => collectionsRepository.findById(db, row.collectionId, tenantId))
        .catch(() => undefined)
      cache.set(row.collectionId, collection ?? undefined)
    }
    const fields = cache.get(row.collectionId)?.fields ?? []
    if (fields.some((f) => f.renamedFrom !== undefined || f.defaultValue !== undefined)) {
      row.data = projectEntryDataWithSchema(row.data, fields)
    }
  }
}

export const entriesService = {
  async findAll(
    db: Database,
    filters: EntryFilters = {},
    tenantId?: string,
    projectionCache?: Map<string, ProjectableCollection | undefined>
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
    const rawPerPage = filters.perPage ?? 20
    const perPage = Math.min(100, Math.max(1, Number.isFinite(rawPerPage) ? Math.floor(rawPerPage) : 20))
    // R37 P3: echo the clamped page the repository serves (raw page with
    // clamped rows gave wrong hasMore/presentation past the window).
    const page = Math.min(
      Math.max(1, Number.isFinite(rawPage) ? rawPage : 1),
      Math.max(1, Math.floor(10000 / perPage))
    )
    // Lexical q search (MAIN picker parity): server-side across ALL pages
    // of the collection. Fork FTS (entries_fts) indexes published rows
    // only, so the admin list searches slug + serialized data with a
    // tenant-scoped LIKE instead — drafts stay reachable for pickers.
    const searchQuery = filters.q?.trim()
    const extraConditions = [...(filters.extraConditions ?? [])]
    if (searchQuery) {
      const pattern = '%' + searchQuery.replace(/[%_\\]/g, '\\$&') + '%'
      extraConditions.push(
        sql`(${entries.slug} LIKE ${pattern} ESCAPE '\\' OR ${entries.data} LIKE ${pattern} ESCAPE '\\')`
      )
    }
    const { rows, total } = await entriesRepository.findAll(db, {
      collectionId: effectiveCollectionId,
      tenantId,
      status: filters.status,
      page,
      perPage,
      extraConditions,
      orderByClause: filters.orderByClause,
    })

    await projectEntryRows(db, rows, tenantId, projectionCache)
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
    await projectEntryRows(db, data, tenantId)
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
    await projectEntryRows(db, [entry], tenantId)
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
      await projectEntryRows(db, [entry], tenantId)
      return { success: true, data: entry }
    }

    const collection = await collectionsRepository.findById(db, entry.collectionId, tenantId)
    if (!collection) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Collection '${entry.collectionId}' not found` },
      }
    }

    // R38 P2: project rename/default onto raw data before locale flatten.
    entry.data = projectEntryDataWithSchema(entry.data, collection.fields)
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
    const { fieldNames, resolveAll, maxDepth } = parsePopulateQuery(options.populate, options.depth)
    if (!fieldNames || (!resolveAll && fieldNames.length === 0)) {
      return baseResult
    }
    // R26 P1: surface populate truncation on the response (MAIN parity)
    // instead of silently returning a partial payload as complete.
    const populateBudget = newPopulateBudget()
    const populatedEntry = await relationsResolver.populate(
      db, baseResult.data, fieldNames, 1, maxDepth, new Set(), tenantId, false, populateBudget
    )
    return {
      success: true,
      data: {
        ...populatedEntry,
        ...(populateBudget.truncated ? { populateTruncated: true } : {}),
      } as EntryRow,
    }
  },

  async findAllWithLocale(
    db: Database,
    filters: EntryFilters & { locale?: string } = {},
    tenantId?: string
  ): Promise<ServiceResult<{ entries: EntryRow[]; total: number; page: number; perPage: number }>> {
    const { locale, ...entryFilters } = filters

    const projectionCache = new Map<string, ProjectableCollection | undefined>()
    const result = await entriesService.findAll(db, entryFilters, tenantId, projectionCache)
    if (!result.success) {
      return result
    }

    if (!locale) {
      return result
    }

    const uniqueCollectionIds = Array.from(
      new Set(result.data.entries.map((entry) => entry.collectionId))
    )
    // Reuse the projection cache findAll already populated (one fetch per
    // collection across projection + flatten); fetch only misses.
    for (const collectionId of uniqueCollectionIds) {
      if (!projectionCache.has(collectionId)) {
        const collection = await Promise.resolve()
          .then(() => collectionsRepository.findById(db, collectionId, tenantId))
          .catch(() => undefined)
        projectionCache.set(collectionId, collection ?? undefined)
      }
    }
    const collectionCache = projectionCache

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
    const { fieldNames, resolveAll, maxDepth } = parsePopulateQuery(populate, depth)
    if (!fieldNames || (!resolveAll && fieldNames.length === 0)) {
      return baseResult
    }
    const populateBudget = newPopulateBudget()
    const populatedEntries =
      typeof relationsResolver.populateMany === 'function'
        ? await relationsResolver.populateMany(
            db,
            baseResult.data.entries,
            fieldNames,
            1,
            maxDepth,
            new Set(),
            tenantId,
            false,
            populateBudget
          )
        : await Promise.all(
            baseResult.data.entries.map((entry) =>
              // R27 P3: depth args were swapped (maxDepth, 1) — depth>maxDepth
              // made the fallback return entries unpopulated.
              relationsResolver.populate(
                db,
                entry,
                fieldNames,
                1,
                maxDepth,
                new Set(),
                tenantId,
                false,
                populateBudget
              )
            )
          )
    return {
      success: true,
      data: {
        ...baseResult.data,
        entries: populatedEntries,
        // R26 P1: truncated populate is reported, never silent (MAIN parity).
        ...(populateBudget.truncated ? { populateTruncated: true } : {}),
      },
    }
  },

  async create(
    db: Database,
    input: CreateEntryInput,
    _userId?: string,
    tenantId?: string,
    effects?: PublishingEffectsOptions
  ): Promise<ServiceResult<EntryRow>> {
    const collection = await collectionsRepository.findById(db, input.collectionId, tenantId)
    if (!collection) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Collection '${input.collectionId}' not found` },
      }
    }

    // R8 P1#2 (MAIN parity): singleton collections hold at most one entry;
    // ordinary create must not mint competing rows behind newest-wins reads.
    if (collection.singleton) {
      const { total } = await entriesRepository.findAll(db, {
        collectionId: collection.id,
        tenantId: tenantId ?? collection.tenantId,
        page: 1,
        perPage: 1,
      })
      if (total > 0) {
        return {
          success: false,
          error: {
            code: 'SINGLETON_EXISTS',
            message: `Collection '${collection.slug}' is a singleton and already has an entry; use updateSingleton`,
          },
        }
      }
    }

    // R39 P2 (projection cluster, MAIN parity): project defaults/renames
    // BEFORE validation so the validated row is the row written — the
    // R38 fill sat after validation, so required fields satisfied only
    // by a default still failed create.
    if (input.data && collection.fields) {
      input.data = projectEntryDataWithSchema(input.data, collection.fields)
    }

    const dataValidation = validateEntryDataAgainstCollection(input.data, collection, true)
    if (!dataValidation.valid) {
      return { success: false, error: dataValidation.error }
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

    // R8 P1#3 (MAIN parity): validate relation targets (tenant-scoped).
    const relationError = await validateEntryRelationTargets(db, collection, input.data, tenantId)
    if (relationError) {
      return { success: false, error: { code: 'VALIDATION_ERROR', message: relationError } }
    }

    const mediaError = await validateEntryMediaAssets(db, collection, input.data, tenantId)
    if (mediaError) {
      return { success: false, error: { code: 'VALIDATION_ERROR', message: mediaError } }
    }

    const statusResult = validateEntryStatus(input.status ?? 'draft')
    if (!statusResult.valid) {
      return { success: false, error: statusResult.error }
    }
    const status = statusResult.status

    // P2-3: create has no publishAt field, so a directly-scheduled row could
    // never be armed. Route schedulers through schedulePublish instead.
    if (status === 'scheduled') {
      return {
        success: false,
        error: {
          code: 'INVALID_TRANSITION',
          message: 'Entries cannot be created directly in scheduled status; use schedulePublish with a publishAt',
        },
      }
    }

    // Ticket 9 (MAIN parity): direct creation obeys the same lifecycle
    // matrix as commands — a new entry starts as draft, so any other status
    // is a draft -> status transition and must be allowed.
    if (status !== 'draft') {
      const transition = validateTransition('draft', status)
      if (!transition.valid) {
        return {
          success: false,
          error: { code: 'INVALID_TRANSITION', message: transition.error },
        }
      }
    }

    let slug: string | null
    if (typeof input.slug === 'string') {
      slug = slugify(input.slug)
      // R38 P3: explicit empty/punctuation-only slug rejects on create too
      // (update already rejects; create previously randomized it).
      if (!slug && !collection.singleton) {
        return {
          success: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Slug must contain at least one letter or digit',
          },
        }
      }
    } else {
      slug = deriveSlugFromData(input.data, collection.defaultLocale)
    }
    if (!slug) {
      slug = crypto.randomUUID().slice(0, 8)
    }
    // R9 P1-05 (MAIN parity): canonical singleton slug arbitrates races.
    if (collection.singleton) {
      slug = '__singleton__'
    }

    const finalSlug = collection.singleton
      ? slug
      : await generateUniqueSlug(db, input.collectionId, slug, tenantId)

    const now = new Date().toISOString()
    const created = await createEntryWithSlugRetry(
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
      slug,
      collection.singleton ? collection.slug : undefined
    )
    if (created.success) {
      await recordSnapshotQuietly(db, created.data, _userId, now)
      // R8 P1#3 (MAIN parity): mirror relations rows.
      // R42 PE-145: sync failure must not skip FTS/effects for a
      // committed row — capture, run them, then fail the result.
      let relationSyncError: unknown
      try {
        await syncEntryRelationRows(db, collection, created.data.id, created.data.data as Record<string, unknown>, tenantId)
      } catch (syncErr) {
        relationSyncError = syncErr
      }
      scheduleFtsSync(db, created.data, collection.tenantId ?? tenantId)
      await runPublishingEffects({
        db,
        effects,
        action: 'create',
        entryId: created.data.id,
        collectionId: input.collectionId,
        collectionSlug: collection.slug,
        after: created.data,
        tenantId,
      })
      if (relationSyncError) {
        return {
          success: false,
          error: {
            code: 'RELATION_SYNC_FAILED',
            message: relationSyncError instanceof Error ? relationSyncError.message : String(relationSyncError),
          },
        }
      }
    }
    return created
  },

  async update(
    db: Database,
    id: string,
    input: UpdateEntryInput,
    userId?: string,
    optimisticVersion?: number,
    tenantId?: string,
    effects?: PublishingEffectsOptions
  ): Promise<ServiceResult<EntryRow & { scheduleSuperseded?: true }>> {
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

    // R36 P2-4: updates are top-level patches merged over stored data;
    // validation below stays patch-scoped (partial bulk/MCP/AI updates
    // are a contract), persistence writes the merged blob.
    let mergedData = input.data
      ? { ...((existing.data as Record<string, unknown> | null) ?? {}), ...input.data }
      : undefined
    // R37 P2-6: deep-merge locale maps for localizable fields so a
    // partial-locale patch ({title:{en}}) keeps sibling translations
    // instead of clobbering the whole map.
    if (mergedData && input.data) {
      for (const field of collection.fields) {
        if (!field.localizable) continue
        const existingValue = (existing.data as Record<string, unknown> | null)?.[field.name]
        const patchValue = input.data[field.name]
        if (
          existingValue &&
          typeof existingValue === 'object' &&
          !Array.isArray(existingValue) &&
          patchValue &&
          typeof patchValue === 'object' &&
          !Array.isArray(patchValue)
        ) {
          mergedData[field.name] = {
            ...(existingValue as Record<string, unknown>),
            ...(patchValue as Record<string, unknown>),
          }
        }
      }
    }

    // R39 P2: project the merged row (rename/default) so persistence,
    // size limits, and publish revalidation all see the stored shape.
    // Patch-scoped validation below stays on the raw patch (R36 contract).
    if (mergedData && collection.fields) {
      mergedData = projectEntryDataWithSchema(mergedData, collection.fields)
    }

    if (input.data) {
      const dataValidation = validateEntryDataAgainstCollection(input.data, collection, false)
      if (!dataValidation.valid) {
        return { success: false, error: dataValidation.error }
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
      if (mergedData && entryDataExceedsLimit(mergedData)) {
        return {
          success: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: `Entry data exceeds the ${ENTRY_DATA_MAX_BYTES} byte serialized limit`,
          },
        }
      }

      // R8 P1#3 (MAIN parity): validate relation targets in the patch.
      const relationError = await validateEntryRelationTargets(db, collection, input.data, tenantId)
      if (relationError) {
        return { success: false, error: { code: 'VALIDATION_ERROR', message: relationError } }
      }

      const mediaError = await validateEntryMediaAssets(db, collection, input.data, tenantId)
      if (mediaError) {
        return { success: false, error: { code: 'VALIDATION_ERROR', message: mediaError } }
      }
    }

    if (input.status) {
      const statusResult = validateEntryStatus(input.status)
      if (!statusResult.valid) {
        return { success: false, error: statusResult.error }
      }
    }

    // Ticket 9 (MAIN parity): status changes must be matrix-allowed on the
    // REST/service path too, not only in command handlers.
    if (input.status && input.status !== existing.status) {
      const transition = validateTransition(existing.status, input.status)
      if (!transition.valid) {
        return {
          success: false,
          error: { code: 'INVALID_TRANSITION', message: transition.error },
        }
      }
    }

    // R36 P3-B: entering published/scheduled revalidates the FULL merged
    // row against required fields — partial patches stay legal for drafts,
    // but a publish arm must not ship a row missing required content.
    if (
      input.status !== undefined &&
      input.status !== existing.status &&
      (input.status === 'published' || input.status === 'scheduled')
    ) {
      // R39 P2: status-only publishes validate the row as reads see it
      // (projected), even though no data rewrite ships with them.
      const publishData =
        mergedData ??
        projectEntryDataWithSchema(
          (existing.data as Record<string, unknown> | null) ?? {},
          collection.fields
        )
      const publishValidation = validateEntryDataAgainstCollection(
        publishData,
        collection,
        true
      )
      if (!publishValidation.valid) {
        return { success: false, error: publishValidation.error }
      }
      // R38 P2: relation targets revalidated on the merged row (MAIN
      // parity) — status-only publishes skipped the patch-only check.
      const publishRelationError = await validateEntryRelationTargets(
        db,
        collection,
        publishData,
        tenantId
      )
      if (publishRelationError) {
        return { success: false, error: { code: 'VALIDATION_ERROR', message: publishRelationError } }
      }
      const publishMediaError = await validateEntryMediaAssets(
        db,
        collection,
        publishData,
        tenantId
      )
      if (publishMediaError) {
        return { success: false, error: { code: 'VALIDATION_ERROR', message: publishMediaError } }
      }
    }

    // A status change away from 'scheduled' supersedes any armed schedule:
    // clear the timestamps here (only layer seeing existing+input) and report
    // `scheduleSuperseded` so the caller, which owns the scheduler DO binding,
    // can cancel the arm. Same-status edits keep timestamps (data-edit
    // contract) — repeating status:'published' must not drop a pending
    // unpublishAt.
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

    // R4 P2: a non-null schedule timestamp must parse — an unparseable
    // value yields NaN due times that wedge DO queue sort/arm.
    for (const [field, value] of [
      ['publishAt', input.publishAt],
      ['unpublishAt', input.unpublishAt],
    ] as const) {
      if (typeof value === 'string' && value.length > 0 && Number.isNaN(Date.parse(value))) {
        return {
          success: false,
          error: {
            code: 'INVALID_TRANSITION',
            message: `${field} must be a parseable date string (ISO 8601)`,
          },
        }
      }
    }

    // R39 P2 (timestamp normalization, MAIN parity): canonicalize
    // schedule timestamps to ISO-Z at the write boundary.
    if (typeof input.publishAt === 'string' && input.publishAt.length > 0) {
      input.publishAt = new Date(input.publishAt).toISOString()
    }
    if (typeof input.unpublishAt === 'string' && input.unpublishAt.length > 0) {
      input.unpublishAt = new Date(input.unpublishAt).toISOString()
    }

    // P2-3: the resulting state must not be 'scheduled' without a publishAt
    // (nothing would ever arm it). schedulePublish always supplies one.
    const resultingStatus = input.status ?? existing.status
    // W5-08 P3: ENTERING 'scheduled' requires this update to supply
    // publishAt — accepting a pre-existing one lets a generic update strand
    // the row with no intent/DO arm. Already-scheduled rows keep the
    // data-edit path (same-status edits stay legal; legacy stranded rows
    // must remain editable/cancellable).
    if (resultingStatus === 'scheduled' && existing.status !== 'scheduled' && !input.publishAt) {
      return {
        success: false,
        error: {
          code: 'INVALID_TRANSITION',
          message: 'Scheduled entries require a publishAt; use schedulePublish',
        },
      }
    }

    const slugError = await validateSlugChange(db, existing, input, id, tenantId)
    if (slugError) return { success: false, error: slugError }

    // R36 P2-4: validation above stays patch-scoped; both persistence
    // helpers below receive the merged blob.
    // R37 P2-5: never mutate the caller's input object (bulk legs reuse one
    // updates object across entries; assignment contaminated entry N+1).
    const effectiveInput = mergedData !== undefined ? { ...input, data: mergedData } : input

    const now = new Date().toISOString()
    const newVersion = existing.version + 1

    if (typeof (db as unknown as { batch?: unknown }).batch === 'function') {
      const batchResult = await updateViaBatch(db, id, effectiveInput, existing, userId, optimisticVersion, now, tenantId ?? collection.tenantId ?? undefined)
      if (batchResult) {
        if (batchResult.success) {
          await syncEntryRelationRows(db, collection, id, batchResult.data.data as Record<string, unknown>, tenantId)
          scheduleFtsSync(db, batchResult.data, collection.tenantId ?? tenantId)
          await runPublishingEffects({
            db,
            effects,
            action: 'update',
            entryId: id,
            collectionId: existing.collectionId,
            collectionSlug: collection.slug,
            before: existing,
            after: batchResult.data,
            tenantId,
          })
        }
        if (batchResult.success && scheduleSuperseded) {
          return {
            success: true,
            data: { ...batchResult.data, scheduleSuperseded: true as const },
          }
        }
        return batchResult
      }
    }

    const updated = await updateEntrySequentially(
      db,
      id,
      effectiveInput,
      newVersion,
      now,
      optimisticVersion,
      tenantId,
      input.status !== undefined ? existing.status : undefined
    )
    if (!updated.success) return updated
    if (!updated.data) {
      return updateMissResultForStatusCas(db, id, input, existing, optimisticVersion, tenantId)
    }

    // R13 P1-1 (MAIN parity): snapshot the written row; a snapshot-key
    // collision is a concurrency signal, never a post-commit 500.
    const snapshotVersion =
      typeof updated.data.version === 'number' && Number.isFinite(updated.data.version)
        ? updated.data.version
        : newVersion
    try {
      await entriesRepository.createVersion(db, {
        id: crypto.randomUUID(),
        entryId: id,
        version: snapshotVersion,
        data: updated.data.data,
        createdBy: userId ?? null,
        createdAt: now,
      })
    } catch (err) {
      const errorText = collectErrorText(err)
      if (!isSnapshotUniqueViolation(err)) {
        if (isUniqueViolation(err)) {
          return { success: false, error: DUPLICATE_SLUG_ERROR }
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
    }

    scheduleDeferredWork(
      undefined,
      retentionService.enforceRetention(db, id, {}, tenantId),
      'version_retention'
    )
    await syncEntryRelationRows(db, collection, id, updated.data.data as Record<string, unknown>, tenantId)
    scheduleFtsSync(db, updated.data, collection.tenantId ?? tenantId)

    await runPublishingEffects({
      db,
      effects,
      action: 'update',
      entryId: id,
      collectionId: existing.collectionId,
      collectionSlug: collection.slug,
      before: existing,
      after: updated.data,
      tenantId,
    })

    return {
      success: true,
      data: scheduleSuperseded ? { ...updated.data, scheduleSuperseded: true as const } : updated.data,
    }
  },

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
    scheduleDeferredWork(undefined, ftsService.removeEntry(db, id, tenantId), 'fts_sync')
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

  async duplicate(
    db: Database,
    entryId: string,
    _userId?: string,
    tenantId?: string,
    effects?: PublishingEffectsOptions
  ): Promise<ServiceResult<EntryRow>> {
    const existing = await entriesRepository.findById(db, entryId, tenantId)
    if (!existing) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Entry '${entryId}' not found` },
      }
    }

    // R8 P1#2 (MAIN parity): no duplicates inside singleton collections.
    const sourceCollection = await collectionsRepository
      .findById(db, existing.collectionId, tenantId)
      .catch(() => undefined)
    if (sourceCollection?.singleton) {
      return {
        success: false,
        error: {
          code: 'SINGLETON_EXISTS',
          message: 'Cannot duplicate an entry in a singleton collection',
        },
      }
    }

    // R42 PE-165: a clone must not silently inherit dangling relation /
    // asset references — validate the copied data the way create does.
    if (sourceCollection) {
      // R43 PE-210: full create-parity gates (locale/field/size) — a clone
      // must not persist data create would reject after schema tightening.
      const duplicateLocaleValidation = validateLocalizedFields(
        existing.data as Record<string, unknown>,
        sourceCollection.fields,
        sourceCollection.supportedLocales
      )
      if (!duplicateLocaleValidation.valid) {
        return {
          success: false,
          error: { code: 'VALIDATION_ERROR', message: duplicateLocaleValidation.error },
        }
      }
      const duplicateFieldValidation = validateEntryFieldData(
        existing.data as Record<string, unknown>,
        sourceCollection.fields,
        true
      )
      if (!duplicateFieldValidation.valid) {
        return {
          success: false,
          error: { code: 'VALIDATION_ERROR', message: duplicateFieldValidation.error },
        }
      }
      if (entryDataExceedsLimit(existing.data)) {
        return {
          success: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: `Entry data exceeds the ${ENTRY_DATA_MAX_BYTES} byte serialized limit`,
          },
        }
      }
      const duplicateRelationError = await validateEntryRelationTargets(
        db,
        sourceCollection,
        existing.data as Record<string, unknown>,
        tenantId
      )
      if (duplicateRelationError) {
        return {
          success: false,
          error: { code: 'VALIDATION_ERROR', message: duplicateRelationError },
        }
      }
      const duplicateMediaError = await validateEntryMediaAssets(
        db,
        sourceCollection,
        existing.data as Record<string, unknown>,
        tenantId
      )
      if (duplicateMediaError) {
        return {
          success: false,
          error: { code: 'VALIDATION_ERROR', message: duplicateMediaError },
        }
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
        data: projectEntryDataWithSchema(
          existing.data as Record<string, unknown>,
          sourceCollection?.fields ?? []
        ),
        version: 1,
        createdAt: now,
        updatedAt: now,
      })
      await recordSnapshotQuietly(db, newEntry, _userId, now)
      // R7 P2 (MAIN parity): duplicate previously skipped FTS sync and
      // runPublishingEffects — no changelog row (sync clients never learn
      // the copy exists), no search index entry, no entry.created webhook.
      scheduleFtsSync(db, newEntry, tenantId)
      // R8 P1#3 (MAIN parity): mirror relations for the copy.
      if (sourceCollection) {
        // R41 PE-76: duplicate's relation mirror is best-effort — the
        // clone itself committed; a later save reconciles relations.
        try {
          await syncEntryRelationRows(db, sourceCollection, newEntry.id, newEntry.data as Record<string, unknown>, tenantId)
        } catch (err) {
          console.warn('duplicate_relation_sync_failed', {
            entryId: newEntry.id,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }
      await runPublishingEffects({
        db,
        effects,
        action: 'create',
        entryId: newEntry.id,
        collectionId: existing.collectionId,
        after: newEntry,
        tenantId,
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
