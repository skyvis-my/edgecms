import {
  GraphQLBoolean,
  GraphQLFloat,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLScalarType,
  GraphQLSchema,
  GraphQLString,
  GraphQLError,
  Kind,
  type ASTVisitor,
  type GraphQLFieldConfig,
  type ValidationContext,
  type ValueNode,
} from 'graphql'
import { eq } from 'drizzle-orm'
import { collectionsRepository } from '@/collections/collections.repository'
import type { Database } from '@/database/db'
import { entries } from '@/database/schema'
import { entriesRepository } from '@/entries/entries.repository'
import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'
import { buildLocaleFieldIndex, flattenLocaleFields } from '@/shared/locale'
import { API_VERSION } from '@/version'

/**
 * Custom GraphQLJSON scalar supporting arbitrary JSON objects/values.
 */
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

/**
 * Sanitizes a string into a valid GraphQL type name (PascalCase).
 */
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

/**
 * Sanitizes a string into a valid GraphQL field name (camelCase).
 */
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

// In-memory cache for dynamic GraphQL schemas
const schemaCache = new Map<string, { schema: GraphQLSchema; cachedAt: number }>()
const SCHEMA_CACHE_TTL_MS = 60_000

/**
 * Lane μ2 Defect 2b: the row ceiling `collectionsRepository.findAll` applies
 * (`.limit(100)`, collections.repository.ts). Exported so tests and callers can state the
 * capacity decision instead of re-hardcoding it. This is NOT raised here — raising it is a
 * capacity decision, not a bug fix; what was wrong is that hitting it was invisible.
 */
export const GRAPHQL_COLLECTION_SCAN_LIMIT = 100

/**
 * True only for a Drizzle handle built over `d1.withSession(bookmark)`, i.e. one carrying
 * request-scoped read-your-writes state (`createDb`, database/db.ts:23-29, fed by the
 * x-d1-session / x-session-bookmark headers in with-tenant-bindings.ts:87-98).
 *
 * Detection is structural, not by a marker field, because this lane must not edit
 * `database/db.ts`. Verified against the installed `@cloudflare/workers-types` and the
 * drizzle D1 driver (which stores the driven binding unchanged as `session.client` /
 * `$client`): the PLAIN `D1Database` binding declares `withSession()`, and `withSession()`
 * returns a `D1DatabaseSession` surface exposing `getBookmark()` and NO `withSession`. So a
 * session-bound handle's client has `getBookmark`; a plain handle's client has `withSession`.
 * (Earlier revisions inverted this — the test fakes encoded the false premise and pinned it.)
 *
 * Anything unrecognisable is treated as UNSAFE (never cached): losing 60s of schema reuse is
 * cheap, handing one request's session to another is not.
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
 * cached object. Callers that execute without a context keep closure
 * semantics (plain-built schemas only, since session-bound builds are never
 * stored).
 */
export type GraphQLExecutionContext = { db?: Database }

function executionDb(context: unknown, fallback: Database): Database {
  const fromContext = (context as GraphQLExecutionContext | null | undefined)?.db
  return fromContext ?? fallback
}

export function clearGraphQLSchemaCache(tenantId?: string): void {
  if (tenantId) {
    schemaCache.delete(tenantId)
  } else {
    schemaCache.clear()
  }
}

/**
 * Validation rule that rejects introspection fields (__schema / __type).
 * Applied for anonymous requests so the public delivery endpoint cannot be
 * used to enumerate the schema; authenticated clients keep introspection.
 */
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

/**
 * Dynamically builds a GraphQL schema from collection definitions in D1.
 *
 * Caching rule (lane μ2 Defect 2a): an executable schema closes over the `db` handle it was
 * built with — every entry resolver calls `entriesRepository.findVisibleByCollection(db, …)`.
 * Because that handle may be session-bound, a cached schema would serve one request's
 * read-your-writes session to other requests on the same isolate for up to SCHEMA_CACHE_TTL_MS.
 * A session-bound build is therefore executed but NEVER stored; only session-free handles
 * (the plain binding path) populate the cache. Entry resolvers additionally read the
 * caller's db from the execution context (GraphQLExecutionContext) when present, so a
 * session-bound request reuses the plain-built cached schema instead of rebuilding it
 * per request.
 */
