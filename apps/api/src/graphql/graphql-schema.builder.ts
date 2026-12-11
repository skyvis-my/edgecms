import {
  GraphQLError,
  GraphQLBoolean,
  GraphQLFloat,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLScalarType,
  GraphQLSchema,
  GraphQLString,
  Kind,
  type ASTVisitor,
  type GraphQLFieldConfig,
  type ValidationContext,
  type ValueNode,
} from 'graphql'
import { eq } from 'drizzle-orm'
import { collectionsRepository, type CollectionRow } from '@/collections/collections.repository'
import type { Database } from '@/database/db'
import { entries } from '@/database/schema'
import { entriesRepository, type EntryRow } from '@/entries/entries.repository'
import { incrementMetric } from '@/observability/metrics'
import { logger } from '@/observability/logger'
import { flattenLocaleFields } from '@/shared/locale'
import { API_VERSION } from '@/version'

export const GraphQLJSON: GraphQLScalarType = new GraphQLScalarType({
  name: 'JSON',
  description: 'The `JSON` scalar type represents arbitrary JSON data values.',
  serialize(value: unknown): unknown {
    return value
  },
  parseValue(value: unknown): unknown {
    return value
  },
  parseLiteral(ast: ValueNode, variables?: Record<string, unknown> | null): unknown {
    switch (ast.kind) {
      case Kind.STRING:
      case Kind.BOOLEAN:
        return ast.value
      case Kind.INT:
      case Kind.FLOAT:
        return Number(ast.value)
      case Kind.OBJECT: {
        const obj: Record<string, unknown> = {}
        for (const field of ast.fields) {
          obj[field.name.value] = GraphQLJSON.parseLiteral(field.value, variables)
        }
        return obj
      }
      case Kind.LIST:
        return ast.values.map((v) => GraphQLJSON.parseLiteral(v, variables))
      case Kind.NULL:
        return null
      default:
        return null
    }
  },
})

export function toGraphQLTypeName(slug: string): string {
  const cleaned = slug.replace(/[^a-zA-Z0-9_]/g, '_')
  const parts = cleaned.split('_').filter(Boolean)
  if (parts.length === 0) return 'ContentItem'
  let result = parts.map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join('')
  if (/^[0-9]/.test(result)) {
    result = `Col_${result}`
  }
  return result
}

export function toGraphQLFieldName(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9_]/g, '_')
  const parts = cleaned.split('_').filter(Boolean)
  if (parts.length === 0) return 'item'
  const first = parts[0]!.charAt(0).toLowerCase() + parts[0]!.slice(1)
  const rest = parts.slice(1).map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join('')
  let result = first + rest
  if (/^[0-9]/.test(result)) {
    result = `f_${result}`
  }
  return result
}

function mapFieldTypeToGraphQL(type: string) {
  switch (type) {
    case 'text':
    case 'richtext':
    case 'date':
      return GraphQLString
    case 'number':
      return GraphQLFloat
    case 'boolean':
      return GraphQLBoolean
    case 'media':
    case 'relation':
    case 'json':
    case 'array':
    default:
      return GraphQLJSON
  }
}

const CollectionMetaType = new GraphQLObjectType({
  name: 'CollectionMeta',
  fields: {
    id: { type: new GraphQLNonNull(GraphQLString) },
    name: { type: new GraphQLNonNull(GraphQLString) },
    slug: { type: new GraphQLNonNull(GraphQLString) },
    singleton: { type: new GraphQLNonNull(GraphQLBoolean) },
    supportedLocales: { type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLString))) },
    defaultLocale: { type: new GraphQLNonNull(GraphQLString) },
  },
})

const schemaCache = new Map<string, { schema: GraphQLSchema; cachedAt: number }>()
const SCHEMA_CACHE_TTL_MS = 60_000
/** Hard cap on cached tenant schemas; LRU eviction keeps hot tenants resident. */
const SCHEMA_CACHE_MAX_ENTRIES = 100
export const GRAPHQL_COLLECTION_SCAN_LIMIT = 100
/**
 * Cache-invalidation generations: a build that started before a clear must
 * not resurrect the cleared entry when it finishes. Per-tenant counters plus
 * a global epoch for clear-all.
 */
const schemaCacheGenerations = new Map<string, number>()
let schemaCacheEpoch = 0
const inFlightSchemaBuilds = new Map<string, Promise<GraphQLSchema>>()

