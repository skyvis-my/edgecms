import { eq, inArray, type SQL } from 'drizzle-orm'
import { collectionsRepository } from '@/collections/collections.repository'
import type { Database } from '@/database/db'
import { cacheTags } from '@/database/schema'
import { entriesRepository, type EntryRow } from '@/entries/entries.repository'
import { relationsResolver, type PopulatedEntry } from '@/relations/relations.resolver'
import { flattenLocaleFields } from '@/shared/locale'

interface ListSnapshot {
  collection: {
    id: string
    name: string
    slug: string
  }
  locale: string
  entries: Array<{
    id: string
    slug: string
    data: Record<string, unknown>
    version: number
    createdAt: string
    updatedAt: string
  }>
  generatedAt: string
  total: number
  tenantId?: string
  cache?: SnapshotCacheTtls
}

interface EntrySnapshot {
  collection: {
    id: string
    name: string
    slug: string
  }
  locale: string
  entry: {
    id: string
    slug: string
    data: Record<string, unknown>
    version: number
    createdAt: string
    updatedAt: string
  }
  generatedAt: string
  tenantId?: string
  cache?: SnapshotCacheTtls
}

interface SnapshotCacheTtls {
  dynamicTTL: number
  browserTTL: number
  cdnTTL: number
}

type CollectionSnapshotSeed = {
  id: string
  slug: string
  name: string
  fields: Array<{ name: string; localizable: boolean }>
  defaultLocale: string
}

async function populateSingleEntry(
  db: Database,
  entry: EntryRow,
  fieldNames: string[],
  maxDepth: number,
  tenantId?: string
): Promise<PopulatedEntry> {
  if (typeof relationsResolver.populateMany === 'function') {
    const [populated] = await relationsResolver.populateMany(
      db,
      [entry],
      fieldNames,
      1,
      maxDepth,
      new Set(),
      tenantId,
      true
    )
    return populated ?? entry
  }
  return relationsResolver.populate(db, entry, fieldNames, 1, maxDepth, new Set(), tenantId, true)
}

function isEntryVisibleAtRequestTime(
  entry: {
    status: string
    publishAt?: string | null
    unpublishAt?: string | null
  },
  nowIso: string
): boolean {
  if (entry.status === 'draft' || entry.status === 'archived') {
    return false
  }

  if (entry.publishAt && entry.publishAt > nowIso) {
    return false
  }

  if (entry.unpublishAt && entry.unpublishAt <= nowIso) {
    return false
  }

  return true
}

const ENTRY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function findEntryInCollection(
  db: Database,
  collectionId: string,
  entryIdOrSlug: string,
  tenantId: string | undefined
): Promise<EntryRow | undefined> {
  const isUuid = ENTRY_UUID_RE.test(entryIdOrSlug)
  let entry = isUuid
    ? await entriesRepository.findById(db, entryIdOrSlug, tenantId)
    : await entriesRepository.findByCollectionAndSlug(db, collectionId, entryIdOrSlug, tenantId)

  if (!entry) {
    entry = isUuid
      ? await entriesRepository.findByCollectionAndSlug(db, collectionId, entryIdOrSlug, tenantId)
      : await entriesRepository.findById(db, entryIdOrSlug, tenantId)
  }

  if (!entry || entry.collectionId !== collectionId) {
    return undefined
  }
  return entry
}

async function populateEntryForSnapshot(
  db: Database,
  entry: EntryRow,
  queryPattern: { populate?: string[]; depth?: number } | undefined,
  tenantId: string | undefined
): Promise<PopulatedEntry> {
  if (!queryPattern) {
    return populateSingleEntry(db, entry, [], 2, tenantId)
  }

  const requestedFields = queryPattern.populate ?? []
  if (requestedFields.length === 0) {
    return entry
  }

  const maxDepth = Math.min(Math.max(queryPattern.depth ?? 1, 1), 3)
  const relationFields =
    requestedFields.length === 1 && requestedFields[0] === '*' ? [] : requestedFields
  return populateSingleEntry(db, entry, relationFields, maxDepth, tenantId)
}

