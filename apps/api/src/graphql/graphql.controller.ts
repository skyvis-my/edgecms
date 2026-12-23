import { Elysia, ValidationError, t } from 'elysia'
import { GraphQLError, execute, parse, specifiedRules, validate, visit } from 'graphql'
import type { DocumentNode, FragmentDefinitionNode, SelectionSetNode } from 'graphql'
import { collectionsRepository } from '@/collections/collections.repository'
import { handleX402Gate, isMonetizedRequest } from '@/public/x402.middleware'
import type { Database } from '@/database/db'
import type { Env } from '@/env'
import { logger } from '@/observability/logger'
import { parseAccessClaims, validateRequestJwt } from '@/auth/jwt'
import {
  hasSuperAdminRole,
  isSuperAdminEmail,
  parseSuperAdminEmails,
} from '@/auth/super-admin'
import { resolveRequestMembershipRole } from '@/tenants/tenant-context'
import { resolveActorSessionDetails, resolveFreshGlobalRole } from '@/auth/rbac'
import { withTenantBindings } from '@/tenants/with-tenant-bindings'
import { validateD1Guards } from './d1-guard'
import { renderGraphiQLHtml } from './graphiql-playground'
import {
  PUBLIC_POPULATE_MAX_RELATION_ROWS,
  PUBLIC_POPULATE_MAX_RELATION_STATEMENTS,
  newPopulateBudget,
} from '@/relations/relations.resolver'
import { buildDynamicGraphQLSchema, noIntrospectionRule, toGraphQLFieldName } from './graphql-schema.builder'

type IntrospectionTenantCtx = Parameters<typeof resolveRequestMembershipRole>[3]

const INTROSPECTION_EDITOR_ROLES = ['editor', 'admin', 'owner'] as const

function isEditorRole(role: string | undefined): boolean {
  return !!role && (INTROSPECTION_EDITOR_ROLES as readonly string[]).includes(role)
}

/**
 * Tenant-bound gate for GraphQL introspection and the playground (MAIN
 * parity). Any-authenticated is not enough: a token minted for tenant A
 * must not introspect tenant B's schema. Allowed: super-admins (role or
 * verified-email grant, any mount); on a tenant mount, editor+ membership
 * role in that tenant (fresh, or bearer token bound to that tenant —
 * cross-tenant bearer denied outright); on the global mount, editor+
 * global role. Public query delivery stays readable without auth.
 */