function schemaCacheGeneration(tenantId: string): [number, number] {
  return [schemaCacheEpoch, schemaCacheGenerations.get(tenantId) ?? 0]
}

/**
 * True only for a Drizzle handle built over `d1.withSession(bookmark)`, i.e. one carrying
 * request-scoped read-your-writes state (`createDb` fed by the x-d1-session header in
 * with-tenant-bindings.ts). Detection is structural against the REAL Cloudflare shapes
 * (workers-types + drizzle driver storing the driven binding as `session.client`/`$client`
 * unchanged): the PLAIN `D1Database` declares `withSession()`; its result is a
 * `D1DatabaseSession` exposing `getBookmark()` and no `withSession`. Anything
 * unrecognisable is treated as UNSAFE (never cached). (Wave-4 correction: the lane-μ2
 * port inverted this premise and the test fakes pinned the inversion.)
 */
export function isSessionBoundDb(db: unknown): boolean {
  const holder = db as {
    session?: { client?: unknown }
    $client?: unknown
  } | null
  const client = (holder?.session?.client ?? holder?.$client) as
    | { withSession?: unknown; getBookmark?: unknown }
    | null
    | undefined
  if (!client || typeof client !== 'object') return true
  if (typeof client.getBookmark === 'function') return true
  if (typeof client.withSession === 'function') return false
  return true
}

/**
 * Per-execution context: the CALLER's db handle. Resolvers prefer it over the
 * builder closure so a schema cached from a plain handle can serve a
 * session-bound request without rebuilding — the session never enters the
 * cached object.
 */
export type GraphQLExecutionContext = { db?: Database }

function executionDb(context: unknown, fallback: Database): Database {
  const fromContext = (context as GraphQLExecutionContext | null | undefined)?.db
  return fromContext ?? fallback
}

export function noIntrospectionRule(context: ValidationContext): ASTVisitor {
  return {
    Field(node) {
      if (node.name.value === '__schema' || node.name.value === '__type') {
        context.reportError(
          new GraphQLError('GraphQL introspection requires authentication.', { nodes: node })
        )
      }
    },
  }
}

export function clearGraphQLSchemaCache(tenantId?: string): void {
  if (tenantId) {
    schemaCache.delete(tenantId)
    inFlightSchemaBuilds.delete(tenantId)
    schemaCacheGenerations.set(
      tenantId,
      (schemaCacheGenerations.get(tenantId) ?? 0) + 1
    )
  } else {
    schemaCache.clear()
    inFlightSchemaBuilds.clear()
    schemaCacheEpoch++
    schemaCacheGenerations.clear()
  }
}

type QueryFieldMap = Record<string, GraphQLFieldConfig<unknown, unknown>>

function createEntryFieldResolver(fieldName: string) {
  return (root: unknown) => {
    const r = root as Record<string, unknown> | null | undefined
    if (r?.data && typeof r.data === 'object' && fieldName in (r.data as object)) {
      return (r.data as Record<string, unknown>)[fieldName]
    }
    return r?.[fieldName] ?? null
  }
}

function buildEntryFields(col: CollectionRow): QueryFieldMap {
  const entryFields: QueryFieldMap = {
    id: { type: new GraphQLNonNull(GraphQLString) },
    slug: { type: GraphQLString },
    status: { type: GraphQLString },
    locale: { type: GraphQLString },
    version: { type: GraphQLInt },
    createdAt: { type: GraphQLString },
    updatedAt: { type: GraphQLString },
    data: { type: GraphQLJSON },
  }

  if (!Array.isArray(col.fields)) return entryFields

  for (const field of col.fields) {
    const fieldKey = toGraphQLFieldName(field.name)
    if (entryFields[fieldKey]) continue

    entryFields[fieldKey] = {
      type: mapFieldTypeToGraphQL(field.type),
      resolve: createEntryFieldResolver(field.name),
    }
  }

  return entryFields
}

function assignUniqueQueryField(
  queryFields: QueryFieldMap,
  preferredName: string,
  fieldConfig: GraphQLFieldConfig<unknown, unknown>
): void {
  let name = preferredName
  let counter = 1
  while (name in queryFields) {
    name = `${preferredName}_${counter++}`
  }
  queryFields[name] = fieldConfig
}

