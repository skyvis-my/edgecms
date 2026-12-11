import { commandsRepository } from '@/commands/commands.repository'
import type { Database } from '@/database/db'
import { logger } from '@/observability/logger'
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
    const [latestSnapshot, collections] = await Promise.all([
      schemaSnapshotsRepository.findLatestSnapshot(db, tenantId),
      collectionsRepository.findAll(db, tenantScope ?? undefined),
    ])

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

const SEARCH_FIELD_PATH_REGEX = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/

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
  if (!supportedLocales.includes(defaultLocale)) {
    return `defaultLocale '${defaultLocale}' must be included in supportedLocales`
  }
  return null
}

function validateManagedUpdate(
  existing: CollectionRow,
  input: UpdateCollectionInput
): { code: string; message: string } | null {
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
  tenantId?: string
) {
  return tenantId
    ? collectionsRepository.update(db, id, payload, tenantId)
    : collectionsRepository.update(db, id, payload)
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
      name: input.name,
      slug,
      fields: input.fields,
    })
    await writeSchemaSnapshot(db, tenantId ?? null)
    clearGraphQLSchemaCache(tenantId)

    return { success: true, data: row }
  },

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

    const managedError = validateManagedUpdate(existing, input)
    if (managedError) {
      return { success: false, error: managedError }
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
    const updated = await updateCollection(db, id, { ...input, updatedAt: now }, tenantId)

    if (!updated) {
      return {
        success: false,
        error: { code: 'NOT_FOUND', message: `Collection '${id}' not found` },
      }
    }

    await writeCollectionChangeLog(db, id, 'update', tenantId ?? null, {
      ...input,
    })
    await writeSchemaSnapshot(db, tenantId ?? null)
    clearGraphQLSchemaCache(tenantId)

    return { success: true, data: updated }
  },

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

    await writeCollectionChangeLog(db, id, 'delete', tenantId ?? null, null)
    await writeSchemaSnapshot(db, tenantId ?? null)
    clearGraphQLSchemaCache(tenantId)

    return { success: true, data: { id } }
  },
}
