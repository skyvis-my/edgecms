import { env } from 'cloudflare:workers'
import { Elysia, ValidationError, t } from 'elysia'
import { GraphQLError, execute, parse, specifiedRules, validate, visit } from 'graphql'
import { parseAccessClaims, validateRequestJwt } from '@/auth/jwt'
import { resolveActorSessionDetails } from '@/auth/rbac'
import {
  hasSuperAdminRole,
  isSuperAdminEmail,
  parseSuperAdminEmails,
} from '@/auth/super-admin'
import { resolveRequestMembershipRole } from '@/tenants/tenant-context'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import { logger } from '@/observability/logger'
import { withTenantBindings } from '@/tenants/with-tenant-bindings'
import { validateD1Guards } from './d1-guard'
import { renderGraphiQLHtml } from './graphiql-playground'
import { buildDynamicGraphQLSchema, noIntrospectionRule } from './graphql-schema.builder'

/**
 * Hard payload ceilings enforced by Elysia schema validation so oversized
 * input is rejected before `parse()`/`JSON.parse()` in the handlers can see
 * it. Elysia's `maxLength` counts UTF-16 code units, so a query of
 * GRAPHQL_MAX_QUERY_BYTES units can be at most 4 bytes per unit ≈ 128 KiB of
 * UTF-8 — trivial for the graphql-js tokenizer, while the longest legitimate
 * query shipped in this repo is ~240 chars (the GraphiQL default query) and
 * the largest test fixture is ~370 chars. 32 KiB is >80x headroom for real
 * callers yet keeps anonymous `parse()` cost strictly bounded.
 */
export const GRAPHQL_MAX_QUERY_BYTES = 32 * 1024
/** Bounds GET `variables` (raw JSON string) and POST `variables` (serialized). */
export const GRAPHQL_MAX_VARIABLES_BYTES = 16 * 1024
/** Operation names are developer-written identifiers; 256 is generous. */
export const GRAPHQL_MAX_OPERATION_NAME_BYTES = 256

type IntrospectionTenantCtx = Parameters<typeof resolveRequestMembershipRole>[3]

const INTROSPECTION_EDITOR_ROLES = ['editor', 'admin', 'owner'] as const

function isEditorRole(role: string | undefined): boolean {
  return !!role && (INTROSPECTION_EDITOR_ROLES as readonly string[]).includes(role)
}

/**
 * Tenant-bound gate for GraphQL introspection and the playground.
 *
 * Any-authenticated is not enough: a token minted for tenant A must not
 * introspect tenant B's schema. Allowed callers:
 *   - super-admins (role or verified-email grant, any mount);
 *   - on a tenant mount: editor+ MEMBERSHIP role in that tenant
 *     (resolved fresh, or from a bearer token bound to that tenant —
 *     a bearer token for a different tenant is denied outright);
 *   - on the global mount: editor+ global role.
 * Public query delivery itself stays readable without auth; only
 * schema enumeration and the credentialed playground are gated.
 */