function resolveRequestLocale(requestedLocale: string | undefined, col: CollectionRow): string {
  return requestedLocale || col.defaultLocale || 'en'
}

function localizeEntry(entry: EntryRow, col: CollectionRow, locale: string) {
  return {
    ...entry,
    locale,
    data: flattenLocaleFields(entry.data, col.fields, locale, col.defaultLocale),
  }
}

function deriveCollectionFieldNames(baseName: string): { plural: string; singular: string } {
  const plural = baseName.endsWith('s') ? baseName : `${baseName}s`
  let singular = baseName.endsWith('s') && baseName.length > 1 ? baseName.slice(0, -1) : baseName
  if (singular === plural) {
    singular = `${baseName}Item`
  }
  return { plural, singular }
}

function createSingletonResolver(db: Database, tenantId: string, col: CollectionRow) {
  return async (_: unknown, args: { locale?: string }, context?: unknown) => {
    // Ticket 41: publish-window visibility (MAIN parity) — a published row
    // past `unpublishAt` (or before `publishAt`) must not serve here even
    // though its status still says `published`.
    const { rows } = await entriesRepository.findVisibleByCollection(
      executionDb(context, db),
      {
        collectionId: col.id,
        page: 1,
        perPage: 1,
        skipCount: true,
      }
    )
    const entry = rows[0]
    if (!entry) return null

    return localizeEntry(entry, col, resolveRequestLocale(args.locale, col))
  }
}

function createListResolver(db: Database, tenantId: string, col: CollectionRow) {
  return async (
    _: unknown,
    args: { locale?: string; page?: number; perPage?: number; sort?: string },
    context?: unknown
  ) => {
    const locale = resolveRequestLocale(args.locale, col)
    // Ticket 41: window-visibility read (MAIN parity); the repository
    // clamps page/perPage into the bounded pagination window.
    const { rows: visibleEntries } = await entriesRepository.findVisibleByCollection(
      executionDb(context, db),
      {
        collectionId: col.id,
        page: args.page || 1,
        perPage: args.perPage || 20,
        skipCount: true,
      }
    )

    return visibleEntries.map((entry) => localizeEntry(entry, col, locale))
  }
}

function createSingleEntryResolver(db: Database, tenantId: string, col: CollectionRow) {
  return async (
    _: unknown,
    args: { id?: string; slug?: string; locale?: string },
    context?: unknown
  ) => {
    const execDb = executionDb(context, db)
    let entry: Awaited<ReturnType<typeof entriesRepository.findById>> = undefined
    const identityCondition = args.id
      ? eq(entries.id, args.id)
      : args.slug
        ? eq(entries.slug, args.slug)
        : undefined

    if (identityCondition) {
      // Ticket 41: the window predicate and the identity predicate are ANDed
      // by the repository, so an out-of-window row cannot be read back
      // through either lookup shape (id or slug).
      const { rows } = await entriesRepository.findVisibleByCollection(execDb, {
        collectionId: col.id,
        page: 1,
        perPage: 1,
        skipCount: true,
        extraConditions: [identityCondition],
      })
      entry = rows[0]
    }

    if (!entry) return null

    return localizeEntry(entry, col, resolveRequestLocale(args.locale, col))
  }
}

function registerCollectionQueries(
  queryFields: QueryFieldMap,
  db: Database,
  tenantId: string,
  col: CollectionRow
): void {
  const entryFields = buildEntryFields(col)

  const EntryType = new GraphQLObjectType({
    name: toGraphQLTypeName(col.slug),
    fields: () => entryFields,
  })

  if (col.singleton) {
    assignUniqueQueryField(queryFields, toGraphQLFieldName(col.slug), {
      type: EntryType,
      args: {
        locale: { type: GraphQLString },
      },
      resolve: createSingletonResolver(db, tenantId, col),
    })
    return
  }

  const { plural, singular } = deriveCollectionFieldNames(toGraphQLFieldName(col.slug))

  assignUniqueQueryField(queryFields, plural, {
    type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(EntryType))),
    args: {
      locale: { type: GraphQLString },
      page: { type: GraphQLInt },
      perPage: { type: GraphQLInt },
      sort: { type: GraphQLString },
    },
    resolve: createListResolver(db, tenantId, col),
  })

  assignUniqueQueryField(queryFields, singular, {
    type: EntryType,
    args: {
      id: { type: GraphQLString },
      slug: { type: GraphQLString },
      locale: { type: GraphQLString },
    },
    resolve: createSingleEntryResolver(db, tenantId, col),
  })
}