async function canAccessGraphQLIntrospection(
  request: Request,
  db: Database,
  tenantId: string,
  tenantCtx: IntrospectionTenantCtx,
  workerEnv: Env | undefined
): Promise<boolean> {
  let actorId: string | undefined
  let globalRole: string | undefined
  let tokenTenantId: string | undefined
  let tokenTenantRole: string | undefined
  let isSuperAdmin = false
  let isSuperAdminByEmail = false

  if (request.headers.get('authorization') && workerEnv) {
    const jwtValidation = await validateRequestJwt(request, {
      secret: workerEnv.JWT_HS256_SECRET,
      issuer: workerEnv.JWT_ISSUER,
      audience: workerEnv.JWT_AUDIENCE,
      required: false,
    })
    if (jwtValidation.valid && jwtValidation.payload) {
      const claims = parseAccessClaims(jwtValidation.payload)
      actorId = claims?.sub
      globalRole = claims?.role
      tokenTenantId = claims?.tid
      tokenTenantRole = claims?.trl
      isSuperAdminByEmail = isSuperAdminEmail(
        claims?.email,
        parseSuperAdminEmails(workerEnv?.SUPER_ADMIN_EMAILS),
        claims?.ev === 1
      )
      isSuperAdmin =
        claims?.sa === 1 || hasSuperAdminRole(globalRole) || isSuperAdminByEmail
    }
  }

  if (!actorId) {
    try {
      const actor = await resolveActorSessionDetails(request)
      actorId = actor.actorId
      globalRole = actor.actorRole
      isSuperAdminByEmail = isSuperAdminEmail(
        actor.actorEmail,
        parseSuperAdminEmails(workerEnv?.SUPER_ADMIN_EMAILS),
        actor.actorEmailVerified === true
      )
      isSuperAdmin =
        hasSuperAdminRole(actor.actorUserRoleRaw) ||
        hasSuperAdminRole(actor.actorSessionRoleRaw) ||
        isSuperAdminByEmail
    } catch {
      // Session backend unavailable/misconfigured: treat as anonymous.
    }
  }

  if (!actorId) return false

  // R16 P5: privileged claims on this api-security-exempt path (bearer
  // <=600s or cookie <=300s) are re-verified against fresh D1; the
  // verified-email grant stands. Failed/missing reads fail closed.
  if (isSuperAdmin || isEditorRole(globalRole)) {
    const freshRole = await resolveFreshGlobalRole(db, actorId)
    isSuperAdmin =
      isSuperAdminByEmail || (freshRole !== undefined && hasSuperAdminRole(freshRole))
    globalRole = freshRole ?? 'viewer'
  }
  if (isSuperAdmin) return true

  if (tenantId === 'global') {
    return hasSuperAdminRole(globalRole) || isEditorRole(globalRole)
  }

  // Tenant mount: a bearer token bound to another tenant never qualifies.
  if (tokenTenantId && tokenTenantId !== tenantId) return false

  // R16 P5: a PERFORMED membership lookup is authoritative — revoked
  // members and backend errors deny; the token role only substitutes when
  // no lookup could be performed (no tenant context).
  let effectiveTenantRole: string | undefined
  if (tenantCtx) {
    try {
      effectiveTenantRole = await resolveRequestMembershipRole(db, request, actorId, tenantCtx)
    } catch {
      return false
    }
  } else {
    effectiveTenantRole = tokenTenantId === tenantId ? tokenTenantRole : undefined
  }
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

function collectGraphQLRootFieldNames(doc: DocumentNode): string[] {
  const fragments = new Map<string, FragmentDefinitionNode>()
  for (const def of doc.definitions) {
    if (def.kind === 'FragmentDefinition') fragments.set(def.name.value, def)
  }
  const names: string[] = []
  const walk = (selSet: SelectionSetNode, seen: Set<string>): void => {
    for (const sel of selSet.selections) {
      if (sel.kind === 'Field') names.push(sel.name.value)
      else if (sel.kind === 'InlineFragment') walk(sel.selectionSet, seen)
      else if (sel.kind === 'FragmentSpread' && !seen.has(sel.name.value)) {
        seen.add(sel.name.value)
        const frag = fragments.get(sel.name.value)
        if (frag) walk(frag.selectionSet, seen)
      }
    }
  }
  for (const def of doc.definitions) {
    if (def.kind === 'OperationDefinition') walk(def.selectionSet, new Set())
  }
  return names
}

/**
 * R43 PE-215: x402 paywall parity — GraphQL must not serve premium
 * collections free when REST demands payment. Monetized when the
 * request opts in (x-402-require/paywall=true) or a root field targets
 * a premium-/paywall-/paid- collection's query field.
 */
async function gateGraphQLX402(input: {
  request: Request
  set: { status?: number | string; headers: Record<string, string | number | string[] | undefined> }
  db: Database
  tenantId: string
  document: DocumentNode
  workerEnv: Env | undefined
}): Promise<Response | null> {
  const rootFieldNames = collectGraphQLRootFieldNames(input.document)
  let matchedSlug: string | undefined
  if (!isMonetizedRequest(input.request)) {
    const collections = await collectionsRepository.findAll(input.db, input.tenantId).catch(() => [])
    for (const col of collections) {
      const slug = (col as { slug?: string }).slug
      if (
        !slug ||
        !(slug.startsWith('premium-') || slug.startsWith('paywall-') || slug.startsWith('paid-'))
      ) {
        continue
      }
      const base = toGraphQLFieldName(slug)
      const candidates = new Set([
        base,
        base.endsWith('s') ? base : `${base}s`,
        base.endsWith('s') && base.length > 1 ? base.slice(0, -1) : base,
      ])
      if (rootFieldNames.some((name) => candidates.has(name))) {
        matchedSlug = slug
        break
      }
    }
    if (!matchedSlug) return null
  }
  // R43 PE-215: resolveX402Secret parity (BETTER_AUTH_SECRET only; boot-asserted).
  const secret = input.workerEnv?.BETTER_AUTH_SECRET?.trim() || ''
  return handleX402Gate(
    { request: input.request, set: input.set },
    { secret, collectionSlug: matchedSlug }
  )
}

async function executeGraphQLQuery(options: {
  request: Request
  workerEnv: Env | undefined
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

  // Introspection is auth-gated: anonymous clients cannot enumerate the schema.
  let allowIntrospection = true
  if (documentUsesIntrospection(document)) {
    allowIntrospection = await canAccessGraphQLIntrospection(
      options.request,
      options.db,
      options.tenantId,
      options.tenantCtx,
      options.workerEnv
    )
    if (!allowIntrospection) {
      return {
        status: 401 as const,
        response: { errors: [{ message: 'Authentication required for GraphQL introspection.' }] },
      }
    }
  }

  // R43 PE-215: x402 paywall parity — after guards/introspection (which
  // must precede any D1 read), before schema build/execution.
  const x402ShimSet = {
    headers: {} as Record<string, string | number | string[] | undefined>,
  }
  const x402Gate = await gateGraphQLX402({
    request: options.request,
    set: x402ShimSet,
    db: options.db,
    tenantId: options.tenantId,
    document,
    workerEnv: options.workerEnv,
  })
  if (x402Gate) {
    return { status: 402 as const, response: x402Gate }
  }
  const x402Settled = x402ShimSet.headers['X-402-Settled'] === 'true'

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

  // R42 PE-138: one PUBLIC populate budget per execution, shared across
  // root fields via context; truncation surfaces in extensions (SAAS parity).
  const populateBudget = newPopulateBudget(
    PUBLIC_POPULATE_MAX_RELATION_STATEMENTS,
    PUBLIC_POPULATE_MAX_RELATION_ROWS
  )
  const result = await execute({
    schema,
    document,
    variableValues: options.variableValues,
    operationName: options.operationName,
    // The caller's own db (possibly session-bound) travels per-execution, so
    // a cached schema built from a plain handle stays reusable here.
    contextValue: { db: options.db, populateBudget },
  })
  if (populateBudget.truncated) {
    result.extensions = { ...(result.extensions ?? {}), populateTruncated: true }
  }

  return {
    status: 200 as const,
    response: result,
    x402Settled,
  }
}

/** Payload ceilings mirroring MAIN graphql.controller (schema-level bounds). */
export const GRAPHQL_MAX_QUERY_BYTES = 32 * 1024
export const GRAPHQL_MAX_VARIABLES_BYTES = 16 * 1024
export const GRAPHQL_MAX_OPERATION_NAME_BYTES = 256

export const graphqlController = new Elysia({ prefix: '/api/graphql' })
  .use(withTenantBindings)
  /**
   * MUST be registered before the route definitions below (MAIN parity):
   * unhandled ValidationError responses echo the rejected payload back to
   * the caller. Turn validation failures into a GraphQL-shaped 400 without
   * leaking the payload, and sanitize any other lifecycle error.
   */
  .onError(({ error, request, set }) => {
    if (error instanceof ValidationError) {
      set.status = 400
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
      if (
        !(await canAccessGraphQLIntrospection(
          request,
          db,
          tenantCtx?.tenant.id || 'global',
          tenantCtx,
          workerEnv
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
        tenantCtx,
        queryString,
        variableValues,
        operationName: query.operationName,
      })
      if (res.status !== 200) {
        set.status = res.status
      }
      // R41 PE-121: cacheable GET delivery like SAAS (release-aware tags
      // are SAAS-only). Credentialed requests stay private.
      if (res.status === 200) {
        // R42 PE-139: cookie-session requests are credentialed too, and
        // 200-with-errors payloads must not enter shared caches.
        const credentialed = Boolean(
          request.headers.get('authorization') ||
            request.headers.get('cookie') ||
            // R43 PE-215: x402-settled paid content must never enter shared caches.
            ('x402Settled' in res && res.x402Settled)
        )
        const responseErrors = (res.response as { errors?: unknown[] } | null | undefined)?.errors
        const hasGraphQLErrors = Array.isArray(responseErrors) && responseErrors.length > 0
        if (credentialed || hasGraphQLErrors) {
          set.headers['Cache-Control'] = 'private, no-store'
        } else {
          set.headers['Cache-Control'] =
            'public, max-age=300, stale-while-revalidate=3600, stale-if-error=86400'
          set.headers['Vary'] = 'Accept-Encoding, x-edgecms-locale'
        }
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
