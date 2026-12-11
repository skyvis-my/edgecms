import { Elysia } from 'elysia'
import {
  defaultMetricsRegistry,
  type MetricsRegistry,
} from '@/observability/metrics'
import { logger } from '@/observability/logger'
import { recordRequestAnalyticsDatapoint } from '@/observability/analytics-engine'
import {
  createTraceparentHeader,
  getOrCreateRequestId,
  setRequestIdHeader,
} from '@/observability/tracing'
import { getRequestPathname, getRequestUrl } from '@/shared/utils/request-url'
import { applyApiSecurityHeaders, type MutableHeaders } from '@/auth/cors'
import { API_VERSION } from '@/version'

export type RequestObservabilityOptions = {
  metricsRegistry?: MetricsRegistry
  /** Static header value, or a getter evaluated per request (live worker env). */
  hstsHeader?: string | null | (() => string | null | undefined)
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Allowlist of known static path segments (union of registered API routes).
 * Any segment NOT in this set collapses to a placeholder so anonymous
 * unbounded slugs (e.g. /api/public/:collectionSlug/:entryIdOrSlug) can never
 * mint new metric label values and exhaust MAX_METRIC_SERIES.
 */
const STATIC_PATH_SEGMENTS = new Set([
  'access-token', 'admin', 'ai', 'analyze', 'api', 'apply', 'articles', 'assets',
  'audit-trace', 'auth', 'batch', 'blog', 'bootstrap', 'cache', 'catalog-ui-plugin',
  'collections', 'command', 'commands', 'config', 'csrf', 'dashboard', 'data',
  'dead-letter', 'delete', 'deliveries', 'diff', 'docs', 'dry-run', 'duplicate',
  'entries', 'gc', 'health', 'import-batches', 'launch', 'link', 'live', 'mcp',
  'me', 'metrics', 'permanent', 'permissions', 'plugin-route-health', 'plugins',
  'preview-revalidation', 'preview-token', 'probe', 'protected', 'provision-tenant',
  'public', 'public-route-plugin', 'pull', 'push', 'redrive', 'relations', 'roles',
  'rollback', 'search', 'seo-metadata', 'settings', 'sharedRoute', 'signing',
  'singleton', 'sources', 'stats', 'status', 'stream', 'submit', 'suggestion-sets',
  'suggestions', 'sweep-schedules', 'sync', 'system', 'tenant-public-plugin',
  'tenants', 'trusted-extensibility-plugin', 'unlink', 'unsafe-menu-plugin',
  'upload', 'usage', 'users', 'verify', 'versions', 'webhooks', 'workflow',
])

/** Hard caps so a single label can never be unbounded in length or depth. */
const MAX_PATH_LABEL_LENGTH = 160
const MAX_PATH_LABEL_SEGMENTS = 12

/**
 * Normalize a pathname into a bounded-cardinality metric label. Used as the
 * fallback when no Elysia route template is available (static routes, 404s,
 * errors before route resolution). Unknown segments collapse to ':param'
 * (UUID/numeric segments to ':id'); depth and length are capped.
 */
export function normalizePathLabel(pathname: string): string {
  const segments = pathname.split('/')
  const bounded =
    segments.length > MAX_PATH_LABEL_SEGMENTS
      ? [...segments.slice(0, MAX_PATH_LABEL_SEGMENTS), ':rest']
      : segments
  const label = bounded
    .map((seg) => {
      if (!seg) return seg
      if (seg.startsWith(':') || seg === '*') return seg
      if (STATIC_PATH_SEGMENTS.has(seg)) return seg
      if (UUID_RE.test(seg) || /^\d+$/.test(seg)) return ':id'
      return ':param'
    })
    .join('/')
  return label.length > MAX_PATH_LABEL_LENGTH ? label.slice(0, MAX_PATH_LABEL_LENGTH) : label
}

/** Cap a route-template label the same way as the fallback normalization. */
function capPathLabel(label: string): string {
  return label.length > MAX_PATH_LABEL_LENGTH ? label.slice(0, MAX_PATH_LABEL_LENGTH) : label
}

type ObservabilityCtx = {
  request: Request
  set: { status?: unknown; headers: Record<string, string | number | string[] | undefined> }
  requestId?: string
  requestStartedAt?: number
  pathname?: string
  parsedUrl?: URL
  /** Elysia route template (e.g. /api/public/:collectionSlug/:entryIdOrSlug). */
  route?: string
}

/** Merge `total;dur=` into any Server-Timing the handler already set (e.g. the public cache breakdown). */
function appendServerTiming(headers: MutableHeaders, durationMs: number) {
  const totalTiming = `total;dur=${durationMs}`
  const existingKey = Object.keys(headers).find((k) => k.toLowerCase() === 'server-timing')
  const existing = existingKey ? headers[existingKey] : undefined
  if (typeof existing === 'string' && existing.length > 0) {
    if (!existing.includes('total;dur=')) {
      headers[existingKey!] = `${existing}, ${totalTiming}`
    }
    return
  }
  headers[existingKey ?? 'Server-Timing'] = totalTiming
}

function finalizeObservability(
  ctx: ObservabilityCtx,
  metricsRegistry: MetricsRegistry,
  hstsHeader: string | null | undefined | (() => string | null | undefined),
  level: 'completed' | 'failed'
) {
  const rawPath = ctx.pathname ?? getRequestPathname(ctx.request)
  const pathname = rawPath
  // Prefer the registered route template: bounded cardinality by construction.
  // Fall back to allowlist normalization for static routes and unmatched paths.
  const pathLabel = capPathLabel(
    typeof ctx.route === 'string' && ctx.route ? ctx.route : normalizePathLabel(rawPath)
  )
  const requestId = ctx.requestId ?? getOrCreateRequestId(ctx.request)
  const statusLabel = String(ctx.set.status ?? (level === 'failed' ? 500 : 200))
  const durationMs =
    typeof ctx.requestStartedAt === 'number'
      ? Math.max(0, Date.now() - ctx.requestStartedAt)
      : undefined

  metricsRegistry.increment('http_requests_total', {
    method: ctx.request.method,
    path: pathLabel,
    status: statusLabel,
  })
  if (durationMs !== undefined) {
    metricsRegistry.observe('http_request_duration_seconds', durationMs / 1000, {
      method: ctx.request.method,
      path: pathLabel,
      status: statusLabel,
    })
    recordRequestAnalyticsDatapoint({
      method: ctx.request.method,
      path: pathLabel,
      status: statusLabel,
      durationMs,
    })
  }
  setRequestIdHeader(ctx.set, requestId)

  const traceparent = createTraceparentHeader(requestId)
  const headers = ctx.set.headers as MutableHeaders
  headers['traceparent'] = traceparent
  headers['X-API-Version'] = API_VERSION
  if (durationMs !== undefined) {
    appendServerTiming(headers, durationMs)
  }

  // Ticket 44: the api-security plugin already applied the security
  // headers (and HSTS) in onRequest — its X-Content-Type-Options write is
  // the marker. Re-applying here paid a second full pass (incl. the
  // GraphQL regexes) per request for identical values. Early-return
  // responses (429/411/413/415) still rely on the onRequest pass.
  if (headers['X-Content-Type-Options'] === undefined) {
    applyApiSecurityHeaders(headers, pathname)
    const url = ctx.parsedUrl ?? getRequestUrl(ctx.request)
    const resolvedHstsHeader = typeof hstsHeader === 'function' ? hstsHeader() : hstsHeader
    if (resolvedHstsHeader && url.protocol === 'https:') {
      headers['Strict-Transport-Security'] = resolvedHstsHeader
    }
  }

  if (level === 'failed') {
    logger.error('request_failed', {
      method: ctx.request.method,
      path: pathname,
      status: statusLabel,
      requestId,
      ...(durationMs !== undefined ? { durationMs } : {}),
    })
  } else {
    // Debug, not info: a success line per request is ~100% of steady-state
    // Workers Logs ingest volume. Failures stay at error; counts/latency
    // remain available via the metrics registry + Server-Timing.
    logger.debug('request_completed', {
      method: ctx.request.method,
      path: pathname,
      status: statusLabel,
      requestId,
      ...(durationMs !== undefined ? { durationMs } : {}),
    })
  }
}

/**
 * Elysia plugin for request observability and distributed tracing.
 *
 * Provides:
 * 1. Global context derivation: requestId, metrics, parsedUrl, pathname
 * 2. Response lifecycle handling: batch metric flush, request completion logging,
 *    traceparent header, X-API-Version header, and security headers.
 */
export function createRequestObservabilityPlugin(options: RequestObservabilityOptions = {}) {
  const metricsRegistry = options.metricsRegistry ?? defaultMetricsRegistry
  const hstsHeader = options.hstsHeader

  return new Elysia({ name: 'request-observability' })
    .derive('global', ({ request }) => {
      const url = getRequestUrl(request)
      return {
        requestId: getOrCreateRequestId(request),
        requestStartedAt: Date.now(),
        metrics: metricsRegistry,
        parsedUrl: url,
        pathname: url.pathname,
      }
    })
    .onAfterHandle('global', (ctx) => {
      finalizeObservability(ctx as unknown as ObservabilityCtx, metricsRegistry, hstsHeader, 'completed')
    })
    .onError('global', (ctx) => {
      finalizeObservability(
        ctx as unknown as ObservabilityCtx,
        metricsRegistry,
        hstsHeader,
        'failed'
      )
    })
}