export async function buildDynamicGraphQLSchema(
  db: Database,
  tenantId = 'global'
): Promise<GraphQLSchema> {
  const sessionBound = isSessionBoundDb(db)

  const cached = schemaCache.get(tenantId)
  if (cached && Date.now() - cached.cachedAt < SCHEMA_CACHE_TTL_MS) {
    // Cached schemas are only ever built from session-free handles (the store
    // rule below), and resolvers take the caller's db from the execution
    // context — so a session-bound request may reuse the cached schema and
    // still read through its own session. Nothing request-scoped is captured.
    return cached.schema
  }

  const collections = await collectionsRepository.findAll(db, tenantId)

  // Lane μ2 Defect 2b: findAll caps at GRAPHQL_COLLECTION_SCAN_LIMIT rows and returns them
  // without signalling that it stopped, so a tenant's 101st collection silently gets no
  // GraphQL field — and used to have that truncated shape cached for 60s. A full page is the
  // ambiguous case ("exactly N" vs "N of many"). The repository exposes no limit+offset form
  // and this lane must not edit it, so a same-shape re-read cannot distinguish the two; it is
  // therefore NOT done here (it would cost a query per request for every capped tenant and
  // still be inconclusive). Instead the boundary is reported as *possible* truncation, which is
  // honest and observable, and the exact count becomes a follow-up on the repository. Capacity
  // itself is left unchanged: raising it is a sizing call, not a bug fix.
  if (collections.length >= GRAPHQL_COLLECTION_SCAN_LIMIT) {
    incrementMetric('graphql_schema_collections_truncated_total', {})
    logger.warn('graphql_schema_collections_truncated', {
      tenantScope: tenantId,
      returned: collections.length,
      limit: GRAPHQL_COLLECTION_SCAN_LIMIT,
      // Ambiguity stated rather than resolved by assumption: exactly `limit` rows may mean the
      // tenant has precisely that many, but nothing downstream can tell, and the schema built
      // from it omits any collection past the cap.
      possibleTruncation: true,
      reason: 'collection list filled the repository scan limit; later collections, if any, have no GraphQL field',
    })
  }

  const queryFields: Record<string, GraphQLFieldConfig<unknown, unknown>> = {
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
    const typeName = toGraphQLTypeName(col.slug)

    // Build fields map for entry type
    const entryFields: Record<string, GraphQLFieldConfig<unknown, unknown>> = {
      id: { type: new GraphQLNonNull(GraphQLString) },
      slug: { type: GraphQLString },
      status: { type: GraphQLString },
      locale: { type: GraphQLString },
      version: { type: GraphQLInt },
      createdAt: { type: GraphQLString },
      updatedAt: { type: GraphQLString },
      data: { type: GraphQLJSON },
    }

    // Add explicit schema fields
    if (Array.isArray(col.fields)) {
      for (const field of col.fields) {
        const fieldKey = toGraphQLFieldName(field.name)
        if (entryFields[fieldKey]) continue

        entryFields[fieldKey] = {
          type: mapFieldTypeToGraphQL(field.type),
          resolve: (root: unknown) => {
            const r = root as Record<string, unknown> | null | undefined
            if (r?.data && typeof r.data === 'object' && field.name in (r.data as object)) {
              return (r.data as Record<string, unknown>)[field.name]
            }
            return r?.[field.name] ?? null
          },
        }
      }
    }

    const EntryType = new GraphQLObjectType({
      name: typeName,
      fields: () => entryFields,
    })

    function assignUniqueQueryField(
      preferredName: string,
      fieldConfig: GraphQLFieldConfig<unknown, unknown>
    ) {
      let name = preferredName
      let counter = 1
      while (name in queryFields) {
        name = `${preferredName}_${counter++}`
      }
      queryFields[name] = fieldConfig
    }

    if (col.singleton) {
      // Singleton query: siteSettings(locale: String)
      assignUniqueQueryField(toGraphQLFieldName(col.slug), {
        type: EntryType,
        args: {
          locale: { type: GraphQLString },
        },
        resolve: async (
          _: unknown,
          args: { locale?: string },
          context?: unknown
        ) => {
          const { rows } = await entriesRepository.findVisibleByCollection(
            executionDb(context, db),
            {
            collectionId: col.id,
            page: 1,
            perPage: 1,
            skipCount: true,
          })
          const entry = rows[0]
          if (!entry) return null

          const locale = args.locale || col.defaultLocale || 'en'
          const localizedData = flattenLocaleFields(entry.data, col.fields, locale, col.defaultLocale)

          return {
            ...entry,
            locale,
            data: localizedData,
          }
        },
      })
    } else {
      const baseName = toGraphQLFieldName(col.slug)
      const pluralFieldName = baseName.endsWith('s') ? baseName : `${baseName}s`
      let singularFieldName =
        baseName.endsWith('s') && baseName.length > 1 ? baseName.slice(0, -1) : baseName
      if (singularFieldName === pluralFieldName) {
        singularFieldName = `${baseName}Item`
      }

      // List query: posts(locale: String, page: Int, perPage: Int)
      // No `sort` argument: the resolver below calls findVisibleByCollection
      // without an orderByClause, so an advertised sort would be accepted and
      // silently discarded. Re-add it wired to the REST field whitelist, not as a
      // second ordering rule.
      assignUniqueQueryField(pluralFieldName, {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(EntryType))),
        args: {
          locale: { type: GraphQLString },
          page: { type: GraphQLInt },
          perPage: { type: GraphQLInt },
        },
        resolve: async (
          _: unknown,
          args: { locale?: string; page?: number; perPage?: number },
          context?: unknown
        ) => {
          const locale = args.locale || col.defaultLocale || 'en'
          const { rows: visibleEntries } = await entriesRepository.findVisibleByCollection(
            executionDb(context, db),
            {
            collectionId: col.id,
            page: args.page || 1,
            perPage: args.perPage || 20,
            skipCount: true,
          })

          const localeFieldIndex = buildLocaleFieldIndex(col.fields)
          return visibleEntries.map((entry) => ({
            ...entry,
            locale,
            data: flattenLocaleFields(entry.data, col.fields, locale, col.defaultLocale, localeFieldIndex),
          }))
        },
      })

      // Single item query: post(id: String, slug: String, locale: String)
      assignUniqueQueryField(singularFieldName, {
        type: EntryType,
        args: {
          id: { type: GraphQLString },
          slug: { type: GraphQLString },
          locale: { type: GraphQLString },
        },
        resolve: async (
          _: unknown,
          args: { id?: string; slug?: string; locale?: string },
          context?: unknown
        ) => {
          let entry: Awaited<ReturnType<typeof entriesRepository.findById>> = undefined
          const identityCondition = args.id
            ? eq(entries.id, args.id)
            : args.slug
              ? eq(entries.slug, args.slug)
              : undefined

          if (identityCondition) {
            // The window predicate and the identity predicate are ANDed by the
            // repository, so an out-of-window row cannot be read back through
            // either lookup shape.
            const { rows } = await entriesRepository.findVisibleByCollection(
              executionDb(context, db),
              {
                collectionId: col.id,
                page: 1,
                perPage: 1,
                skipCount: true,
                extraConditions: [identityCondition],
              }
            )
            entry = rows[0]
          }

          if (!entry) return null

          const locale = args.locale || col.defaultLocale || 'en'
          const localizedData = flattenLocaleFields(entry.data, col.fields, locale, col.defaultLocale)

          return {
            ...entry,
            locale,
            data: localizedData,
          }
        },
      })
    }
  }

  const schema = new GraphQLSchema({
    query: new GraphQLObjectType({
      name: 'Query',
      fields: queryFields,
    }),
  })

  // Do not cache a schema whose resolvers hold a request-scoped session handle (Defect 2a),
  // and do not let a truncated collection list be replayed from cache as if it were complete.
  if (sessionBound) {
    incrementMetric('graphql_schema_cache_skipped_total', { reason: 'session_bound_db' })
  } else {
    schemaCache.set(tenantId, { schema, cachedAt: Date.now() })
  }
  return schema
}
