import { env } from 'cloudflare:workers'
import { Elysia } from 'elysia'
import type { Env } from '@/env'
import type { Database } from '@/database/db'
import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'
import { getCachedFastActor } from './tenant-cache'
import { hasTenantContext, resolveTenantBindings, type TenantContext } from './tenant-context'

/**
 * Named request-facing worker-bindings type. Declared in this module (structurally
 * identical to `Env`) so declaration emit references it through this file's relative
 * path instead of synthesizing an unresolvable baseUrl name for the re-exported `Env`.
 */
export interface TenantBindingsEnv extends Env {}

export type TenantBindingsContext = {
  workerEnv: TenantBindingsEnv
  tenantCtx: TenantContext | undefined
  db: Database
  kv: KVNamespace
  r2: R2Bucket
}

/**
 * `D1SessionBookmark` is typed as a bare `string` (workers-types `D1Database.withSession`)
 * with no documented maximum, so the ceiling is this repo's own untrusted-string bound
 * (`rag.service.ts:98`, `previewUrl` truncation) and the alphabet is the base64 family D1
 * actually emits. A bookmark outside it is junk that D1 rejects at *query* time, which turns
 * every statement on the request into a 500 — so it is dropped here instead.
 */
const SESSION_BOOKMARK_MIN_LENGTH = 16
const SESSION_BOOKMARK_MAX_LENGTH = 2048
const SESSION_BOOKMARK_SHAPE = /^[A-Za-z0-9+/_=-]+$/

/**
 * A caller-supplied bookmark may only anchor this request's D1 session when the caller is
 * both tenant-scoped (`tenantCtx`, attached by `tenant.middleware.ts` only after a tenant
 * lookup) and authenticated (`getCachedFastActor`, the same verified-actor signal
 * `tenant.middleware.ts:113` and the `{ auth: true }` macro reuse). Anonymous public reads
 * get neither, so they cannot select a session.
 *
 * Ineligible callers are dropped silently-but-counted: a `logger.warn` per request would
 * make an anonymous header flood a log-flood vector. Malformed values from callers that
 * *are* eligible get a warn, because those are attributable and their count is bounded.
 */
function resolveSessionBookmark(
  rawBookmark: string | undefined,
  request: Request | undefined,
  tenantCtx: TenantContext | undefined
): string | undefined {
  if (!rawBookmark) return undefined

  const authenticated = request ? getCachedFastActor(request) !== undefined : false
  if (!tenantCtx || !authenticated) {
    incrementMetric('d1_session_bookmark_dropped_total', { reason: 'unauthenticated' })
    return undefined
  }

  const bookmark = rawBookmark.trim()
  if (
    bookmark.length < SESSION_BOOKMARK_MIN_LENGTH ||
    bookmark.length > SESSION_BOOKMARK_MAX_LENGTH ||
    !SESSION_BOOKMARK_SHAPE.test(bookmark)
  ) {
    incrementMetric('d1_session_bookmark_dropped_total', { reason: 'malformed' })
    logger.warn('d1_session_bookmark_rejected', { length: rawBookmark.length })
    return undefined
  }

  return bookmark
}

/**
 * Elysia plugin that resolves worker environment bindings and tenant-scoped DB/KV/R2.
 * Injects `{ workerEnv, tenantCtx, db, kv, r2 }` into request context.
 */
export const withTenantBindings = new Elysia({ name: 'with-tenant-bindings' })
  .derive('plugin', (ctx): TenantBindingsContext => {
    const workerEnv = env as unknown as Env
    const store = (ctx as { store?: unknown }).store
    const tenantCtx = hasTenantContext(ctx)
      ? ctx.tenant
      : hasTenantContext(store)
        ? store.tenant
        : undefined
    const sessionBookmark = resolveSessionBookmark(
      ctx.request?.headers?.get?.('x-d1-session') ??
        ctx.request?.headers?.get?.('x-session-bookmark') ??
        undefined,
      ctx.request,
      tenantCtx
    )
    const { db, kv, r2 } = resolveTenantBindings(
      tenantCtx,
      workerEnv,
      sessionBookmark ? { sessionBookmark } : undefined
    )
    return { workerEnv, tenantCtx, db, kv, r2 }
  })
