import { Elysia } from 'elysia'
import {
  createRequestMetrics,
  defaultMetricsRegistry,
  type MetricsRegistry,
} from '@/observability/metrics'
import { logger } from '@/observability/logger'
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

export function normalizePathLabel(pathname: string): string {
  return pathname
    .split('/')
    .map((seg) => {
      if (!seg) return seg
      if (UUID_RE.test(seg)) return ':id'
      if (/^\d+$/.test(seg)) return ':id'
      if (seg.length >= 20 && /^[A-Za-z0-9_-]+$/.test(seg)) return ':id'
      return seg
    })
    .join('/')
}

type ObservabilityCtx = {
  request: Request
  set: { status?: unknown; headers: Record<string, string | number | string[] | undefined> }
  requestMetrics?: {
    flush: (cb: (name: string, labels: Record<string, string>, value: number) => void) => void
  }
  requestId?: string
  requestStartedAt?: number
  pathname?: string
  parsedUrl?: URL
}

function finalizeObservability(
  ctx: ObservabilityCtx,
  metricsRegistry: MetricsRegistry,
  hstsHeader: string | null | undefined | (() => string | null | undefined),
  level: 'completed' | 'failed'
) {
  const rawPath = ctx.pathname ?? getRequestPathname(ctx.request)
  const pathname = rawPath
  const pathLabel = normalizePathLabel(rawPath)
  const requestId = ctx.requestId ?? getOrCreateRequestId(ctx.request)
  const statusLabel = String(ctx.set.status ?? (level === 'failed' ? 500 : 200))

  ctx.requestMetrics?.flush((name: string, labels: Record<string, string>, value: number) => {
    metricsRegistry.add(name, labels, value)
  })

  metricsRegistry.increment('http_requests_total', {
    method: ctx.request.method,
    path: pathLabel,
    status: statusLabel,
  })
  if (typeof ctx.requestStartedAt === 'number') {
    const durationSeconds = Math.max(0, (Date.now() - ctx.requestStartedAt) / 1000)
    metricsRegistry.observe('http_request_duration_seconds', durationSeconds, {
      method: ctx.request.method,
      path: pathLabel,
      status: statusLabel,
    })
  }
  setRequestIdHeader(ctx.set, requestId)

  const traceparent = createTraceparentHeader(requestId)
  const headers = ctx.set.headers as MutableHeaders
  headers['traceparent'] = traceparent
  headers['X-API-Version'] = API_VERSION

  applyApiSecurityHeaders(headers, pathname)
  const url = ctx.parsedUrl ?? getRequestUrl(ctx.request)
  const resolvedHstsHeader = typeof hstsHeader === 'function' ? hstsHeader() : hstsHeader
  if (resolvedHstsHeader && url.protocol === 'https:') {
    headers['Strict-Transport-Security'] = resolvedHstsHeader
  }

  if (level === 'failed') {
    logger.error('request_failed', {
      method: ctx.request.method,
      path: pathname,
      status: statusLabel,
      requestId,
    })
  } else {
    logger.info('request_completed', {
      method: ctx.request.method,
      path: pathname,
      status: statusLabel,
      requestId,
    })
  }
}

/**
 * Elysia plugin for request observability and distributed tracing.
 *
 * Provides:
 * 1. Global context derivation: requestId, requestMetrics, metrics, parsedUrl, pathname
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
        requestMetrics: createRequestMetrics(),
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
