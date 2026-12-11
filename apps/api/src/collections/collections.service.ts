import { commandsRepository } from '@/commands/commands.repository'
import { cdnPurgeService } from '@/cache/cdn-purge.service'
import { destroyCollectionCache, invalidateByTags } from '@/cache/invalidation.service'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import { incrementMetric } from '@/observability/metrics'
import { logger } from '@/observability/logger'
import { FIELD_TYPES } from '@/shared/schemas'
import { isLocaleCode } from '@/shared/schemas/locale'
import type { ServiceResult } from '@/shared/types/result'
import { slugify } from '@/shared/utils/slugify'
import { type CollectionRow, collectionsRepository } from './collections.repository'
import { clearGraphQLSchemaCache } from '@/graphql/graphql-schema.builder'
import { schemaSnapshotsRepository } from './schema-snapshots.repository'
import {
  computeSchemaHash,
  validateManagedSchemaMutation,
  type CollectionConfig,
  type ManagedCollectionManifest,
} from '@edgecms/schemas'

/**
 * Write a changelog entry for a collection mutation.
 *
 * Non-blocking: errors are logged but do not fail the mutation.
 * `commandId` is null because collection CRUD bypasses the command engine.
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
export const COLLECTION_DELETE_TOMBSTONE_CHUNK_SIZE = 100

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

/**
 * Read the ids this delete is about to cascade away. Never throws.
 *
 * The collection delete is the primary operation and the row is not gone yet, so a
 * D1 failure here (or a caller whose repository stub does not implement the read)
 * must degrade to "no tombstones", not to "the admin cannot delete a collection".
 * The gap is loud — counted and logged at error level — and the tombstone shape
 * itself is pinned end-to-end by src/tests/collections/r6aa-collection-delete-tombstones.test.ts
 * against a real migrated D1, so a repository that stops answering this read breaks
 * a test rather than silently disabling eviction on offline clients.
 */
/**
 * Best-effort Vectorize teardown for every entry a collection delete is
 * about to cascade away (W5-06 P2). Single-entry delete/unpublish already
 * remove `content:<scope>:<id>` vectors; collection delete previously left
 * them orphaned in the shared index (including snippet metadata), consuming
 * topK slots until read-side retain filtered them out.
 *
 * Runs BEFORE the cascade while ids are still pageable by cursor — the
 * tombstone read is capped at COLLECTION_DELETE_TOMBSTONE_MAX, so vector
 * teardown pages past it (ids ordered by PK, `afterId` cursor) instead of
 * reusing that capped set. Bounded: 100 pages x 1000 ids covers 100k
 * entries per delete; anything beyond is counted and logged, never silent.
 * Vector ids use the writer's scope normalization (`trim() || 'global'`,
 * rag.service indexPublishedEntry). A failure here must never fail the
 * delete: orphaned vectors are hidden by retain-on-read and reindexed on
 * the next publish/edit, while a blocked delete strands the admin.
 */
const COLLECTION_DELETE_VECTOR_PAGE_SIZE = 1000
const COLLECTION_DELETE_VECTOR_MAX_PAGES = 100
const COLLECTION_DELETE_VECTOR_CHUNK = 500

