import { commandsRepository } from '@/commands/commands.repository'
import { incrementMetric } from '@/observability/metrics'
import type { Database } from '@/database/db'
import { logger } from '@/observability/logger'
import type { ServiceResult } from '@/shared/types/result'
import { slugify } from '@/shared/utils/slugify'
import { eventBus, type EventType } from '@/webhooks/event-bus'
import { outboxRepository } from '@/webhooks/outbox.repository'
import { type CollectionRow, collectionsRepository } from './collections.repository'
import { entriesRepository } from '@/entries/entries.repository'
import { validateEntryFieldData } from '@/entries/field-validation'
import { relationsRepository } from '@/relations/relations.repository'
import { FIELD_TYPES } from '@/shared/schemas/field-types'
import { isLocaleCode } from '@/shared/schemas/locale'
import { entries } from '@/database/schema'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { clearGraphQLSchemaCache } from '@/graphql/graphql-schema.builder'
import { cdnPurgeService } from '@/cache/cdn-purge.service'
import { collectAssetIdsFromEntryData } from '@/entries/publishing-effects'
import type { Env } from '@/env'
import { destroyCollectionCache, invalidateByTags } from '@/cache/invalidation.service'
import { schemaSnapshotsRepository } from './schema-snapshots.repository'
import {
  computeSchemaHash,
  validateManagedSchemaMutation,
  type CollectionConfig,
  type ManagedCollectionManifest,
} from '@edgecms/schemas'

/** Cache bindings a collection mutation may use to tear down public snapshots (R12 P1-9, MAIN parity). */
interface CollectionCacheContext {
  kv?: KVNamespace
  env?: Partial<Env>
}

/**
 * Best-effort cache teardown after a committed collection update: bump the
 * snapshot version counters (KV leg) and purge both edge tag forms (CDN leg)
 * so a rename or schema change stops serving the pre-update payload until TTL.
 * Never fails the mutation it follows.
 */
