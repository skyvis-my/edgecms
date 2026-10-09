import { env } from 'cloudflare:workers'
import { Elysia, t } from 'elysia'
import { execute, parse, validate } from 'graphql'
import type { Env } from '@/env'
import { hasTenantContext, resolveTenantBindings } from '@/tenants/tenant-context'
import { validateD1Guards } from './d1-guard'
import { renderGraphiQLHtml } from './graphiql-playground'
import { buildDynamicGraphQLSchema } from './graphql-schema.builder'

export const graphqlController = new Elysia({ prefix: '/api/graphql' })
  /**
   * GET /api/graphql — GraphiQL interactive playground or query execution.
   */
  .get(
    '/',
    async (ctx) => {
      const { request, query, set } = ctx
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

      // If text/html requested or no query given, render GraphiQL HTML
      if (!queryString || acceptHeader.includes('text/html')) {
        set.headers['Content-Type'] = 'text/html; charset=utf-8'
        return renderGraphiQLHtml({
          endpoint,
          title: `EdgeCMS GraphiQL — ${endpoint}`,
        })
      }

      // Execute GET query
      const workerEnv = env as unknown as Env
      const tenantCtx = hasTenantContext(ctx) ? ctx.tenant : undefined
      const { db } = resolveTenantBindings(tenantCtx, workerEnv)
      const tenantId = tenantCtx?.tenant.id || 'global'

      try {
        const document = parse(queryString)
        const guardResult = validateD1Guards(document, { maxDepth: 3, maxComplexity: 50 })
        if (!guardResult.valid) {
          set.status = 400
          return {
            errors: [{ message: guardResult.error }],
          }
        }

        const schema = await buildDynamicGraphQLSchema(db, tenantId)
        const validationErrors = validate(schema, document)
        if (validationErrors.length > 0) {
          set.status = 400
          return {
            errors: validationErrors.map((err) => ({ message: err.message })),
          }
        }

        let variableValues: Record<string, unknown> | undefined
        if (query.variables) {
          try {
            variableValues = JSON.parse(query.variables)
          } catch {
            set.status = 400
            return { errors: [{ message: 'Invalid variables JSON' }] }
          }
        }

        const result = await execute({
          schema,
          document,
          variableValues,
          operationName: query.operationName,
        })

        return result
      } catch (err) {
        set.status = 400
        const message = err instanceof Error ? err.message : String(err)
        return {
          errors: [{ message }],
        }
      }
    },
    {
      query: t.Object({
        query: t.Optional(t.String()),
        variables: t.Optional(t.String()),
        operationName: t.Optional(t.String()),
      }),
    }
  )

  /**
   * POST /api/graphql — Execute GraphQL queries with D1 guard enforcement.
   */
  .post(
    '/',
    async (ctx) => {
      const { body, set } = ctx
      const workerEnv = env as unknown as Env
      const tenantCtx = hasTenantContext(ctx) ? ctx.tenant : undefined
      const { db } = resolveTenantBindings(tenantCtx, workerEnv)
      const tenantId = tenantCtx?.tenant.id || 'global'

      if (!body.query || typeof body.query !== 'string') {
        set.status = 400
        return {
          errors: [{ message: 'Missing or invalid "query" field in request body.' }],
        }
      }

      try {
        const document = parse(body.query)
        const guardResult = validateD1Guards(document, { maxDepth: 3, maxComplexity: 50 })
        if (!guardResult.valid) {
          set.status = 400
          return {
            errors: [{ message: guardResult.error }],
          }
        }

        const schema = await buildDynamicGraphQLSchema(db, tenantId)
        const validationErrors = validate(schema, document)
        if (validationErrors.length > 0) {
          set.status = 400
          return {
            errors: validationErrors.map((err) => ({ message: err.message })),
          }
        }

        const result = await execute({
          schema,
          document,
          variableValues: body.variables as Record<string, unknown> | undefined,
          operationName: body.operationName,
        })

        return result
      } catch (err) {
        set.status = 400
        const message = err instanceof Error ? err.message : String(err)
        return {
          errors: [{ message }],
        }
      }
    },
    {
      body: t.Object({
        query: t.String(),
        variables: t.Optional(t.Record(t.String(), t.Unknown())),
        operationName: t.Optional(t.String()),
      }),
    }
  )