function buildQueryFields(
  db: Database,
  tenantId: string,
  collections: CollectionRow[]
): QueryFieldMap {
  const queryFields: QueryFieldMap = {
    _version: {
      type: new GraphQLNonNull(GraphQLString),
      resolve: () => API_VERSION,
    },
    _collections: {
      type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(CollectionMetaType))),
      resolve: () => collections,
    },
  }

  for (const col of collections) {
    registerCollectionQueries(queryFields, db, tenantId, col)
  }

  return queryFields
}

export async function buildDynamicGraphQLSchema(
  db: Database,
  tenantId = 'global'
): Promise<GraphQLSchema> {
  const sessionBound = isSessionBoundDb(db)
  const cached = schemaCache.get(tenantId)
  if (cached && Date.now() - cached.cachedAt < SCHEMA_CACHE_TTL_MS) {
    // Cached schemas are only ever built from session-free handles (store rule
    // below), and resolvers take the caller's db from the execution context —
    // so a session-bound request may reuse the cached schema and still read
    // through its own session. Touch for LRU recency.
    schemaCache.delete(tenantId)
    schemaCache.set(tenantId, cached)
    return cached.schema
  }

  // Dedup concurrent plain builds for the same tenant. Session-bound builds
  // are never shared (each carries its own read-your-writes state).
  if (!sessionBound) {
    const inFlight = inFlightSchemaBuilds.get(tenantId)
    if (inFlight) return inFlight
  }

  const generationAtStart = schemaCacheGeneration(tenantId)
  const buildPromise = (async (): Promise<GraphQLSchema> => {
    const collections = await collectionsRepository.findAll(db, tenantId)

    // findAll caps at GRAPHQL_COLLECTION_SCAN_LIMIT unordered rows with no
    // truncation signal: a full page is the ambiguous "exactly N vs N of
    // many" case. Report possible truncation loudly instead of caching a
    // silently partial shape (MAIN parity).
    if (collections.length >= GRAPHQL_COLLECTION_SCAN_LIMIT) {
      incrementMetric('graphql_schema_collections_truncated_total', {})
      logger.warn('graphql_schema_collections_truncated', {
        tenantScope: tenantId,
        returned: collections.length,
        limit: GRAPHQL_COLLECTION_SCAN_LIMIT,
        possibleTruncation: true,
      })
    }

    const queryFields = buildQueryFields(db, tenantId, collections)
    return new GraphQLSchema({
      query: new GraphQLObjectType({
        name: 'Query',
        fields: queryFields,
      }),
    })
  })()

  if (!sessionBound) {
    inFlightSchemaBuilds.set(tenantId, buildPromise)
  }
  try {
    const schema = await buildPromise
    // Never store a schema whose resolvers closed over a session-bound handle:
    // the cached object would serve one request's read-your-writes session to
    // other requests on this isolate for the TTL window. Also never store a
    // build that a clear() invalidated while it was in flight, and never let
    // an older build overwrite a newer entry stored after the clear.
    if (sessionBound) {
      incrementMetric('graphql_schema_cache_skipped_total', { reason: 'session_bound_db' })
    } else if (
      schemaCacheGeneration(tenantId)[0] === generationAtStart[0] &&
      schemaCacheGeneration(tenantId)[1] === generationAtStart[1]
    ) {
      const isNewKey = !schemaCache.has(tenantId)
      if (isNewKey && schemaCache.size >= SCHEMA_CACHE_MAX_ENTRIES) {
        const oldestKey = schemaCache.keys().next().value
        if (oldestKey !== undefined) schemaCache.delete(oldestKey)
      }
      schemaCache.delete(tenantId)
      schemaCache.set(tenantId, { schema, cachedAt: Date.now() })
    }
    return schema
  } finally {
    // Identity-checked: a clear may have replaced this registration with a
    // successor build, whose entry must not be evicted by this finally.
    if (!sessionBound && inFlightSchemaBuilds.get(tenantId) === buildPromise) {
      inFlightSchemaBuilds.delete(tenantId)
    }
  }
}
