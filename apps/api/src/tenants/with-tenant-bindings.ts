import { env } from 'cloudflare:workers'
import { Elysia } from 'elysia'
import type { Env } from '@/env'
import type { Database } from '@/database/db'
import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'
import { getCachedFastActor } from './tenant-cache'
import { hasTenantContext, resolveTenantBindings, type TenantContext } from './tenant-context'

const SESSION_BOOKMARK_MIN_LENGTH = 16
const SESSION_BOOKMARK_MAX_LENGTH = 2048
const SESSION_BOOKMARK_SHAPE = /^[A-Za-z0-9+/_=-]+$/

/**
 * Ported from MAIN: a caller-supplied bookmark may anchor this request's D1 session only
 * when the caller is tenant-scoped AND authenticated (verified fast actor). Anonymous
 * public reads cannot select a session; malformed values are dropped (counted) instead of
 * reaching D1 query time. No eligible bookmark → the plain binding is used as-is.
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

type TenantBindingsContext = {
  workerEnv: Env
  tenantCtx: TenantContext | undefined
  db: Database
  kv: KVNamespace
  r2: R2Bucket
}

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

    let effectiveDb = workerEnv.DB
    if (
      sessionBookmark &&
      workerEnv?.DB &&
      typeof (workerEnv.DB as unknown as { withSession?: (s: string) => D1Database }).withSession ===
        'function'
    ) {
      try {
        effectiveDb = (
          workerEnv.DB as unknown as { withSession: (s: string) => D1Database }
        ).withSession(sessionBookmark)
      } catch {
        effectiveDb = workerEnv.DB
      }
    }

    const effectiveWorkerEnv =
      effectiveDb !== workerEnv?.DB ? { ...workerEnv, DB: effectiveDb } : workerEnv

    const { db, kv, r2 } = resolveTenantBindings(
      tenantCtx,
      effectiveWorkerEnv,
      sessionBookmark ? { sessionBookmark } : undefined
    )
    return { workerEnv: effectiveWorkerEnv, tenantCtx, db, kv, r2 }
  })