async function invalidateAfterCollectionUpdate(
  db: Database,
  ctx: CollectionCacheContext | undefined,
  collectionId: string,
  slugs: string[]
): Promise<void> {
  const edgeSlugs = [...new Set(slugs.filter((slug) => typeof slug === 'string' && slug.length > 0))]
  const mirrorTags = [`collection:${collectionId}`]
  // R14 P1-20: edge purge uses the id mirrorTag only; unscoped slug
  // tags purge other tenants' same-slug collections.
  const edgeTags = [...mirrorTags]
  const slugChanged = edgeSlugs.length > 1

  if (!ctx?.kv) {
    incrementMetric('collection_cache_invalidate_skipped_total', { reason: 'missing_kv_binding' })
    logger.warn('collection_cache_invalidate_skipped', {
      collectionId,
      slugs: edgeSlugs.join(','),
      reason: 'missing_kv_binding',
      detail: 'caller supplied no KV binding: the pre-update snapshot stays reachable until its TTL',
    })
  } else {
    try {
      const result = await invalidateByTags(db, ctx.kv, mirrorTags)
      const failedKeys = result.failedKeys ?? []
      if (failedKeys.length > 0 || result.truncated) {
        incrementMetric('collection_cache_invalidate_skipped_total', { reason: 'purge_incomplete' })
        logger.error('collection_cache_invalidate_incomplete', {
          collectionId,
          slugChanged,
          invalidatedKeys: result.invalidatedKeys.length,
          failedKeys: failedKeys.length,
          truncated: result.truncated === true,
          detail: 'the rename purge was known-partial: some snapshots still serve the old collection row until TTL',
        })
      } else {
        logger.info('collection_cache_invalidated', {
          collectionId,
          slugChanged,
          invalidatedKeys: result.invalidatedKeys.length,
        })
      }
    } catch (err) {
      incrementMetric('collection_cache_invalidate_skipped_total', { reason: 'kv_invalidate_failed' })
      logger.error('collection_cache_invalidate_failed', {
        collectionId,
        slugs: edgeSlugs.join(','),
        error: err instanceof Error ? err.message : String(err),
        detail: 'KV version counters did not move: stale snapshot still served until TTL',
      })
    }
  }

  if (ctx?.env) {
    try {
      const result = await cdnPurgeService.purgeCloudflareCacheTags(ctx.env, edgeTags)
      if (!result.success) {
        logger.warn('cdn_purge_skipped', {
          path: 'collection_update',
          collectionId,
          slugChanged,
          error: result.error ?? 'purge_not_completed',
          detail: 'edge cache still holds the pre-update collection until TTL',
        })
      }
    } catch (err) {
      incrementMetric('cdn_purge_failed_total', { reason: 'collection_update_threw' })
      logger.error('cdn_purge_error', {
        path: 'collection_update',
        collectionId,
        slugs: edgeSlugs.join(','),
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
}

type CascadeField = {
  name: string
  type: string
  options?: Record<string, unknown>
}

/**
 * Resolve a field's relation target to a collection id for comparison.
 * Slug-configured fields must compare equal to the same collection named by
 * id, otherwise rewriting slug->id (or vice versa) reads as a retarget and
 * deletes live relation rows. Unresolvable slugs keep a distinct token so
 * two identical slug spellings still compare equal to each other.
 */
async function resolveRelationTarget(
  db: Database,
  field: CascadeField,
  tenantScope: string
): Promise<string | null> {
  const options = field.options ?? {}
  const byId = options.targetCollectionId
  if (typeof byId === 'string' && byId.length > 0) return byId
  const slug = options.targetCollectionSlug
  if (typeof slug === 'string' && slug.length > 0) {
    const target = await collectionsRepository.findBySlug(db, slug, tenantScope)
    return target?.id ?? `slug:${slug}`
  }
  return null
}

/**
 * The relationType a field definition configures (options.relationType),
 * or null when unspecified. R5 P2 #29: cascade pairing used to ignore it,
 * so retyping a field (one-to-many <-> one-to-one) left rows stamped with
 * the OLD type and populate served the wrong shape.
 */
function configuredRelationType(field: CascadeField): string | null {
  const value = field.options?.relationType
  return typeof value === 'string' && value.length > 0 ? value : null
}

// SQLite JSON-path quoted members tolerate any name except an unescaped
// double quote, backslash, or control character. Hyphenated names such as
// 'author-name' are therefore safe to rename/clear in entry data.
const SAFE_JSON_KEY = /^[^"\\\u0000-\u001f\u007f]+$/

/**
 * R26 #7 (MAIN parity): validate field definitions — supported FIELD_TYPES
 * member, unique names, storable keys, select choices present. Unknown
 * types fail closed at collection write instead of entry validation.
 */
async function validateRelationTargetExistence(
  db: Database,
  fields: Array<{ name: string; type: string; options?: Record<string, unknown> }> | undefined,
  tenantId: string | undefined,
  self?: { id?: string; slug?: string }
): Promise<string | null> {
  if (!fields) return null
  for (const field of fields) {
    if (field.type !== 'relation') continue
    const options = field.options ?? {}
    const targetId = options.targetCollectionId
    const targetSlug = options.targetCollectionSlug
    if (typeof targetId === 'string' && targetId.length > 0) {
      if (self?.id && targetId === self.id) continue
      const found = await Promise.resolve()
        .then(() => collectionsRepository.findById(db, targetId, tenantId))
        .catch(() => undefined)
      if (!found) {
        return `Relation field '${field.name}' targets unknown collection '${targetId}'`
      }
    } else if (typeof targetSlug === 'string' && targetSlug.length > 0) {
      if (self?.slug && targetSlug === self.slug) continue
      const found = await Promise.resolve()
        .then(() => collectionsRepository.findBySlug(db, targetSlug, tenantId))
        .catch(() => undefined)
      if (!found) {
        return `Relation field '${field.name}' targets unknown collection slug '${targetSlug}'`
      }
    }
  }
  return null
}

function validateFieldDefinitions(
  fields: Array<{
    name: string
    type: string
    defaultValue?: unknown
    renamedFrom?: string
    required?: boolean
    localizable?: boolean
    options?: Record<string, unknown>
  }>
): string | null {
  const seen = new Set<string>()
  const allFieldNames = new Set(fields.map((f) => f.name))
  const renameSources = new Map<string, string>()
  for (const field of fields) {
    if (!(FIELD_TYPES as readonly string[]).includes(field.type)) {
      return `Field '${field.name}' has unsupported type '${field.type}'. Supported types: ${FIELD_TYPES.join(', ')}`
    }
    // R41 PE-98: component/dynamiczone are editor types whose entry
    // validation is not wired on this deployment — entry writes
    // fail-close on them, so saving the collection must refuse here
    // instead of producing a collection no entry can be written to.
    if (field.type === 'component' || field.type === 'dynamiczone') {
      return `Field '${field.name}' type '${field.type}' is not supported for entry data here (component validation is not wired)`
    }
    if (seen.has(field.name)) {
      return `Duplicate field name '${field.name}'`
    }
    if (!SAFE_JSON_KEY.test(field.name)) {
      return `Field name '${field.name}' contains characters that cannot be stored as an entry data key (double quote, backslash, or control characters)`
    }
    seen.add(field.name)
    // R39 P2: a default that fails its own field validation would be
    // rejected by every entry write (project-before-validate) or stored
    // invalid — reject it at schema save instead.
    if (field.defaultValue !== undefined) {
      const defaultValidation = validateEntryFieldData(
        { [field.name]: field.defaultValue },
        [
          {
            name: field.name,
            type: field.type,
            required: field.required ?? false,
            localizable: field.localizable ?? false,
            options: field.options,
          },
        ],
        false
      )
      if (!defaultValidation.valid) {
        return `Field '${field.name}' has an invalid defaultValue: ${defaultValidation.error}`
      }
    }
    // R39 P2: renamedFrom must name a dead key — itself, a live field, or
    // a second claimant makes projection ambiguous.
    if (field.renamedFrom !== undefined) {
      const source: unknown = field.renamedFrom
      if (typeof source !== 'string' || source.length === 0) {
        return `Field '${field.name}' renamedFrom must be a non-empty string`
      }
      if (source === field.name) {
        return `Field '${field.name}' cannot be renamedFrom itself`
      }
      if (!SAFE_JSON_KEY.test(source)) {
        return `Field '${field.name}' renamedFrom '${source}' cannot be an entry data key (double quote, backslash, or control characters)`
      }
      if (allFieldNames.has(source)) {
        return `Field '${field.name}' renamedFrom '${source}' is still a live field name in this collection`
      }
      const priorClaimant = renameSources.get(source)
      if (priorClaimant) {
        return `Fields '${priorClaimant}' and '${field.name}' both claim renamedFrom '${source}'`
      }
      renameSources.set(source, field.name)
    }
    if (field.type === 'select') {
      const choices = (field as { options?: { choices?: unknown } }).options?.choices
      const valid =
        Array.isArray(choices) &&
        choices.length > 0 &&
        choices.every(
          (c) =>
            !!c &&
            typeof c === 'object' &&
            typeof (c as { value?: unknown }).value === 'string' &&
            (c as { value: string }).value.length > 0 &&
            typeof (c as { label?: unknown }).label === 'string'
        )
      if (!valid) {
        return `Select field '${field.name}' requires options.choices with at least one {value,label} choice`
      }
    }
    // R36 Z: relation options are shape-validated when present (target by
    // id OR slug; relationType from the closed set). Target-less legacy
    // fields stay savable (the cascade pairs them by name/order), but a
    // malformed configured option must not persist silently.
    if (field.type === 'relation') {
      const options = (field as { options?: Record<string, unknown> }).options
      if (options !== undefined) {
        const relationType = options.relationType
        if (
          relationType !== undefined &&
          relationType !== 'one-to-one' &&
          relationType !== 'one-to-many' &&
          relationType !== 'many-to-many'
        ) {
          return `Relation field '${field.name}' has unsupported options.relationType '${String(relationType)}'. Supported types: one-to-one, one-to-many, many-to-many`
        }
        for (const key of ['targetCollectionId', 'targetCollectionSlug'] as const) {
          const value = options[key]
          if (value !== undefined && (typeof value !== 'string' || value.length === 0)) {
            return `Relation field '${field.name}' options.${key} must be a non-empty string`
          }
        }
      }
    }
    // R40 PE-25: option coherence — a bad pattern, inverted bounds, or
    // duplicate choices/itemFields saved silently then rejected or
    // mis-served every entry value. Reject at schema save instead.
    {
      const options = (field as { options?: Record<string, unknown> }).options
      if (options !== undefined) {
        const pattern = options.pattern
        if (pattern !== undefined) {
          if (typeof pattern !== 'string') {
            return `Field '${field.name}' options.pattern must be a string`
          }
          try {
            new RegExp(pattern)
          } catch {
            return `Field '${field.name}' options.pattern is not a valid regular expression`
          }
        }
        const boundPairs: Array<[string, string]> = [
          ['minLength', 'maxLength'],
          ['min', 'max'],
          ['minItems', 'maxItems'],
        ]
        for (const [loKey, hiKey] of boundPairs) {
          const lo = options[loKey]
          const hi = options[hiKey]
          if (lo !== undefined && (typeof lo !== 'number' || !Number.isFinite(lo))) {
            return `Field '${field.name}' options.${loKey} must be a finite number`
          }
          if (hi !== undefined && (typeof hi !== 'number' || !Number.isFinite(hi))) {
            return `Field '${field.name}' options.${hiKey} must be a finite number`
          }
          if (typeof lo === 'number' && typeof hi === 'number' && lo > hi) {
            return `Field '${field.name}' options.${loKey} (${lo}) must not exceed options.${hiKey} (${hi})`
          }
        }
        if (field.type === 'select' && Array.isArray(options.choices)) {
          const seenValues = new Set<string>()
          for (const choice of options.choices as Array<{ value?: unknown }>) {
            const v = choice?.value
            if (typeof v === 'string') {
              if (seenValues.has(v)) {
                return `Select field '${field.name}' has duplicate choice value '${v}'`
              }
              seenValues.add(v)
            }
          }
        }
        if (field.type === 'array' && Array.isArray(options.itemFields)) {
          const seenItems = new Set<string>()
          for (const item of options.itemFields as Array<{ name?: unknown }>) {
            const n = item?.name
            if (typeof n === 'string') {
              if (seenItems.has(n)) {
                return `Array field '${field.name}' has duplicate itemField name '${n}'`
              }
              seenItems.add(n)
            }
          }
        }
      }
    }
  }
  return null
}

/** R5 P2 #28: rows per chunked entry-data cascade UPDATE (rename/clear). */
// R27 P3: 90 ids + collection/path/timestamp binds stay under the
// 100-bind D1 ceiling (100 ids alone saturated it before the extra binds).
const ENTRY_DATA_CASCADE_CHUNK_SIZE = 90

/**
 * Keep relation rows + entry data coherent when a collection update renames,
 * retargets, retypes, or removes a relation field. Without this, populate
 * and the relation picker look up rows by the NEW field name/target while
 * rows stay keyed by the old ones, so existing relations silently vanish.
 *
 * Identity heuristic: same-name field = same field; otherwise an unconsumed
 * fresh-name relation field with the same resolved target is treated as a
 * rename (matched by target identity, not index — the admin field editor
 * can reorder fields, so index matching deletes links on rename+reorder).
 * A rename that also retargets is a removal+addition, not a rename:
 * carrying rows over would re-point them at entries of the OLD target
 * collection under the new field name. Anything else is a removal/retype
 * and its rows are deleted; deleting (or retargeting) also clears the
 * field's entry-data key so stale old-target ids are not served (populate
 * only overwrites data[field] when rows exist). Failures are logged loudly
 * per operation and never block the collection update itself
 * (committed-write side-effect convention).
 */
async function cascadeRelationFieldChanges(
  db: Database,
  collectionId: string,
  tenantId: string | undefined,
  oldFields: CascadeField[],
  newFields: CascadeField[]
): Promise<void> {
  // R41 PE-113: never silently cascade under the 'global' scope — a
  // missing tenant here would rewrite another scope's relation rows.
  if (!tenantId?.trim()) {
    throw new Error('cascadeRelationFieldChanges requires an explicit tenantId')
  }
  const tenantScope = tenantId
  const oldRelations = oldFields.filter((f) => f.type === 'relation')
  const newRelations = newFields.filter((f) => f.type === 'relation')

  // Resolve every target up front so pairing is global, not greedy-sequential:
  // a name SWAP (a->b, b->a with targets following identity) must pair by
  // target identity before any same-name delete runs, or both fields read as
  // retargets and every row is destroyed.
  const oldTargets = new Map<string, string | null>()
  for (const f of oldRelations) oldTargets.set(f.name, await resolveRelationTarget(db, f, tenantScope))
  const newTargets = new Map<string, string | null>()
  for (const f of newRelations) newTargets.set(f.name, await resolveRelationTarget(db, f, tenantScope))

  const sameTarget = (a: string | null, b: string | null) => a !== null && a === b
  const consumedNew = new Set<string>()
  const matchedOld = new Set<string>()
  // R5 P2 #29: kept field pairs (final field name + configured types) for
  // relationType alignment after renames land.
  const keptPairs: Array<{ fieldName: string; oldType: string | null; newType: string | null }> = []
  const renames: Array<{ from: string; to: string }> = []

  // Phase 1: same-name + same-target = same field, no-op.
  for (const oldField of oldRelations) {
    const sameName = newRelations.find((f) => f.name === oldField.name)
    // R35 P2-5: target-less fields pair by name on null===null too —
      // otherwise any field-list update destroys relation data for fields
      // without a configured target.
      if (sameName && (oldTargets.get(oldField.name) ?? null) === (newTargets.get(sameName.name) ?? null)) {
      consumedNew.add(sameName.name)
      matchedOld.add(oldField.name)
      keptPairs.push({
        fieldName: sameName.name,
        oldType: configuredRelationType(oldField),
        newType: configuredRelationType(sameName),
      })
    }
  }
  // Phase 2: remaining old fields pair with remaining new fields by target
  // identity (covers renames, vacated-name reuse, and name swaps).
  for (const oldField of oldRelations) {
    if (matchedOld.has(oldField.name)) continue
    const target = oldTargets.get(oldField.name) ?? null
    const candidate = newRelations.find((f) => {
      if (consumedNew.has(f.name)) return false
      const candidateTarget = newTargets.get(f.name) ?? null
      // R36 P2-5 residual: target-less fields pair by list order on rename
      // (same-name target-less pairing is Phase 1), so a rename without a
      // configured target no longer destroys rows/data.
      return target === null ? candidateTarget === null : sameTarget(target, candidateTarget)
    })
    if (candidate) {
      consumedNew.add(candidate.name)
      matchedOld.add(oldField.name)
      keptPairs.push({
        fieldName: candidate.name,
        oldType: configuredRelationType(oldField),
        newType: configuredRelationType(candidate),
      })
      if (candidate.name !== oldField.name) renames.push({ from: oldField.name, to: candidate.name })
    }
  }

  // Deletes: every old relation field not matched above (removed, retyped,
  // retargeted same-name, or target-less). Runs AFTER pairing is computed so
  // a swapped field's rows are never deleted by its namesake's retarget path.
  // R6 P1 (MAIN parity): failures collected and THROWN at the end; deletes
  // run data-first so a mid-leg failure stops serving stale ids at once.
  const cascadeFailures: string[] = []
  const recordCascadeFailure = (fieldName: string, err: unknown) => {
    const message = err instanceof Error ? err.message : String(err)
    cascadeFailures.push(`${fieldName}: ${message}`)
    logger.error('collection_relation_field_cascade_failed', {
      collectionId,
      fieldName,
      error: message,
    })
  }

  for (const oldField of oldRelations) {
    if (matchedOld.has(oldField.name)) continue
    try {
      await clearRelationEntryDataKey(db, collectionId, oldField.name)
      await relationsRepository.deleteBySourceField(db, collectionId, oldField.name, tenantScope)
    } catch (err) {
      recordCascadeFailure(oldField.name, err)
    }
  }

  // Renames go through temporary names so swaps/vacated-name reuse cannot
  // collide with the unique(source,target,field) index mid-flight.
  const staged: Array<{ from: string; to: string; temp: string }> = []
  for (const { from, to } of renames) {
    const temp = `__cascade_tmp_${crypto.randomUUID()}`
    try {
      await relationsRepository.renameField(db, collectionId, from, temp, tenantScope)
      await renameRelationEntryDataKeys(db, collectionId, from, temp)
      staged.push({ from, to, temp })
    } catch (err) {
      await relationsRepository
        .renameField(db, collectionId, temp, from, tenantScope)
        .catch(() => undefined)
      await renameRelationEntryDataKeys(db, collectionId, temp, from).catch(() => undefined)
      recordCascadeFailure(from, err)
    }
  }
  for (const { from, to, temp } of staged) {
    try {
      await relationsRepository.renameField(db, collectionId, temp, to, tenantScope)
      await renameRelationEntryDataKeys(db, collectionId, temp, to)
    } catch (err) {
      await relationsRepository
        .renameField(db, collectionId, temp, from, tenantScope)
        .catch(() => undefined)
      await renameRelationEntryDataKeys(db, collectionId, temp, from).catch(() => undefined)
      recordCascadeFailure(from, err)
    }
  }

  // R5 P2 #29: align row relationType with the NEW field definition for
  // kept fields whose configured type changed (or first became
  // configured). Prune to one-per-source BEFORE retyping to one-to-one
  // (partial unique index). Rows under a staged temp name whose final
  // rename failed are simply not found under the final name — logged by
  // the rename failure above; the count here is then 0.
  for (const pair of keptPairs) {
    // R28 P3 (A73): dropping the configured type aligns rows to the
    // resolver default ('many-to-many' shaping) instead of leaving the
    // stale type (e.g. one-to-one) shaping reads forever.
    const targetType = pair.newType ?? (pair.oldType ? 'many-to-many' : null)
    if (!targetType || targetType === pair.oldType) continue
    try {
      if (targetType === 'one-to-one') {
        await relationsRepository.pruneFieldToOnePerSource(
          db,
          collectionId,
          pair.fieldName,
          tenantScope
        )
      }
      await relationsRepository.setFieldRelationType(
        db,
        collectionId,
        pair.fieldName,
        targetType,
        tenantScope
      )
    } catch (err) {
      recordCascadeFailure(pair.fieldName, err)
    }
  }

  if (cascadeFailures.length > 0) {
    throw new Error(
      `Relation cascade incomplete for collection ${collectionId}: ${cascadeFailures.join('; ')}`
    )
  }
}

async function renameRelationEntryDataKeys(
  db: Database,
  collectionId: string,
  oldName: string,
  newName: string
): Promise<void> {
  if (!SAFE_JSON_KEY.test(oldName) || !SAFE_JSON_KEY.test(newName)) {
    logger.warn('collection_relation_data_rename_skipped_unsafe_field_name', {
      collectionId,
      oldName,
      newName,
    })
    return
  }
  const oldPath = `$."${oldName}"`
  const newPath = `$."${newName}"`
  // R5 P2 #28: chunked by id cursor — one unbounded UPDATE over a huge
  // collection risks D1 statement/time limits inside a single invocation.
  // Each chunk moves the key off the matched rows, so the loop progresses.
  for (;;) {
    const chunk = await db
      .select({ id: entries.id })
      .from(entries)
      .where(
        and(
          eq(entries.collectionId, collectionId),
          sql`json_extract(${entries.data}, ${oldPath}) IS NOT NULL`
        )
      )
      .limit(ENTRY_DATA_CASCADE_CHUNK_SIZE)
      .all()
    if (chunk.length === 0) break
    await db
      .update(entries)
      .set({
        data: sql`json_set(json_remove(${entries.data}, ${oldPath}), ${newPath}, json_extract(${entries.data}, ${oldPath}))`,
        updatedAt: new Date().toISOString(),
      })
      .where(inArray(entries.id, chunk.map((row) => row.id)))
  }
}

/**
 * Remove a deleted/retargeted relation field's key from entry data so stale
 * old-target entry ids are not served (populate only overwrites the key
 * when relation rows exist). Unsafe names keep their data and log a warn —
 * validation now rejects such names at field-definition time.
 */
async function clearRelationEntryDataKey(
  db: Database,
  collectionId: string,
  fieldName: string
): Promise<void> {
  if (!SAFE_JSON_KEY.test(fieldName)) {
    logger.warn('collection_relation_data_clear_skipped_unsafe_field_name', {
      collectionId,
      fieldName,
    })
    return
  }
  const path = `$."${fieldName}"`
  // R5 P2 #28: chunked like renameRelationEntryDataKeys (see there).
  for (;;) {
    const chunk = await db
      .select({ id: entries.id })
      .from(entries)
      .where(
        and(
          eq(entries.collectionId, collectionId),
          sql`json_extract(${entries.data}, ${path}) IS NOT NULL`
        )
      )
      .limit(ENTRY_DATA_CASCADE_CHUNK_SIZE)
      .all()
    if (chunk.length === 0) break
    await db
      .update(entries)
      .set({
        data: sql`json_remove(${entries.data}, ${path})`,
        updatedAt: new Date().toISOString(),
      })
      .where(inArray(entries.id, chunk.map((row) => row.id)))
  }
}

/**
 * Entry tombstones written per `change_log` INSERT when a collection is deleted.
 *
 * 100 rows x 8 columns = ~800 bound parameters, which is the statement width the
 * command engine already commits through this same helper today: a `bulkUpdate`
 * covers up to `ENTRY_BATCH_MAX_IDS` (100) entries and emits one audit entry per
 * changed entry (engine.ts `recordChangeLog` -> one multi-row INSERT). So a chunk
 * here is no wider than a write the engine is already known to make.
 */

async function writeCollectionChangeLog(
  db: Database,
  entityId: string,
  changeType: 'create' | 'update' | 'delete',
  tenantScope: string | null,
  payload: Record<string, unknown> | null
): Promise<void> {
  try {
    await commandsRepository.insertChangeLogEntries({
      db,
      commandId: null,
      entries: [
        {
          entityType: 'collection',
          entityId,
          action: changeType,
          changes: payload ?? undefined,
        },
      ],
      tenantScope,
      timestamp: new Date().toISOString(),
    })
  } catch (err) {
    logger.error('collection_changelog_write_failed', { error: err instanceof Error ? err.message : String(err) })
  }
}

/**
 * Entry tombstones written per `change_log` INSERT when a collection is deleted.
 *
 * 100 rows x 8 columns = ~800 bound parameters, which is the statement width the
 * command engine already commits through this same helper today: a `bulkUpdate`
 * covers up to `ENTRY_BATCH_MAX_IDS` (100) entries and emits one audit entry per
 * changed entry (engine.ts `recordChangeLog` -> one multi-row INSERT). So a chunk
 * here is no wider than a write the engine is already known to make.
 */
// R15 P1-6: 12 rows x 8 binds = 96 <= D1 100-bind cap (was 100 = ~800).
export const COLLECTION_DELETE_TOMBSTONE_CHUNK_SIZE = 12

/**
 * Hard ceiling on entry tombstones one collection delete may write, i.e.
 * 10 chunked D1 statements. There is no per-collection entry cap in the schema, so
 * the fan-out is otherwise unbounded and an oversized collection would otherwise
 * turn a single admin click into thousands of awaited writes inside one Worker
 * invocation — exactly the subrequest-ceiling class this codebase hardens against.
 *
 * Beyond the cap the delete still commits and the first `MAX` entries are still
 * evicted on every client; the remainder stays resident until the follow-up sweep
 * ticket (see `collection_delete_tombstones_truncated_total`). Truncating quietly
 * would be the worse failure, so the overflow is counted, logged at error level,
 * and reported by the read side of nothing else in this change.
 */
export const COLLECTION_DELETE_TOMBSTONE_MAX = 1000

/** R25 A10: cap on published payloads captured for the post-delete asset purge. Overflow is counted + logged. */
export const COLLECTION_ASSET_CAPTURE_MAX = 1000

async function readEntryIdsForTombstones(db: Database, collectionId: string): Promise<string[]> {
  try {
    // +1 is the cheap "there were more" sentinel — see COLLECTION_DELETE_TOMBSTONE_MAX.
    const ids = await collectionsRepository.findEntryIds(
      db,
      collectionId,
      COLLECTION_DELETE_TOMBSTONE_MAX + 1
    )
    return Array.isArray(ids) ? ids : []
  } catch (err) {
    incrementMetric('collection_delete_tombstone_read_failed_total')
    logger.error('collection_delete_entry_ids_read_failed', {
      collectionId,
      error: err instanceof Error ? err.message : String(err),
      detail: 'entries will be cascaded away with no tombstone: offline clients keep them',
    })
    return []
  }
}

/**
 * Write sync tombstones for every entry a collection delete is about to cascade.
 *
 * The row shape is not invented here. It is the shape the normal single-entry
 * delete already writes: `handleDelete` (commands/handlers/entry-handlers.ts:201-207)
 * returns `auditEntries: [{ entityType: 'entry', entityId, action: 'delete' }]`
 * with no `changes`, and `recordChangeLog` (commands/engine.ts:605) hands that
 * verbatim to the SAME `commandsRepository.insertChangeLogEntries` wrapper this
 * function calls — producing `changeType: 'delete'`, `payload: null`. `commandId`
 * is null because collection CRUD bypasses the command engine, matching
 * `writeCollectionChangeLog` beside it. Reusing that helper rather than a parallel
 * writer is what keeps the two delete paths from drifting.
 *
 * Chunked because `insertChangeLogEntries` is one multi-row INSERT per call.
 *
 * Best-effort by construction: the cascade is already committed when this runs, so
 * a partial failure must leave the delete succeeded and the gap loud.
 */
async function writeEntryTombstones(
  db: Database,
  entryIds: string[],
  tenantScope: string | null
): Promise<{ written: number; truncated: boolean }> {
  if (entryIds.length === 0) return { written: 0, truncated: false }

  const truncated = entryIds.length > COLLECTION_DELETE_TOMBSTONE_MAX
  const targets = truncated ? entryIds.slice(0, COLLECTION_DELETE_TOMBSTONE_MAX) : entryIds
  const timestamp = new Date().toISOString()
  let written = 0

  try {
    for (let i = 0; i < targets.length; i += COLLECTION_DELETE_TOMBSTONE_CHUNK_SIZE) {
      const chunk = targets.slice(i, i + COLLECTION_DELETE_TOMBSTONE_CHUNK_SIZE)
      await commandsRepository.insertChangeLogEntries({
        db,
        commandId: null,
        entries: chunk.map((entityId) => ({
          entityType: 'entry',
          entityId,
          action: 'delete',
        })),
        tenantScope,
        timestamp,
      })
      written += chunk.length
    }
  } catch (err) {
    incrementMetric('collection_delete_tombstones_failed_total')
    logger.error('collection_delete_entry_tombstones_failed', {
      collectionEntryCount: targets.length,
      tombstonesWritten: written,
      error: err instanceof Error ? err.message : String(err),
      detail: 'offline clients keep the un-tombstoned entries and will re-push them against a deleted collection',
    })
    return { written, truncated }
  }

  if (truncated) {
    incrementMetric('collection_delete_tombstones_truncated_total')
    logger.error('collection_delete_entry_tombstones_truncated', {
      entriesFound: entryIds.length,
      tombstonesWritten: written,
      cap: COLLECTION_DELETE_TOMBSTONE_MAX,
      detail: `${entryIds.length - written} entries were cascaded away with no tombstone: they stay resident on offline clients`,
    })
  } else if (written > 0) {
    logger.info('collection_delete_entry_tombstones_written', {
      tombstonesWritten: written,
      tenantScope: tenantScope ?? 'global',
    })
  }

  return { written, truncated }
}

/**
 * Ticket 6c: hard budget for the synchronous rename-rewrite scan in one
 * update request (100 pages x 100 = 10,000 entries scanned). Beyond it the
 * rewrite stops, reports the remainder, and meters loudly instead of
 * holding the request open for a whole-collection scan.
 */
const ENTRY_REWRITE_MAX_PAGES = 100

const COLLECTION_DELETE_VECTOR_PAGE_SIZE = 1000
const COLLECTION_DELETE_VECTOR_MAX_PAGES = 100
const COLLECTION_DELETE_VECTOR_CHUNK = 500

/**
 * Collection-delete vector teardown (MAIN parity): cascade removes entry
 * rows but their `content:<tenant>:<entry>` vectors (title + snippet
 * metadata) would otherwise linger in the shared index consuming topK.
 * Pages entry ids by cursor past any single-page cap, chunked deletes.
 * Best-effort: failures are logged/metriced; the collection delete itself
 * still proceeds (retain-on-read hides missing rows server-side).
 */
async function removeCollectionEntryVectors(
  db: Database,
  env: { ASSET_VECTORS?: unknown } | undefined,
  collectionId: string,
  tenantScope: string | undefined
): Promise<void> {
  const vectorize = env?.ASSET_VECTORS as unknown as {
    deleteByIds?: (ids: string[]) => Promise<unknown>
  } | undefined
  if (!vectorize || typeof vectorize.deleteByIds !== 'function') {
    incrementMetric('collection_delete_vectors_skipped_total', { reason: 'no_binding' })
    return
  }
  const scope = tenantScope?.trim() || 'global'
  let afterId: string | undefined
  let removed = 0
  for (let page = 0; page < COLLECTION_DELETE_VECTOR_MAX_PAGES; page++) {
    let ids: string[]
    try {
      ids = await collectionsRepository.findEntryIds(
        db,
        collectionId,
        COLLECTION_DELETE_VECTOR_PAGE_SIZE + 1,
        afterId
      )
    } catch (err) {
      incrementMetric('collection_delete_vectors_failed_total', { reason: 'page_read' })
      logger.error('collection_delete_vector_page_read_failed', {
        collectionId,
        removed,
        error: err instanceof Error ? err.message : String(err),
        detail: 'remaining entry vectors were NOT torn down before cascade',
      })
      return
    }
    if (ids.length === 0) break
    const hasMore = ids.length > COLLECTION_DELETE_VECTOR_PAGE_SIZE
    const pageIds = hasMore ? ids.slice(0, COLLECTION_DELETE_VECTOR_PAGE_SIZE) : ids
    for (let i = 0; i < pageIds.length; i += COLLECTION_DELETE_VECTOR_CHUNK) {
      const chunk = pageIds.slice(i, i + COLLECTION_DELETE_VECTOR_CHUNK)
      try {
        await vectorize.deleteByIds(chunk.map((entryId) => `content:${scope}:${entryId}`))
        removed += chunk.length
      } catch (err) {
        incrementMetric('collection_delete_vectors_failed_total', { reason: 'delete' })
        logger.error('collection_delete_vector_delete_failed', {
          collectionId,
          chunk: chunk.length,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    afterId = pageIds[pageIds.length - 1]
    // R28 P3 (A37, MAIN parity): paging-bound truncation was silent info-only.
    if (hasMore && page === COLLECTION_DELETE_VECTOR_MAX_PAGES - 1) {
      incrementMetric('collection_delete_vectors_truncated_total', {})
      logger.error('collection_delete_vectors_truncated', {
        collectionId,
        removed,
        detail: 'collection exceeds the vector-teardown paging bound; remaining vectors orphaned',
      })
    }
    if (!hasMore) break
  }
  if (removed > 0) {
    logger.info('collection_delete_vectors_removed', { collectionId, removed })
  }
}

function toSchemaSnapshotPayload(collections: CollectionRow[]): Record<string, unknown> {
  return {
    collections: collections.map((collection) => ({
      id: collection.id,
      tenantId: collection.tenantId,
      name: collection.name,
      slug: collection.slug,
      singleton: collection.singleton,
      fields: collection.fields,
      defaultLocale: collection.defaultLocale,
      supportedLocales: collection.supportedLocales,
      createdAt: collection.createdAt,
      updatedAt: collection.updatedAt,
    })),
  }
}

/** R13 P2: unique (tenant, schemaVersion) collisions from concurrent writers. */
function isSchemaSnapshotUniqueError(err: unknown): boolean {
  const text =
    err instanceof Error
      ? `${err.message} ${err.cause instanceof Error ? err.cause.message : ''}`
      : String(err)
  return /unique/i.test(text)
}

async function writeSchemaSnapshot(db: Database, tenantScope: string | null): Promise<void> {
  try {
    const tenantId = tenantScope ?? 'global'
    const [latestSnapshot, collectionsRead] = await Promise.all([
      schemaSnapshotsRepository.findLatestSnapshot(db, tenantId),
      collectionsRepository.findAllWithTruncation(db, tenantScope ?? 'global'),
    ])
    // R13 P2 (MAIN parity): never persist a truncated payload as latest.
    if (collectionsRead.truncated) {
      incrementMetric('collections_schema_snapshot_skipped_total', { reason: 'truncated' })
      logger.error('schema_snapshot_write_skipped_truncated', {
        tenantId,
        detail: 'tenant has more collections than one snapshot read returns; previous complete snapshot retained',
      })
      return
    }
    const collections = collectionsRead.rows
    const payload = toSchemaSnapshotPayload(collections)

    let latest = latestSnapshot
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await schemaSnapshotsRepository.createSnapshot(db, {
          tenantId,
          schemaVersion: (latest?.schemaVersion ?? 0) + 1,
          payload,
        })
        return
      } catch (err) {
        if (attempt === 2 || !isSchemaSnapshotUniqueError(err)) throw err
        latest = await schemaSnapshotsRepository.findLatestSnapshot(db, tenantId)
      }
    }
  } catch (err) {
    logger.error('schema_snapshot_write_failed', { error: err instanceof Error ? err.message : String(err) })
  }
}

const SEARCH_FIELD_PATH_REGEX = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/

const LIST_FIELD_BUILTINS = new Set(['id', 'slug', 'status', 'createdAt', 'updatedAt', 'publishedAt'])

/**
 * R40 PE-64: listFields/defaultSort were stored verbatim with no reader
 * validation, so a typo silently produced an empty/default listing.
 * Entries must name a declared field or a built-in entry column.
 */
function validateListFields(
  listFields: string[] | undefined,
  defaultSort: string | undefined,
  fields: Array<{ name: string }> | undefined
): string | null {
  if (listFields === undefined && defaultSort === undefined) return null
  const declared = new Set((fields ?? []).map((f) => f.name))
  const allowed = (name: string) => declared.has(name) || LIST_FIELD_BUILTINS.has(name)
  for (const entry of listFields ?? []) {
    if (typeof entry !== 'string' || !allowed(entry)) {
      return `listFields entry "${entry}" does not match any declared field`
    }
  }
  if (defaultSort !== undefined && defaultSort !== null && !allowed(defaultSort)) {
    return `defaultSort "${defaultSort}" does not match any declared field`
  }
  return null
}

export function validateSearchFields(
  searchFields: string[] | undefined,
  fields: Array<{ name: string }> | undefined
): string | null {
  if (searchFields === undefined) return null
  const declared = new Set((fields ?? []).map((f) => f.name))
  for (const entry of searchFields) {
    if (typeof entry !== 'string' || !SEARCH_FIELD_PATH_REGEX.test(entry)) {
      return `searchFields entries must be field paths like "title" or "meta.author", got "${entry}"`
    }
    // R41 PE-63: dotted paths pass save but every reader resolves only
    // root field names, so they silently never match. Reject at save.
    if (entry.includes('.')) {
      return `searchFields entry "${entry}" uses a dotted path; search resolves root field names only — use the root field name`
    }
    const root = entry.split('.')[0] as string
    if (declared.size > 0 && !declared.has(root)) {
      return `searchFields entry "${entry}" does not match any declared field`
    }
  }
  return null
}

interface CreateCollectionInput {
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
  displayName?: string
  description?: string
  icon?: string
  color?: string
  listFields?: string[]
  searchFields?: string[]
  defaultSort?: string
  defaultSortOrder?: 'asc' | 'desc'
}

interface UpdateCollectionInput {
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
  displayName?: string
  description?: string
  icon?: string
  color?: string
  listFields?: string[]
  searchFields?: string[]
  defaultSort?: string
  defaultSortOrder?: 'asc' | 'desc'
  bypassManagedLock?: boolean
  // R16 P22 (MAIN parity): optimistic concurrency pin on updatedAt.
  expectedUpdatedAt?: string
}

async function resolveCollectionSlug(
  db: Database,
  baseSlug: string,
  tenantId?: string
): Promise<string> {
  // Fast path: the prefix window answers the common case in one query.
  const existingSlugs = new Set(await collectionsRepository.findSlugsByPrefix(db, baseSlug, tenantId))
  if (!existingSlugs.has(baseSlug)) return baseSlug
  // Exact-probe lane (MAIN parity): the prefix window is LIMIT 100
  // unordered, so with >100 same-prefix slugs the true next free suffix
  // may sit outside the window and the in-window walk would return a
  // taken slug (false CONFLICT on insert). Probe each candidate exactly.
  let suffix = 1
  while (suffix <= 1000) {
    const candidate = `${baseSlug}-${suffix}`
    if (!existingSlugs.has(candidate)) {
      const taken = await collectionsRepository.findBySlug(db, candidate, tenantId)
      if (!taken) return candidate
    }
    suffix++
  }
  return `${baseSlug}-${suffix}`
}

function buildCollectionInsert(
  input: CreateCollectionInput,
  resolved: {
    id: string
    slug: string
    defaultLocale: string
    supportedLocales: string[]
    tenantId?: string
    now: string
  }
) {
  return {
    id: resolved.id,
    tenantId: resolved.tenantId ?? 'global',
    name: input.name,
    slug: resolved.slug,
    singleton: input.singleton ?? false,
    fields: input.fields,
    defaultLocale: resolved.defaultLocale,
    supportedLocales: resolved.supportedLocales,
    displayName: input.displayName ?? null,
    description: input.description ?? null,
    icon: input.icon ?? null,
    color: input.color ?? null,
    listFields: input.listFields ?? null,
    searchFields: input.searchFields ?? null,
    defaultSort: input.defaultSort ?? null,
    defaultSortOrder: input.defaultSortOrder ?? null,
    createdAt: resolved.now,
    updatedAt: resolved.now,
  }
}

const COLLECTION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function findCollectionById(db: Database, id: string, tenantId?: string) {
  return tenantId
    ? collectionsRepository.findById(db, id, tenantId)
    : collectionsRepository.findById(db, id)
}

function findCollectionBySlug(db: Database, slug: string, tenantId?: string) {
  return tenantId
    ? collectionsRepository.findBySlug(db, slug, tenantId)
    : collectionsRepository.findBySlug(db, slug)
}

function validateLocaleConfig(
  defaultLocale: string | undefined,
  supportedLocales: string[] | undefined,
  opts: { checkNonEmptyInputs?: boolean } = {}
): string | null {
  if (opts.checkNonEmptyInputs) {
    if (!defaultLocale || defaultLocale.trim().length === 0) {
      return 'defaultLocale must be a non-empty string'
    }
    if (!supportedLocales || supportedLocales.length === 0) {
      return 'supportedLocales must be a non-empty array'
    }
  }
  if (!defaultLocale || !supportedLocales) return null
  // R38 P2 (MAIN parity): BCP47 grammar — a locale the public read side
  // rejects must not be persistable here.
  const invalidLocales = supportedLocales.filter((code) => !isLocaleCode(code))
  if (invalidLocales.length > 0) {
    return `supportedLocales contains unsupported locale codes: ${invalidLocales.join(', ')} (expected BCP 47, e.g. "en", "en-US", "zh-Hans-CN")`
  }
  if (!isLocaleCode(defaultLocale)) {
    return `defaultLocale '${defaultLocale}' is not a supported locale code (expected BCP 47, e.g. "en", "en-US", "zh-Hans-CN")`
  }
  if (!supportedLocales.includes(defaultLocale)) {
    return `defaultLocale '${defaultLocale}' must be included in supportedLocales`
  }
  return null
}

function validateManagedUpdate(
  existing: CollectionRow,
  input: UpdateCollectionInput
): { code: string; message: string } | null {
  // R13 P1-6: stripping the marker itself is a managed-schema mutation.
  if (
    existing.description?.includes('@managed:git') &&
    input.description !== undefined &&
    !input.description.includes('@managed:git')
  ) {
    return {
      code: 'MANAGED_SCHEMA_IMMUTABLE',
      message: 'Collection schema is Git-managed: the @managed:git marker cannot be removed at runtime',
    }
  }
  if (
    !existing.description?.includes('@managed:git') ||
    input.fields === undefined ||
    input.bypassManagedLock
  ) {
    return null
  }
  const currentConfig: CollectionConfig = {
    name: existing.name,
    slug: existing.slug,
    singleton: existing.singleton,
    fields: existing.fields as CollectionConfig['fields'],
    defaultLocale: existing.defaultLocale,
    supportedLocales: existing.supportedLocales,
  }
  const manifest: ManagedCollectionManifest = {
    schema: currentConfig,
    schemaHash: computeSchemaHash(currentConfig),
    managedBy: 'git',
    version: 1,
    updatedAt: existing.updatedAt,
  }
  const incomingConfig: CollectionConfig = {
    name: input.name ?? existing.name,
    slug: existing.slug,
    singleton: input.singleton ?? existing.singleton,
    fields: input.fields as CollectionConfig['fields'],
    defaultLocale: input.defaultLocale ?? existing.defaultLocale,
    supportedLocales: input.supportedLocales ?? existing.supportedLocales,
  }
  const validation = validateManagedSchemaMutation(manifest, incomingConfig, false)
  if (!validation.allowed) {
    return {
      code: 'MANAGED_SCHEMA_IMMUTABLE',
      message:
        validation.reason ?? 'Collection schema is Git-managed and locked against runtime changes',
    }
  }
  return null
}

function updateCollection(
  db: Database,
  id: string,
  payload: UpdateCollectionInput & { updatedAt: string },
  tenantId?: string,
  expectedUpdatedAt?: string
) {
  return tenantId
    ? collectionsRepository.update(db, id, payload, tenantId, expectedUpdatedAt)
    : collectionsRepository.update(db, id, payload, undefined, expectedUpdatedAt)
}

/**
 * Emit a collection lifecycle webhook (collection.created/updated/deleted).
 *
 * These event types were subscribable in the admin form and accepted by the
 * API, but no emitter existed — collections bypass the command engine, so
 * subscriptions silently never delivered. Mirrors the REST entry emit in
 * publishing-effects.ts: durable outbox row first (linked via
 * metadata.outboxEventId so relay replay dedups), then the live emit.
 * Best-effort: never fails the committed mutation.
 */
async function emitCollectionEvent(
  db: Database,
  eventType: Extract<EventType, 'collection.created' | 'collection.updated' | 'collection.deleted'>,
  before: CollectionRow | null | undefined,
  after: CollectionRow | null | undefined,
  tenantId: string | undefined
): Promise<void> {
  const collectionId = (after ?? before)?.id
  try {
    const outboxEventId = crypto.randomUUID()
    const metadata: Record<string, unknown> = {
      actor: { userId: null, source: 'rest' },
      syncChannel: tenantId?.trim() || 'global',
      outboxEventId,
    }
    try {
      await outboxRepository.enqueue(db, {
        eventId: outboxEventId,
        eventType,
        payload: {
          event: eventType,
          metadata,
          after: after ?? null,
          before: before ?? null,
        },
        tenantScope: tenantId?.trim() || 'global',
        commandId: null,
      })
    } catch (err) {
      logger.error('collection_webhook_outbox_enqueue_failed', {
        collectionId,
        eventType,
        error: err instanceof Error ? err.message : String(err),
      })
    }
    await eventBus.emit(eventType, { before: before ?? null, after: after ?? null, metadata })
  } catch (err) {
    logger.error('collection_webhook_event_emission_failed', {
      collectionId,
      eventType,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

export const collectionsService = {
  async findAll(db: Database, tenantId?: string): Promise<ServiceResult<CollectionRow[]>> {
    const data = tenantId
      ? await collectionsRepository.findAll(db, tenantId)
      : await collectionsRepository.findAll(db)
    return { success: true, data }
  },

  async findByIdOrSlug(
    db: Database,
    idOrSlug: string,
    tenantId?: string
  ): Promise<ServiceResult<CollectionRow>> {
    const looksLikeUuid = COLLECTION_UUID_RE.test(idOrSlug)
    const lookupOrder: Array<'findById' | 'findBySlug'> = looksLikeUuid
      ? ['findById', 'findBySlug']
      : ['findBySlug', 'findById']
    for (const method of lookupOrder) {
      const found =
        method === 'findById'
          ? await findCollectionById(db, idOrSlug, tenantId)
          : await findCollectionBySlug(db, idOrSlug, tenantId)
      if (found) return { success: true, data: found }
    }

    return {
      success: false,
      error: { code: 'NOT_FOUND', message: `Collection '${idOrSlug}' not found` },
    }
  },

  async create(
    db: Database,
    input: CreateCollectionInput,
    tenantId?: string
  ): Promise<ServiceResult<CollectionRow>> {
    const baseSlug = slugify(input.slug ?? input.name)
    if (!baseSlug) {
      return {
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'Name or slug must produce a valid slug' },
      }
    }

    // R26 #7 (MAIN parity): field definitions fail closed at write time.
    const fieldDefsError = validateFieldDefinitions(input.fields)
    if (fieldDefsError) {
      return {
        success: false,
        error: { code: 'VALIDATION_ERROR', message: fieldDefsError },
      }
    }

    // R37 P2-9: configured relation targets must exist (bogus slug silently
    // disabled enforcement; bogus id rejected every target at entry save).
    const relationTargetError = await validateRelationTargetExistence(
      db,
      input.fields,
      tenantId,
      { slug: baseSlug }
    )
    if (relationTargetError) {
      return {
        success: false,
        error: { code: 'VALIDATION_ERROR', message: relationTargetError },
      }
    }

    const defaultLocale = input.defaultLocale ?? 'en'
    const supportedLocales = input.supportedLocales ?? ['en']

    const localeError = validateLocaleConfig(defaultLocale, supportedLocales, {
      checkNonEmptyInputs: true,
    })
    if (localeError) {
      return { success: false, error: { code: 'VALIDATION_ERROR', message: localeError } }
    }

    const searchFieldsError = validateSearchFields(input.searchFields, input.fields)
    if (searchFieldsError) {
      return {
        success: false,
        error: { code: 'VALIDATION_ERROR', message: searchFieldsError },
      }
    }
    const listFieldsError = validateListFields(input.listFields, input.defaultSort, input.fields)
    if (listFieldsError) {
      return {
        success: false,
        error: { code: 'VALIDATION_ERROR', message: listFieldsError },
      }
    }

    const slug = await resolveCollectionSlug(db, baseSlug, tenantId)

    const now = new Date().toISOString()
    const id = crypto.randomUUID()
    let row: CollectionRow
    try {
      row = await collectionsRepository.create(
        db,
        buildCollectionInsert(input, { id, slug, defaultLocale, supportedLocales, tenantId, now })
      )
    } catch (err) {
      if (err instanceof Error && /unique|UNIQUE/i.test(err.message)) {
        return {
          success: false,
          error: { code: 'CONFLICT', message: `Collection with slug '${slug}' already exists` },
        }
      }
      throw err
    }

    await writeCollectionChangeLog(db, id, 'create', tenantId ?? null, {
      id,
      name: input.name,
      slug,
      fields: input.fields,
    })
    await writeSchemaSnapshot(db, tenantId ?? null)
    clearGraphQLSchemaCache(tenantId)
    await emitCollectionEvent(db, 'collection.created', null, row, tenantId)

    return { success: true, data: row }
  },

  async update(
    db: Database,
    id: string,
    input: UpdateCollectionInput,
    tenantId?: string,
    ctx?: CollectionCacheContext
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

    // R16 P22 (MAIN parity): stale writers fail loudly (409), never
    // silently overwrite a concurrent edit.
    if (input.expectedUpdatedAt !== undefined && input.expectedUpdatedAt !== existing.updatedAt) {
      return {
        success: false,
        error: {
          code: 'CONFLICT',
          message: 'Collection was modified by another writer; reload and retry',
        },
      }
    }
    const { expectedUpdatedAt, ...patch } = input

    const managedError = validateManagedUpdate(existing, input)
    if (managedError) {
      return { success: false, error: managedError }
    }

    // R26 #7 (MAIN parity): validate field definitions when being updated.
    if (input.fields !== undefined) {
      const fieldDefsError = validateFieldDefinitions(input.fields)
      if (fieldDefsError) {
        return {
          success: false,
          error: { code: 'VALIDATION_ERROR', message: fieldDefsError },
        }
      }
    }

      const relationTargetError = await validateRelationTargetExistence(
        db,
        input.fields,
        tenantId,
        { id: existing.id, slug: existing.slug }
      )
      if (relationTargetError) {
        return {
          success: false,
          error: { code: 'VALIDATION_ERROR', message: relationTargetError },
        }
      }
    const defaultLocale = input.defaultLocale ?? existing.defaultLocale
    const supportedLocales = input.supportedLocales ?? existing.supportedLocales

    const localeError = validateLocaleConfig(
      input.defaultLocale === undefined ? defaultLocale : input.defaultLocale,
      input.supportedLocales === undefined ? supportedLocales : input.supportedLocales,
      { checkNonEmptyInputs: true }
    )
    if (localeError) {
      return { success: false, error: { code: 'VALIDATION_ERROR', message: localeError } }
    }

    // R42 PE-170: validate the EFFECTIVE searchFields (input ?? stored)
    // against the effective field set — a fields-only update that removes
    // a searched field must fail here, not at search time.
    {
      const searchFieldsError = validateSearchFields(
        input.searchFields ?? existing.searchFields ?? undefined,
        input.fields ?? existing.fields
      )
      if (searchFieldsError) {
        return {
          success: false,
          error: { code: 'VALIDATION_ERROR', message: searchFieldsError },
        }
      }
    }

    // R41 PE-64: update path parity — validate the effective (merged)
    // listFields/defaultSort against the effective field set.
    {
      const listFieldsError = validateListFields(
        input.listFields ?? existing.listFields ?? undefined,
        input.defaultSort ?? existing.defaultSort ?? undefined,
        input.fields ?? existing.fields
      )
      if (listFieldsError) {
        return {
          success: false,
          error: { code: 'VALIDATION_ERROR', message: listFieldsError },
        }
      }
    }

    // R8 P1#2 (MAIN parity): reject singleton flip with >1 entry.
    if (input.singleton === true && !existing.singleton) {
      const { total } = await entriesRepository.findAll(db, {
        collectionId: id,
        tenantId: tenantId ?? existing.tenantId,
        page: 1,
        perPage: 1,
      })
      if (total > 1) {
        return {
          success: false,
          error: {
            code: 'SINGLETON_CONFLICT',
            message: `Collection '${existing.slug}' has ${total} entries; delete extras before marking it a singleton`,
          },
        }
      }
    }

    const now = new Date().toISOString()
    const updated = await updateCollection(db, id, { ...patch, updatedAt: now }, tenantId, expectedUpdatedAt)

    if (!updated) {
      if (expectedUpdatedAt !== undefined) {
        return {
          success: false,
          error: {
            code: 'CONFLICT',
            message: 'Collection was modified by another writer; reload and retry',
          },
        }
      }
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Collection '${id}' not found` },
      }
    }

    let cascadeError: unknown
    if (input.fields !== undefined) {
      try {
        await cascadeRelationFieldChanges(
          db,
          id,
          // R41 PE-113: resolve scope from the loaded row when the caller
          // omitted it (collections.tenantId is NOT NULL), instead of the
          // helper silently defaulting to 'global' for a tenant collection.
          tenantId?.trim() || existing.tenantId?.trim() || 'global',
          (existing.fields ?? []) as CascadeField[],
          (updated.fields ?? []) as CascadeField[]
        )
      } catch (err) {
        cascadeError = err
      }
    }

    try {
      await invalidateAfterCollectionUpdate(db, ctx, id, [existing.slug, updated.slug])
    } catch (err) {
      logger.error('collection_cache_invalidate_failed', {
        collectionId: id,
        error: err instanceof Error ? err.message : String(err),
      })
    }

    await writeCollectionChangeLog(db, id, 'update', tenantId ?? null, {
      ...input,
      // R10 P1-03: pull clients bulkPut collections by keyPath `id`; a
      // payload without it poisons the pull cursor forever.
      id,
    })
    await writeSchemaSnapshot(db, tenantId ?? null)
    clearGraphQLSchemaCache(tenantId)
    await emitCollectionEvent(db, 'collection.updated', existing, updated, tenantId)

    // R13 P1-8: the schema write is already committed, so a relation-cascade
    // failure must not skip the post-commit legs above; report it now.
    if (cascadeError) {
      logger.error('collection_relation_cascade_failed', {
        collectionId: id,
        error: cascadeError instanceof Error ? cascadeError.message : String(cascadeError),
      })
      return {
        success: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: cascadeError instanceof Error ? cascadeError.message : String(cascadeError),
        },
      }
    }

    return { success: true, data: updated }
  },

  async deleteById(
    db: Database,
    id: string,
    tenantId?: string,
    ctx?: { kv?: KVNamespace; env?: Partial<Env> }
  ): Promise<ServiceResult<{ id: string }>> {
    const [existing, entryIds] = await Promise.all([
      tenantId
        ? collectionsRepository.findById(db, id, tenantId)
        : collectionsRepository.findById(db, id),
      // R11 P1-5 (MAIN parity): ids must be read before the FK cascade.
      readEntryIdsForTombstones(db, id),
    ])
    // R13 P1-6: Git-managed collections cannot be deleted at runtime.
    if (existing?.description?.includes('@managed:git')) {
      return {
        success: false,
        error: {
          code: 'MANAGED_SCHEMA_IMMUTABLE',
          message: 'Collection schema is Git-managed and cannot be deleted at runtime',
        },
      }
    }

    // R24 P2-02: capture published entry payloads BEFORE the cascade so
    // their immutable asset edge copies can be purged after the delete.
    let publishedEntryDatas: unknown[] = []
    if (existing) {
      try {
        // Fork entries carry no tenantId column; the collection row above
        // was already tenant-checked, so collectionId scoping suffices.
        const captured = await db
          .select({ data: entries.data })
          .from(entries)
          .where(
            and(eq(entries.collectionId, id), eq(entries.status, 'published'))
          )
          .limit(COLLECTION_ASSET_CAPTURE_MAX + 1)
        if (captured.length > COLLECTION_ASSET_CAPTURE_MAX) {
          // R25 A10: bounded capture — overflow is loud, never silent.
          incrementMetric('collection_delete_asset_capture_truncated_total', {})
          logger.error('collection_delete_asset_capture_truncated', {
            collectionId: existing.id,
            entriesFound: captured.length,
            cap: COLLECTION_ASSET_CAPTURE_MAX,
            detail: 'published entries beyond the cap keep their immutable asset copies until TTL/republish',
          })
          publishedEntryDatas = captured
            .slice(0, COLLECTION_ASSET_CAPTURE_MAX)
            .map((row) => row.data)
        } else {
          publishedEntryDatas = captured.map((row) => row.data)
        }
      } catch (err) {
        // R25 A18: a failed capture must be loud.
        incrementMetric('collection_delete_asset_capture_failed_total', { reason: 'select_failed' })
        logger.error('collection_asset_capture_failed', {
          collectionId: existing.id,
          error: err instanceof Error ? err.message : String(err),
        })
        publishedEntryDatas = []
      }
    }

    // Vector teardown BEFORE the cascade (SAAS/MAIN parity; best-effort).
    // R25 A19: vector teardown only when the collection exists (MAIN parity).
    if (existing) {
      await removeCollectionEntryVectors(db, ctx?.env as { ASSET_VECTORS?: unknown } | undefined, id, existing.tenantId ?? tenantId)
    }

    // R25 A15/R26 #5/#6: remove FTS rows for cascaded entries
    // (entries_fts has no FK), paged past the tombstone-read cap and
    // deleted in <=100-bind IN chunks instead of per-entry roundtrips.
    if (existing) {
      const ftsScope = existing.tenantId ?? tenantId ?? 'global'
      try {
        // R27 P2: 99 ids + the tenant bind = the 100-bind D1 ceiling; a
        // 100-id page plus tenant_id failed every full page.
        const FTS_PAGE = 99
        for (let offset = 0; ; offset += FTS_PAGE) {
          const page = await db
            .select({ id: entries.id })
            .from(entries)
            .where(eq(entries.collectionId, id))
            .orderBy(entries.id)
            .limit(FTS_PAGE)
            .offset(offset)
          if (page.length === 0) break
          await db.run(sql`
            DELETE FROM entries_fts
            WHERE tenant_id = ${ftsScope}
              AND entry_id IN (${sql.join(page.map((row) => sql`${row.id}`), sql`, `)})
          `)
          if (page.length < FTS_PAGE) break
        }
      } catch (err) {
        logger.error('collection_fts_teardown_failed', {
          collectionId: existing.id,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    const deleted = tenantId
      ? await collectionsRepository.deleteById(db, id, tenantId)
      : await collectionsRepository.deleteById(db, id)
    if (!deleted) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Collection '${id}' not found` },
      }
    }

    // R11 P1-5: entry tombstones BEFORE the collection tombstone (cursor order).
    // R28 P3 (A33): disarm scheduler arms for cascaded entries — orphaned
    // arms fired ENTRY_NOT_FOUND and requeued pointlessly.
    if (entryIds.length > 0) {
      try {
        const { cancelDurableSchedule } = await import('@/commands/handlers/scheduling-handlers')
        for (const cascadedEntryId of entryIds) {
          await cancelDurableSchedule(
            { db, env: ctx?.env, tenantScope: tenantId } as never,
            cascadedEntryId
          ).catch(() => false)
        }
      } catch {
        // Best-effort: pending intents converge on the next sweep.
      }
    }
    await writeEntryTombstones(db, entryIds, tenantId ?? null)

    // R12 P1-9: cache teardown must never undo the delete.
    if (existing) {
      try {
        await destroyCollectionCache({
          db,
          kv: ctx?.kv,
          env: ctx?.env,
          collectionId: existing.id,
          collectionSlug: existing.slug,
          tenantScope: existing.tenantId ?? tenantId,
        })
      } catch (err) {
        logger.error('collection_cache_destroy_failed', {
          collectionId: existing.id,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    // R24 P2-02: purge immutable asset copies the cascade-deleted published
    // entries referenced (captured pre-delete above). Best-effort.
    if (existing && publishedEntryDatas.length > 0) {
      const scope = existing.tenantId ?? tenantId
      const assetTags = [
        ...new Set(publishedEntryDatas.flatMap((d) => collectAssetIdsFromEntryData(d))),
      ].map((assetId) => `t:${scope?.trim() || 'global'}:a:${assetId}`)
      for (let i = 0; i < assetTags.length; i += 100) {
        try {
          await cdnPurgeService.purgeCloudflareCacheTags(ctx?.env, assetTags.slice(i, i + 100))
        } catch (err) {
          logger.error('collection_asset_purge_failed', {
            collectionId: existing.id,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }
    }

    await writeCollectionChangeLog(db, id, 'delete', tenantId ?? null, null)
    await writeSchemaSnapshot(db, tenantId ?? null)
    clearGraphQLSchemaCache(tenantId)
    await emitCollectionEvent(db, 'collection.deleted', existing ?? null, null, tenantId)

    return { success: true, data: { id } }
  },
}
