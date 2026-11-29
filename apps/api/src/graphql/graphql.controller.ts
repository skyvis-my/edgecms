import { env } from 'cloudflare:workers'
import { Elysia, t } from 'elysia'
import { GraphQLError, execute, parse, specifiedRules, validate, visit } from 'graphql'
import { validateRequestJwt } from '@/auth/jwt'
import { resolveActorSessionDetails } from '@/auth/rbac'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import { logger } from '@/observability/logger'
import { withTenantBindings } from '@/tenants/with-tenant-bindings'
import { validateD1Guards } from './d1-guard'
import { renderGraphiQLHtml } from './graphiql-playground'
import { buildDynamicGraphQLSchema, noIntrospectionRule } from './graphql-schema.builder'

/**
 * True when the request carries a verified session cookie or a valid bearer
 * access token. Used to gate the GraphiQL playground and introspection; the
 * public query delivery endpoint itself stays readable without auth.
 */
async function isAuthenticatedRequest(request: Request): Promise<boolean> {
  const typedEnv = env as Env
  if (request.headers.get('authorization')) {
    const jwtValidation = await validateRequestJwt(request, {
      secret: typedEnv.JWT_HS256_SECRET,
      issuer: typedEnv.JWT_ISSUER,
      audience: typedEnv.JWT_AUDIENCE,
      required: false,
    })
    if (jwtValidation.valid && jwtValidation.payload) {
      return true
    }
  }
  try {
    const actor = await resolveActorSessionDetails(request)
    if (actor.actorId) return true
  } catch {
    // Session backend unavailable/misconfigured: treat as anonymous.
  }
  return false
}

function documentUsesIntrospection(document: ReturnType<typeof parse>): boolean {
  let usesIntrospection = false
  visit(document, {
    Field(node) {
      if (node.name.value === '__schema' || node.name.value === '__type') {
        usesIntrospection = true
      }
    },
  })
  return usesIntrospection
}

async function executeGraphQLQuery(options: {
  request: Request
  db: Database
  tenantId: string
  queryString: string
  variableValues?: Record<string, unknown>
  operationName?: string
}) {
  const document = parse(options.queryString)
  const guardResult = validateD1Guards(document, {
    maxDepth: 3,
    maxComplexity: 50,
    variableValues: options.variableValues,
  })
  if (!guardResult.valid) {
    return {
      status: 400 as const,
      response: { errors: [{ message: guardResult.error }] },
    }
  }

  // Introspection is auth-gated: anonymous clients cannot enumerate the schema.
  let allowIntrospection = true
  if (documentUsesIntrospection(document)) {
    allowIntrospection = await isAuthenticatedRequest(options.request)
    if (!allowIntrospection) {
      return {
        status: 401 as const,
        response: { errors: [{ message: 'Authentication required for GraphQL introspection.' }] },
      }
    }
  }

  const schema = await buildDynamicGraphQLSchema(options.db, options.tenantId)
  const validationErrors = validate(
    schema,
    document,
    allowIntrospection ? specifiedRules : [...specifiedRules, noIntrospectionRule]
  )
  if (validationErrors.length > 0) {
    return {
      status: 400 as const,
      response: { errors: validationErrors.map((err) => ({ message: err.message })) },
    }
  }

  const result = await execute({
    schema,
    document,
    variableValues: options.variableValues,
    operationName: options.operationName,
  })

  return {
    status: 200 as const,
    response: result,
  }
}

export const graphqlController = new Elysia({ prefix: '/api/graphql' })
  .use(withTenantBindings)
  /**
   * GET /api/graphql — GraphiQL interactive playground or query execution.
   */
  .get('/', {
    query: t.Object({
      query: t.Optional(t.String()),
      variables: t.Optional(t.String()),
      operationName: t.Optional(t.String()),
    }),
  }, async ({ request, query, set, db, tenantCtx }) => {
    const acceptHeader = request.headers.get('accept') || ''
    const queryString = query.query

    // Resolve endpoint URL for GraphiQL
    const url = new URL(request.url)
    const endpoint = url.pathname

    // If client explicitly requests application/json without a query string, return 400
    if (!queryString && acceptHeader.includes('application/json') && !acceptHeader.includes('text/html')) {
      set.status = 400
      return {
        errors: [{ message: 'Missing "query" parameter in GET request.' }],
      }
    }

    // If text/html requested or no query given, render GraphiQL HTML.
    // The playground is an admin tool: require authentication so anonymous
    // visitors cannot probe the API interactively. Public query delivery
    // (GET with ?query= / POST) below remains unauthenticated.
    if (!queryString || acceptHeader.includes('text/html')) {
      if (!(await isAuthenticatedRequest(request))) {
        set.status = 401
        return {
          errors: [{ message: 'Authentication required to access the GraphiQL playground.' }],
        }
      }
      set.headers['Content-Type'] = 'text/html; charset=utf-8'
      return renderGraphiQLHtml({
        endpoint,
        title: `EdgeCMS GraphiQL — ${endpoint}`,
      })
    }

    // Execute GET query
    const tenantId = tenantCtx?.tenant.id || 'global'

    try {
      let variableValues: Record<string, unknown> | undefined
      if (query.variables) {
        try {
          variableValues = JSON.parse(query.variables)
        } catch {
          set.status = 400
          return { errors: [{ message: 'Invalid variables JSON' }] }
        }
      }

      const res = await executeGraphQLQuery({
        request,
        db,
        tenantId,
        queryString,
        variableValues,
        operationName: query.operationName,
      })
      if (res.status !== 200) {
        set.status = res.status
      }
      return res.response
    } catch (err) {
      set.status = 400
      if (err instanceof GraphQLError) {
        return { errors: [{ message: err.message }] }
      }
      // Structured, redacted single-line JSON log (never raw console.* with
      // multi-argument error objects that Logpush cannot parse).
      logger.error('graphql_request_failed', {
        error: err instanceof Error ? err : { message: String(err) },
      })
      return { errors: [{ message: 'Invalid GraphQL request.' }] }
    }
  })

  /**
   * POST /api/graphql — Execute GraphQL queries with D1 guard enforcement.
   */
  .post('/', {
    body: t.Object({
      query: t.String(),
      variables: t.Optional(t.Record(t.String(), t.Unknown(), { properties: {} })),
      operationName: t.Optional(t.String()),
    }),
  }, async ({ request, body, set, db, tenantCtx }) => {
    const tenantId = tenantCtx?.tenant.id || 'global'

    if (!body.query || typeof body.query !== 'string') {
      set.status = 400
      return {
        errors: [{ message: 'Missing or invalid "query" field in request body.' }],
      }
    }

    try {
      const res = await executeGraphQLQuery({
        request,
        db,
        tenantId,
        queryString: body.query,
        variableValues: body.variables as Record<string, unknown> | undefined,
        operationName: body.operationName,
      })
      if (res.status !== 200) {
        set.status = res.status
      }
      return res.response
    } catch (err) {
      set.status = 400
      if (err instanceof GraphQLError) {
        return { errors: [{ message: err.message }] }
      }
      // Structured, redacted single-line JSON log (never raw console.* with
      // multi-argument error objects that Logpush cannot parse).
      logger.error('graphql_request_failed', {
        error: err instanceof Error ? err : { message: String(err) },
      })
      return { errors: [{ message: 'Invalid GraphQL request.' }] }
    }
  })
