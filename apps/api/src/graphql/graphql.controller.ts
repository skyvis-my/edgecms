import { Elysia, t } from 'elysia'
import { GraphQLError, execute, parse, specifiedRules, validate, visit } from 'graphql'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import { logger } from '@/observability/logger'
import { validateRequestJwt } from '@/auth/jwt'
import { resolveActorSessionDetails } from '@/auth/rbac'
import { withTenantBindings } from '@/tenants/with-tenant-bindings'
import { validateD1Guards } from './d1-guard'
import { renderGraphiQLHtml } from './graphiql-playground'
import { buildDynamicGraphQLSchema, noIntrospectionRule } from './graphql-schema.builder'

/**
 * True when the request carries a verified session cookie or a valid bearer
 * access token. Used to gate the GraphiQL playground and introspection; the
 * public query delivery endpoint itself stays readable without auth.
 * (MAIN parity port.)
 */
async function isAuthenticatedRequest(request: Request, workerEnv: Env | undefined): Promise<boolean> {
  if (request.headers.get('authorization') && workerEnv) {
    const jwtValidation = await validateRequestJwt(request, {
      secret: workerEnv.JWT_HS256_SECRET,
      issuer: workerEnv.JWT_ISSUER,
      audience: workerEnv.JWT_AUDIENCE,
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
  workerEnv: Env | undefined
  db: Database
  tenantId: string
  queryString: string
  variableValues?: Record<string, unknown>
  operationName?: string
}) {
  const document = parse(options.queryString)
  const guardResult = validateD1Guards(document, { maxDepth: 3, maxComplexity: 50 })
  if (!guardResult.valid) {
    return {
      status: 400 as const,
      response: { errors: [{ message: guardResult.error }] },
    }
  }

  // Introspection is auth-gated: anonymous clients cannot enumerate the schema.
  let allowIntrospection = true
  if (documentUsesIntrospection(document)) {
    allowIntrospection = await isAuthenticatedRequest(options.request, options.workerEnv)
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
    // The caller's own db (possibly session-bound) travels per-execution, so
    // a cached schema built from a plain handle stays reusable here.
    contextValue: { db: options.db },
  })

  return {
    status: 200 as const,
    response: result,
  }
}

/** Payload ceilings mirroring MAIN graphql.controller (schema-level bounds). */
export const GRAPHQL_MAX_QUERY_BYTES = 32 * 1024
export const GRAPHQL_MAX_VARIABLES_BYTES = 16 * 1024
export const GRAPHQL_MAX_OPERATION_NAME_BYTES = 256

export const graphqlController = new Elysia({ prefix: '/api/graphql' })
  .use(withTenantBindings)
  .get('/', {
    query: t.Object({
      query: t.Optional(t.String({ maxLength: GRAPHQL_MAX_QUERY_BYTES })),
      variables: t.Optional(t.String({ maxLength: GRAPHQL_MAX_VARIABLES_BYTES })),
      operationName: t.Optional(t.String({ maxLength: GRAPHQL_MAX_OPERATION_NAME_BYTES })),
    }),
  }, async ({ request, query, set, db, tenantCtx, workerEnv }) => {
    const acceptHeader = request.headers.get('accept') || ''
    const queryString = query.query

    const url = new URL(request.url)
    const endpoint = url.pathname

    if (!queryString && acceptHeader.includes('application/json') && !acceptHeader.includes('text/html')) {
      set.status = 400
      return {
        errors: [{ message: 'Missing "query" parameter in GET request.' }],
      }
    }

    if (!queryString || acceptHeader.includes('text/html')) {
      // The playground is an admin tool: require authentication so anonymous
      // callers cannot load the interactive schema browser (MAIN parity).
      if (!(await isAuthenticatedRequest(request, workerEnv))) {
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
        workerEnv,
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
      if (err instanceof GraphQLError) {
        set.status = 400
        return { errors: [{ message: err.message }] }
      }
      logger.error('graphql_request_failed', {
        error: err instanceof Error ? err.message : String(err),
      })
      set.status = 500
      return {
        errors: [{ message: 'Internal server error.' }],
      }
    }
  })

  .post('/', {
    body: t.Object({
      query: t.String({ maxLength: GRAPHQL_MAX_QUERY_BYTES }),
      variables: t.Optional(t.Record(t.String(), t.Unknown(), { properties: {} })),
      operationName: t.Optional(t.String({ maxLength: GRAPHQL_MAX_OPERATION_NAME_BYTES })),
      extensions: t.Optional(t.Record(t.String(), t.Unknown(), { properties: {} })),
    }, { additionalProperties: false } ),
  }, async ({ request, body, set, db, tenantCtx, workerEnv }) => {
    const tenantId = tenantCtx?.tenant.id || 'global'

    if (!body.query || typeof body.query !== 'string') {
      set.status = 400
      return {
        errors: [{ message: 'Missing or invalid "query" field in request body.' }],
      }
    }

    if (body.variables) {
      // Content-Length tiers: avoid stringifying oversized variables just to
      // measure them (mirrors MAIN graphql.controller). The x6 allowance
      // converts the UTF-16-unit schema ceilings to worst-case raw JSON
      // bytes (\uXXXX escape = 6 bytes per unit); x4 covered raw UTF-8
      // only and still false-rejected fully-escaped near-cap queries.
      const declaredLength = Number(request.headers.get('content-length') ?? NaN)
      const maxOtherFields =
        (GRAPHQL_MAX_QUERY_BYTES + GRAPHQL_MAX_OPERATION_NAME_BYTES) * 6 + 1024
      const definitelyTooLarge =
        Number.isFinite(declaredLength) &&
        declaredLength > GRAPHQL_MAX_VARIABLES_BYTES + maxOtherFields
      const definitelyOk =
        Number.isFinite(declaredLength) && declaredLength <= GRAPHQL_MAX_VARIABLES_BYTES
      const serializedVariables =
        definitelyTooLarge || definitelyOk ? null : JSON.stringify(body.variables)
      if (
        definitelyTooLarge ||
        (serializedVariables !== null &&
          serializedVariables.length > GRAPHQL_MAX_VARIABLES_BYTES)
      ) {
        set.status = 400
        logger.warn('graphql_request_rejected', {
          reason: 'variables_too_large',
          length: serializedVariables !== null ? serializedVariables.length : declaredLength,
        })
        return {
          errors: [{ message: 'Variables payload exceeds the maximum allowed size.' }],
        }
      }
    }

    try {
      const res = await executeGraphQLQuery({
        request,
        workerEnv,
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
      if (err instanceof GraphQLError) {
        set.status = 400
        return { errors: [{ message: err.message }] }
      }
      logger.error('graphql_request_failed', {
        error: err instanceof Error ? err.message : String(err),
      })
      set.status = 500
      return {
        errors: [{ message: 'Internal server error.' }],
      }
    }
  })