async function removeCollectionEntryVectors(
  db: Database,
  env: Partial<Env> | undefined,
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
  let failed = 0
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
        failed += chunk.length
        logger.warn('collection_delete_vector_chunk_failed', {
          collectionId,
          chunkSize: chunk.length,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    if (!hasMore) break
    afterId = pageIds[pageIds.length - 1]
    if (page === COLLECTION_DELETE_VECTOR_MAX_PAGES - 1) {
      incrementMetric('collection_delete_vectors_truncated_total', {})
      logger.error('collection_delete_vectors_truncated', {
        collectionId,
        removed,
        detail: 'collection exceeds the vector-teardown paging bound; remaining vectors orphaned',
      })
    }
  }
  if (failed > 0) {
    incrementMetric('collection_delete_vectors_failed_total', { reason: 'delete_by_ids' })
  }
  if (removed > 0 || failed > 0) {
    logger.info('collection_delete_vectors_torn_down', { collectionId, removed, failed })
  }
}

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

async function writeSchemaSnapshot(db: Database, tenantScope: string | null): Promise<void> {
  try {
    const tenantId = tenantScope ?? 'global'
    const [latestSnapshot, collectionsRead] = await Promise.all([
      schemaSnapshotsRepository.findLatestSnapshot(db, tenantId),
      collectionsRepository.findAllWithTruncation(db, tenantScope ?? 'global'),
    ])
    // A truncated payload persisted as THE sync snapshot would strand every
    // collection past the cap permanently (W5-03 P2): refuse and keep the
    // last complete snapshot serving.
    if (collectionsRead.truncated) {
      incrementMetric('collections_schema_snapshot_skipped_total', { reason: 'truncated' })
      logger.error('schema_snapshot_write_skipped_truncated', {
        tenantId,
        detail: 'tenant has more collections than one snapshot read returns; previous complete snapshot retained',
      })
      return
    }
    const collections = collectionsRead.rows

    const nextSchemaVersion = (latestSnapshot?.schemaVersion ?? 0) + 1

    await schemaSnapshotsRepository.createSnapshot(db, {
      tenantId,
      schemaVersion: nextSchemaVersion,
      payload: toSchemaSnapshotPayload(collections),
    })
  } catch (err) {
    logger.error('schema_snapshot_write_failed', { error: err instanceof Error ? err.message : String(err) })
  }
}

/**
 * Cache bindings a collection mutation may use to tear down public snapshots.
 * Same optional shape as `deleteById`'s ctx: the controller supplies it, tests
 * and internal callers may omit it entirely.
 */
interface CollectionCacheContext {
  kv?: KVNamespace
  env?: Partial<Env>
}

/**
 * Best-effort cache teardown after a committed collection update.
 *
 * Renaming a collection writes nothing to the cache: every stored public
 * snapshot embeds `collection: { id, name, slug }` plus the field-flattened
 * entries (see `snapshot.service.generateListSnapshot`), so a rename — and even
 * more so a `fields` / `defaultLocale` / `supportedLocales` change, which alters
 * the *shape* of the payload — keeps being served verbatim from KV until the
 * snapshot TTL (up to 3600s) and from the edge until its own TTL, with nothing
 * ever purging the CDN copy. Only relation-free collections are affected: the
 * relation-bearing case returns `noStore` and is never written to KV.
 *
 * This runs the same two legs the entry publish and rollback paths run
 * (`entries/publishing-effects.ts:196`, `versioning.service.ts:invalidateAfterRollback`):
 *
 *  1. `invalidateByTags` with the mirror tag `collection:<id>` — the tag every
 *     snapshot is indexed under in `cache_tags` (`snapshotService.generateCacheTags`
 *     is called with `collection.id`, never the slug). It resolves all the
 *     collection's snapshot base keys and bumps each (tenant, slug, locale)
 *     version counter, so the stored payloads stop being addressable and the next
 *     read regenerates. One tag covers every locale and every pre-rename slug.
 *  2. `cdnPurgeService.purgeCloudflareCacheTags` with BOTH tag forms the public
 *     response carried: `collection:<id>` (embedded mirror tag) and
 *     `collection:<slug>` (the response `Cache-Tag`, `public.service.ts:587`).
 *     For a slug change the old slug must be purged or its edge copy keeps
 *     serving a URL the collection no longer owns.
 *
 * Unlike `destroyCollectionCache` this deliberately does NOT delete the
 * `cache_tags` rows: the collection still exists, and those rows are the index
 * every future entry publish needs to find this snapshot family. Removing them
 * would silently disable invalidation for the collection until it is re-cached.
 * `locale:<code>` is not purged either — it is zone-wide and shared.
 *
 * Nothing here may fail the mutation it follows: the row is already committed,
 * so every leg is guarded, counted, and logged loudly.
 */
async function invalidateAfterCollectionUpdate(
  db: Database,
  ctx: CollectionCacheContext | undefined,
  collectionId: string,
  slugs: string[],
  tenantScope?: string | null
): Promise<void> {
  // Deduplicated, order-preserving: `[oldSlug, newSlug]` collapses to one entry
  // when the slug did not change, so a plain rename costs one small purge.
  const edgeSlugs = [...new Set(slugs.filter((slug) => typeof slug === 'string' && slug.length > 0))]
  const mirrorTags = [`collection:${collectionId}`]
  const edgeTags = [
    ...new Set([...mirrorTags, ...edgeSlugs.map((slug) => `collection:${slug}`)]),
  ]
  const slugChanged = edgeSlugs.length > 1

  if (!ctx?.kv) {
    incrementMetric('collection_cache_invalidate_skipped_total', { reason: 'missing_kv_binding' })
    logger.warn('collection_cache_invalidate_skipped', {
      collectionId,
      slugs: edgeSlugs.join(','),
      reason: 'missing_kv_binding',
      detail: 'caller supplied no KV binding: the pre-update snapshot stays reachable until its TTL',
    })
    return
  }

  try {
    const result = await invalidateByTags(db, ctx.kv, mirrorTags, { tenantScope })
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

  // Independent of the KV leg: a D1/KV outage must not also skip the edge purge,
  // and a missing env means there is nothing to purge (purgeCloudflareCacheTags
  // reports unconfigured tokens itself).
  if (ctx.env) {
    try {
      const result = await cdnPurgeService.purgeCloudflareCacheTags(ctx.env, edgeTags)
      if (result.skipped) {
        incrementMetric('cdn_purge_skipped_total', {
          reason: result.reason ?? 'unconfigured',
          path: 'collection_update',
        })
        logger.warn('cdn_purge_skipped', {
          path: 'collection_update',
          reason: result.reason ?? 'unconfigured',
          collectionId,
          slugChanged,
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

const SEARCH_FIELD_PATH_REGEX = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/
/**
 * Validate field definitions: every type must be a supported FIELD_TYPES
 * member and field names must be unique. Unknown types are rejected here
 * (fail-closed) instead of being silently accepted at entry validation.
 */
function validateFieldDefinitions(
  fields: Array<{ name: string; type: string }>
): string | null {
  const seen = new Set<string>()
  for (const field of fields) {
    if (!(FIELD_TYPES as readonly string[]).includes(field.type)) {
      return `Field '${field.name}' has unsupported type '${field.type}'. Supported types: ${FIELD_TYPES.join(', ')}`
    }
    if (seen.has(field.name)) {
      return `Duplicate field name '${field.name}'`
    }
    seen.add(field.name)
  }
  return null
}

/**
 * Validate a collection's searchFields allowlist: every entry must be a
 * well-formed field path that names a declared top-level field. Prevents
 * typos that would silently deny contains/sort on the public read path.
 */
function validateSearchFields(
  searchFields: string[] | undefined,
  fields: Array<{ name: string }> | undefined
): string | null {
  if (searchFields === undefined) return null
  const declared = new Set((fields ?? []).map((f) => f.name))
  for (const entry of searchFields) {
    if (typeof entry !== 'string' || !SEARCH_FIELD_PATH_REGEX.test(entry)) {
      return `searchFields entries must be field paths like "title" or "meta.author", got "${entry}"`
    }
    const root = entry.split('.')[0] as string
    if (declared.size > 0 && !declared.has(root)) {
      return `searchFields entry "${entry}" does not match any declared field`
    }
  }
  return null
}

/**
 * Validate a collection's locale configuration against the same BCP 47 grammar
 * the public read side enforces (`public.controller.ts`) and the tenant catalog
 * is validated with (`tenants.service.ts`). A locale that fails here is still
 * persisted into KV snapshot keys and `cache_tags` rows and then answered with a
 * 400 on every public read — undeliverable content the operator believes is live.
 */
function validateCollectionLocales(
  defaultLocale: string,
  supportedLocales: string[]
): string | null {
  const invalid = supportedLocales.filter((code) => !isLocaleCode(code))
  if (invalid.length > 0) {
    return `supportedLocales contains unsupported locale codes: ${invalid.join(', ')} (expected BCP 47, e.g. "en", "en-US", "zh-Hans-CN")`
  }
  if (!isLocaleCode(defaultLocale)) {
    return `defaultLocale '${defaultLocale}' is not a supported locale code (expected BCP 47, e.g. "en", "en-US", "zh-Hans-CN")`
  }
  return null
}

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
  displayName?: string
  description?: string
  icon?: string
  color?: string
  listFields?: string[]
  searchFields?: string[]
  defaultSort?: string
  defaultSortOrder?: 'asc' | 'desc'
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
  displayName?: string
  description?: string
  icon?: string
  color?: string
  listFields?: string[]
  searchFields?: string[]
  defaultSort?: string
  defaultSortOrder?: 'asc' | 'desc'
  bypassManagedLock?: boolean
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
    if (!tenantId) {
      const data = await collectionsRepository.findAll(db)
      return { success: true, data }
    }
    const { rows, truncated } = await collectionsRepository.findAllWithTruncation(db, tenantId)
    if (truncated) {
      // Admin list shape stays a bare array (contract); the truncation is
      // loud in logs/metrics instead of silent (W5-03 P2).
      incrementMetric('collections_list_truncated_total', {})
      logger.warn('collections_list_truncated', { tenantId })
    }
    return { success: true, data: rows }
  },

  /** Get a collection by ID or slug. */
  async findByIdOrSlug(
    db: Database,
    idOrSlug: string,
    tenantId?: string
  ): Promise<ServiceResult<CollectionRow>> {
    // UUID-shaped input is usually an ID, slug-shaped input a slug — one query
    // on the fast path, with a fallback on miss for legacy/non-UUID ids.
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    if (UUID_RE.test(idOrSlug)) {
      const byId = tenantId
        ? await collectionsRepository.findById(db, idOrSlug, tenantId)
        : await collectionsRepository.findById(db, idOrSlug)
      if (byId) return { success: true, data: byId }
      const bySlug = tenantId
        ? await collectionsRepository.findBySlug(db, idOrSlug, tenantId)
        : await collectionsRepository.findBySlug(db, idOrSlug)
      if (bySlug) return { success: true, data: bySlug }
    } else {
      const bySlug = tenantId
        ? await collectionsRepository.findBySlug(db, idOrSlug, tenantId)
        : await collectionsRepository.findBySlug(db, idOrSlug)
      if (bySlug) return { success: true, data: bySlug }
      const byId = tenantId
        ? await collectionsRepository.findById(db, idOrSlug, tenantId)
        : await collectionsRepository.findById(db, idOrSlug)
      if (byId) return { success: true, data: byId }
    }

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

    // Validate field definitions (supported types, unique names)
    const fieldDefsError = validateFieldDefinitions(input.fields)
    if (fieldDefsError) {
      return {
        success: false,
        error: { code: 'VALIDATION_ERROR', message: fieldDefsError },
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

    const localeError = validateCollectionLocales(defaultLocale, supportedLocales)
    if (localeError) {
      return {
        success: false,
        error: { code: 'VALIDATION_ERROR', message: localeError },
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

    const searchFieldsError = validateSearchFields(input.searchFields, input.fields)
    if (searchFieldsError) {
      return {
        success: false,
        error: { code: 'VALIDATION_ERROR', message: searchFieldsError },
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
      // The prefix window is capped (100 rows, unordered): the computed
      // candidate can still be taken by a row outside the window, which
      // previously surfaced as a false CONFLICT despite free suffixes
      // existing (W5-03 P3). Probe the exact candidate and walk suffixes
      // until a provably-free one is found (bounded).
      let attempts = 0
      while (
        attempts < 1000 &&
        (await collectionsRepository.findBySlug(db, slug, tenantId ?? 'global'))
      ) {
        suffix++
        slug = `${baseSlug}-${suffix}`
        attempts++
      }
    }

    const now = new Date().toISOString()
    const id = crypto.randomUUID()

    let row: CollectionRow
    try {
      row = await collectionsRepository.create(db, {
        id,
        tenantId: tenantId ?? 'global',
        name: input.name,
        slug,
        singleton: input.singleton ?? false,
        fields: input.fields,
        defaultLocale,
        supportedLocales,
        displayName: input.displayName ?? null,
        description: input.description ?? null,
        icon: input.icon ?? null,
        color: input.color ?? null,
        listFields: input.listFields ?? null,
        searchFields: input.searchFields ?? null,
        defaultSort: input.defaultSort ?? null,
        defaultSortOrder: input.defaultSortOrder ?? null,
        createdAt: now,
        updatedAt: now,
      })
    } catch (err) {
      // UNIQUE race on slug (concurrent creates with same base slug).
      if (err instanceof Error && /unique|UNIQUE/i.test(err.message)) {
        return {
          success: false,
          error: { code: 'CONFLICT', message: `Collection with slug '${slug}' already exists` },
        }
      }
      throw err
    }

    await writeCollectionChangeLog(db, id, 'create', tenantId ?? null, {
      name: input.name,
      slug,
      fields: input.fields,
    })
    await writeSchemaSnapshot(db, tenantId ?? null)
    clearGraphQLSchemaCache(tenantId)

    return { success: true, data: row }
  },

  /** Update an existing collection by ID. */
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

    // Enforce Managed-Schema Mode: lock Git-managed collections against ad-hoc field modifications
    if (existing.description?.includes('@managed:git') && input.fields !== undefined && !input.bypassManagedLock) {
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
          success: false,
          error: {
            code: 'MANAGED_SCHEMA_IMMUTABLE',
            message: validation.reason ?? 'Collection schema is Git-managed and locked against runtime changes',
          },
        }
      }
    }

    // Validate field definitions (supported types, unique names) if being updated
    if (input.fields !== undefined) {
      const fieldDefsError = validateFieldDefinitions(input.fields)
      if (fieldDefsError) {
        return {
          success: false,
          error: { code: 'VALIDATION_ERROR', message: fieldDefsError },
        }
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

    // Only the pair being written is grammar-checked: a row that predates this
    // validation must stay editable (e.g. rename) until its owner supplies
    // locales again.
    if (input.defaultLocale !== undefined || input.supportedLocales !== undefined) {
      const updateLocaleError = validateCollectionLocales(defaultLocale, supportedLocales)
      if (updateLocaleError) {
        return {
          success: false,
          error: { code: 'VALIDATION_ERROR', message: updateLocaleError },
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

    if (input.searchFields !== undefined) {
      const searchFieldsError = validateSearchFields(
        input.searchFields,
        input.fields ?? existing.fields
      )
      if (searchFieldsError) {
        return {
          success: false,
          error: { code: 'VALIDATION_ERROR', message: searchFieldsError },
        }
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

    // Both slugs are already in hand at zero extra D1 cost: `existing` is the
    // pre-update row this method reads for its managed-lock and locale checks,
    // and `updated` is the repository's `.returning()` row. `UpdateCollectionInput`
    // carries no `slug`, so `slugChanged` is normally false — but `update()` spreads
    // `input` straight into the repository write, so an off-contract caller that
    // does pass a slug gets its old URL's edge copy purged anyway.
    try {
      await invalidateAfterCollectionUpdate(db, ctx, id, [existing.slug, updated.slug], tenantId)
    } catch (err) {
      // Final belt: an uncaught throw here would fail an already-committed update.
      logger.error('collection_cache_invalidate_failed', {
        collectionId: id,
        error: err instanceof Error ? err.message : String(err),
      })
    }

    await writeCollectionChangeLog(db, id, 'update', tenantId ?? null, {
      ...input,
    })
    await writeSchemaSnapshot(db, tenantId ?? null)
    clearGraphQLSchemaCache(tenantId)

    return { success: true, data: updated }
  },

  /** Delete a collection by ID. */
  async deleteById(
    db: Database,
    id: string,
    tenantId?: string,
    ctx?: { kv?: KVNamespace; env?: Partial<Env> }
  ): Promise<ServiceResult<{ id: string }>> {
    // The row is the only source of the tag grammar the read side wrote
    // (slug + id), so it has to be read before it is gone. The entry ids have the
    // same problem one level down: entries.collectionId is ON DELETE CASCADE and D1
    // enforces it, so the cascade takes the entries with the collection row and
    // there is nothing left to tombstone afterwards. Both reads are independent and
    // are batched so the pre-delete phase stays one round-trip wide.
    const [existing, entryIds] = await Promise.all([
      tenantId
        ? collectionsRepository.findById(db, id, tenantId)
        : collectionsRepository.findById(db, id),
      // One extra row is the cheap "there were more" signal: it lets the writer
      // report truncation without a second COUNT. Never throws.
      readEntryIdsForTombstones(db, id),
    ])

    // Vector teardown BEFORE the cascade (ids are gone afterwards) and only
    // when the collection exists — a 404 delete has nothing to tear down.
    // Best-effort: never fails the delete (see helper contract).
    if (existing) {
      await removeCollectionEntryVectors(db, ctx?.env, id, existing.tenantId ?? tenantId)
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

    // Entry tombstones BEFORE the collection tombstone: the log is cursor-ordered
    // and clients apply it as a prefix, so no client may be able to reach the
    // collection/delete row while an entry of it is still un-evicted.
    //
    // Runs before the cache teardown on purpose — the cascade is committed right
    // now, and this is the only writer that can still tell clients about it.
    await writeEntryTombstones(db, entryIds, tenantId ?? null)

    // Cache teardown must never undo the delete: a KV/CDN outage leaves stale
    // content until TTL, which `destroyCollectionCache` reports loudly.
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

    await writeCollectionChangeLog(db, id, 'delete', tenantId ?? null, null)
    await writeSchemaSnapshot(db, tenantId ?? null)
    clearGraphQLSchemaCache(tenantId)

    return { success: true, data: { id } }
  },
}