export async function canAccessGraphQLIntrospection(
  request: Request,
  db: Database,
  tenantId: string,
  tenantCtx?: IntrospectionTenantCtx
): Promise<boolean> {
  const typedEnv = env as Env
  let actorId: string | undefined
  let globalRole: string | undefined
  let tokenTenantId: string | undefined
  let tokenTenantRole: string | undefined
  let isSuperAdmin = false

  if (request.headers.get('authorization')) {
    const jwtValidation = await validateRequestJwt(request, {
      secret: typedEnv.JWT_HS256_SECRET,
      issuer: typedEnv.JWT_ISSUER,
      audience: typedEnv.JWT_AUDIENCE,
      required: false,
    })
    if (jwtValidation.valid && jwtValidation.payload) {
      const claims = parseAccessClaims(jwtValidation.payload)
      actorId = claims?.sub
      globalRole = claims?.role
      tokenTenantId = claims?.tid
      tokenTenantRole = claims?.trl
      isSuperAdmin = claims?.sa === 1 || hasSuperAdminRole(globalRole)
    }
  }

  if (!actorId) {
    try {
      const actor = await resolveActorSessionDetails(request)
      actorId = actor.actorId
      globalRole = actor.actorRole
      isSuperAdmin =
        hasSuperAdminRole(actor.actorUserRoleRaw) ||
        hasSuperAdminRole(actor.actorSessionRoleRaw) ||
        isSuperAdminEmail(
          { email: actor.actorEmail, emailVerified: actor.actorEmailVerified === true },
          parseSuperAdminEmails(typedEnv.SUPER_ADMIN_EMAILS)
        )
    } catch {
      // Session backend unavailable/misconfigured: treat as anonymous.
    }
  }

  if (!actorId) return false
  if (isSuperAdmin) return true

  if (tenantId === 'global') {
    return hasSuperAdminRole(globalRole) || isEditorRole(globalRole)
  }

  // Tenant mount: a bearer token bound to another tenant never qualifies.
  if (tokenTenantId && tokenTenantId !== tenantId) return false

  const membershipRole = tenantCtx
    ? await resolveRequestMembershipRole(db, request, actorId, tenantCtx)
    : undefined
  const effectiveTenantRole =
    membershipRole ?? (tokenTenantId === tenantId ? tokenTenantRole : undefined)
  return isEditorRole(effectiveTenantRole)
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
  tenantCtx?: IntrospectionTenantCtx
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

  // Introspection is tenant-bound: unauthorized clients cannot enumerate
  // another tenant's schema (see canAccessGraphQLIntrospection).
  let allowIntrospection = true
  if (documentUsesIntrospection(document)) {
    allowIntrospection = await canAccessGraphQLIntrospection(
      options.request,
      options.db,
      options.tenantId,
      options.tenantCtx
    )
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

export const graphqlController = new Elysia({ prefix: '/api/graphql' })
  .use(withTenantBindings)
  /**
   * MUST be registered before the route definitions below: in Elysia
   * 2.0.0-beta.30 an instance-level `onError` declared after the routes never
   * fires for them, and the unhandled default ValidationError response echoes
   * the rejected payload back to the caller (`found: { ... }`). This handler
   * turns validation failures into a GraphQL-shaped 400 without leaking the
   * payload, and sanitizes any other error reaching the lifecycle.
   */
  .onError(({ error, request, set }) => {
    if (error instanceof ValidationError) {
      set.status = 400
      // Length only: the rejected string is attacker-controlled, potentially
      // megabytes, and may contain newlines that break single-line JSON logs.
      const declaredLength = Number(request.headers.get('content-length'))
      logger.warn('graphql_request_rejected', {
        reason: 'payload_validation',
        urlLength: request.url.length,
        contentLength: Number.isFinite(declaredLength) ? declaredLength : undefined,
      })
      return {
        errors: [
          {
            message:
              'Invalid GraphQL request: query, variables, or operationName is missing, malformed, or exceeds the maximum allowed size.',
          },
        ],
      }
    }
    const errorStatus =
      typeof error === 'object' && error !== null && 'status' in error
        ? (error as { status: unknown }).status
        : undefined
    const status = typeof errorStatus === 'number' ? errorStatus : 500
    set.status = status
    logger.error('graphql_request_failed', {
      stage: 'lifecycle',
      status,
      name: error instanceof Error ? error.name : 'unknown',
      message:
        (error instanceof Error ? error.message : String(error)).slice(0, 256),
    })
    return {
      errors: [
        { message: status >= 500 ? 'Internal server error.' : 'Invalid GraphQL request.' },
      ],
    }
  })
  /**
   * GET /api/graphql — GraphiQL interactive playground or query execution.
   * `query` stays optional so the playground render path is unaffected by the
   * size bounds; the bounds only reject oversize values before parse() runs.
   */
  .get('/', {
    query: t.Object({
      query: t.Optional(t.String({ maxLength: GRAPHQL_MAX_QUERY_BYTES })),
      variables: t.Optional(t.String({ maxLength: GRAPHQL_MAX_VARIABLES_BYTES })),
      operationName: t.Optional(t.String({ maxLength: GRAPHQL_MAX_OPERATION_NAME_BYTES })),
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
    // The playground is an admin tool: require tenant-bound editor+
    // access (see canAccessGraphQLIntrospection) so anonymous or
    // cross-tenant callers cannot probe the API interactively. Public
    // query delivery (GET with ?query= / POST) below remains open.
    if (!queryString || acceptHeader.includes('text/html')) {
      if (
        !(await canAccessGraphQLIntrospection(
          request,
          db,
          tenantCtx?.tenant.id || 'global',
          tenantCtx
        ))
      ) {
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
        tenantCtx,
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
   * Schema-level size bounds reject oversized payloads in validation, before
   * `parse()` tokenizes them (see GRAPHQL_MAX_* constants).
   */
  .post('/', {
    body: t.Object({
      query: t.String({ maxLength: GRAPHQL_MAX_QUERY_BYTES }),
      variables: t.Optional(t.Record(t.String(), t.Unknown(), { properties: {} })),
      operationName: t.Optional(t.String({ maxLength: GRAPHQL_MAX_OPERATION_NAME_BYTES })),
      extensions: t.Optional(t.Record(t.String(), t.Unknown(), { properties: {} })),
    }, { additionalProperties: false } ),
  }, async ({ request, body, set, db, tenantCtx }) => {
    const tenantId = tenantCtx?.tenant.id || 'global'

    if (!body.query || typeof body.query !== 'string') {
      set.status = 400
      return {
        errors: [{ message: 'Missing or invalid "query" field in request body.' }],
      }
    }

    // `variables` arrives as a parsed record, so no string maxLength applies;
    // bound its serialized size before it reaches the guard/execution path.
    // Only the length is logged — never the values.
    if (body.variables) {
      // Content-Length tiers avoid stringifying an oversized variables
      // object just to measure it: a body within the variables cap cannot
      // contain oversized variables, and a body beyond cap + the
      // schema-bounded query/operationName ceilings must. Only the middle
      // band pays for the exact serialized check. The ceilings count UTF-16
      // units (Elysia maxLength) while Content-Length counts raw bytes: one
      // unit costs up to 6 raw bytes in JSON (a \uXXXX escape; a surrogate
      // pair escape is 12 bytes for 2 units), so the allowance scales by 6
      // or a valid near-cap multibyte/escaped query plus tiny variables is
      // falsely rejected (W4-18R P3).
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
          length:
            serializedVariables !== null ? serializedVariables.length : declaredLength,
        })
        return {
          errors: [{ message: 'Variables payload exceeds the maximum allowed size.' }],
        }
      }
    }

    try {
      const res = await executeGraphQLQuery({
        request,
        db,
        tenantId,
        tenantCtx,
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