export const snapshotService = {
  async getCollectionContext(
    db: Database,
    collectionSlug: string,
    tenantId: string | undefined,
    preloadedCollection?: CollectionSnapshotSeed
  ): Promise<CollectionSnapshotSeed | null> {
    if (preloadedCollection) {
      return preloadedCollection
    }

    const collection = await collectionsRepository.findBySlug(db, collectionSlug, tenantId)
    return collection ?? null
  },

  async generateListSnapshot(
    db: Database,
    collectionSlug: string,
    locale: string,
    tenantId?: string,
    pagination?: { page?: number; perPage?: number },
    queryOptions?: {
      extraConditions?: SQL[]
      orderByClause?: SQL
    },
    collection?: CollectionSnapshotSeed
  ): Promise<ListSnapshot | null> {
    const collectionContext = await snapshotService.getCollectionContext(
      db,
      collectionSlug,
      tenantId,
      collection
    )

    const collectionData = collectionContext
    if (!collectionData) {
      return null
    }

    const { rows: visibleEntries } = await entriesRepository.findVisibleByCollection(db, {
      collectionId: collectionData.id,
      page: Math.max(1, pagination?.page ?? 1),
      perPage: Math.min(100, Math.max(1, pagination?.perPage ?? 20)),
      skipCount: true,
      ...queryOptions,
    })

    const populatedEntries =
      typeof relationsResolver.populateMany === 'function'
        ? await relationsResolver.populateMany(
            db,
            visibleEntries,
            [],
            1,
            1,
            new Set(),
            tenantId,
            true
          )
        : await Promise.all(
            visibleEntries.map((entry) =>
              relationsResolver.populate(db, entry, [], 1, 1, new Set(), tenantId, true)
            )
          )

    const processedEntries = populatedEntries.map((populated) => {
      const flattenedData = flattenLocaleFields(
        populated.data,
        collectionData.fields,
        locale,
        collectionData.defaultLocale
      )

      return {
        id: populated.id,
        slug: populated.slug,
        data: flattenedData,
        version: populated.version,
        createdAt: populated.createdAt,
        updatedAt: populated.updatedAt,
      }
    })

    return {
      collection: {
        id: collectionData.id,
        name: collectionData.name,
        slug: collectionData.slug,
      },
      locale,
      entries: processedEntries,
      generatedAt: new Date().toISOString(),
      total: processedEntries.length,
      ...(tenantId && { tenantId }),
    }
  },

  async generateEntrySnapshot(
    db: Database,
    collectionSlug: string,
    entryIdOrSlug: string,
    locale: string,
    tenantId?: string,
    queryPattern?: {
      populate?: string[]
      depth?: number
    },
    collection?: CollectionSnapshotSeed
  ): Promise<EntrySnapshot | null> {
    const collectionData = await snapshotService.getCollectionContext(
      db,
      collectionSlug,
      tenantId,
      collection
    )
    if (!collectionData) {
      return null
    }

    const entry = await findEntryInCollection(db, collectionData.id, entryIdOrSlug, tenantId)
    if (!entry) {
      return null
    }

    if (!isEntryVisibleAtRequestTime(entry, new Date().toISOString())) {
      return null
    }

    const populated = await populateEntryForSnapshot(db, entry, queryPattern, tenantId)

    const flattenedData = flattenLocaleFields(
      populated.data,
      collectionData.fields,
      locale,
      collectionData.defaultLocale
    )

    return {
      collection: {
        id: collectionData.id,
        name: collectionData.name,
        slug: collectionData.slug,
      },
      locale,
      entry: {
        id: entry.id,
        slug: entry.slug,
        data: flattenedData,
        version: entry.version,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
      },
      generatedAt: new Date().toISOString(),
      ...(tenantId && { tenantId }),
    }
  },

  generateCacheTags(
    collectionId: string,
    entryId?: string,
    locale?: string,
    options?: { tenantId?: string; collectionSlug?: string }
  ): string[] {
    const tags = [`collection:${collectionId}`]

    if (options?.collectionSlug) {
      tags.push(`collection:${options.collectionSlug}`)
    }

    if (options?.tenantId) {
      tags.push(`t:${options.tenantId}:c:${collectionId}`)
      if (options?.collectionSlug) {
        tags.push(`t:${options.tenantId}:c:${options.collectionSlug}`)
      }
    }

    if (entryId) {
      tags.push(`entry:${entryId}`)
      if (options?.tenantId) {
        tags.push(`t:${options.tenantId}:e:${entryId}`)
      }
    }

    if (locale) {
      tags.push(`locale:${locale}`)
    }

    return tags
  },

  async storeCacheTags(db: Database, snapshotKey: string, tags: string[]): Promise<void> {
    const hasBatch = typeof (db as unknown as { batch?: unknown }).batch === 'function'
    const now = new Date().toISOString()
    const rows = tags.map((tag) => ({
      id: crypto.randomUUID(),
      tag,
      snapshotKey,
      createdAt: now,
    }))
    const deleteBuilder = db.delete(cacheTags).where(eq(cacheTags.snapshotKey, snapshotKey))
    if (rows.length === 0) {
      await deleteBuilder
      return
    }
    const insertBuilder = db.insert(cacheTags).values(rows)
    if (hasBatch) {
      await (db as unknown as { batch: (q: unknown[]) => Promise<unknown> }).batch([
        deleteBuilder,
        insertBuilder,
      ])
      return
    }
    await deleteBuilder
    await insertBuilder
  },

  async getSnapshotKeysByTag(db: Database, tag: string): Promise<string[]> {
    const rows = await db
      .select({ snapshotKey: cacheTags.snapshotKey })
      .from(cacheTags)
      .where(eq(cacheTags.tag, tag))

    const uniqueKeys = new Set(rows.map((row) => row.snapshotKey))
    return Array.from(uniqueKeys)
  },

  async getSnapshotKeysByTags(db: Database, tags: string[]): Promise<string[]> {
    if (tags.length === 0) return []
    const uniqueKeys = new Set<string>()
    for (let i = 0; i < tags.length; i += 50) {
      const chunk = tags.slice(i, i + 50)
      const rows = await db
        .select({ snapshotKey: cacheTags.snapshotKey })
        .from(cacheTags)
        .where(inArray(cacheTags.tag, chunk))
      for (const row of rows) uniqueKeys.add(row.snapshotKey)
    }
    return Array.from(uniqueKeys)
  },
}
