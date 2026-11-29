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
  hstsHeader?: string | null
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function normalizePathLabel(pathname: string): string {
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
  pathname?: string
  parsedUrl?: URL
  startTime?: number
}

function recordRequestMetrics(
  ctx: ObservabilityCtx,
  metricsRegistry: MetricsRegistry,
  requestId: string,
  pathLabel: string
) {
  ctx.requestMetrics?.flush((name: string, labels: Record<string, string>, _value: number) => {
    metricsRegistry.increment(name, labels)
  })

  metricsRegistry.increment('http_requests_total', {
    method: ctx.request.method,
    path: pathLabel,
    status: String(ctx.set.status ?? 200),
  })
  setRequestIdHeader(ctx.set, requestId)
}

function appendServerTiming(headers: MutableHeaders, duration: number) {
  const totalTiming = `total;dur=${Number(duration.toFixed(2))}`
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

function applyHstsHeader(
  ctx: ObservabilityCtx,
  headers: MutableHeaders,
  hstsHeader: string | null | undefined
) {
  const url = ctx.parsedUrl ?? getRequestUrl(ctx.request)
  if (hstsHeader && url.protocol === 'https:') {
    headers['Strict-Transport-Security'] = hstsHeader
  }
}

function logRequestOutcome(
  ctx: ObservabilityCtx,
  pathname: string,
  requestId: string,
  level: 'completed' | 'failed'
) {
  const details = {
    method: ctx.request.method,
    path: pathname,
    status: String(ctx.set.status ?? (level === 'failed' ? 500 : 200)),
    requestId,
  }
  if (level === 'failed') {
    logger.error('request_failed', details)
  } else {
    logger.info('request_completed', details)
  }
}

function finalizeObservability(
  ctx: ObservabilityCtx,
  metricsRegistry: MetricsRegistry,
  hstsHeader: string | null | undefined,
  level: 'completed' | 'failed'
) {
  const pathname = ctx.pathname ?? getRequestPathname(ctx.request)
  const requestId = ctx.requestId ?? getOrCreateRequestId(ctx.request)

  recordRequestMetrics(ctx, metricsRegistry, requestId, normalizePathLabel(pathname))

  const headers = ctx.set.headers as MutableHeaders
  headers['traceparent'] = createTraceparentHeader(requestId)
  headers['X-API-Version'] = API_VERSION

  if (ctx.startTime !== undefined) {
    appendServerTiming(headers, Math.max(0, performance.now() - ctx.startTime))
  }

  applyApiSecurityHeaders(headers, pathname)
  applyHstsHeader(ctx, headers, hstsHeader)
  logRequestOutcome(ctx, pathname, requestId, level)
}

export function createRequestObservabilityPlugin(options: RequestObservabilityOptions = {}) {
  const metricsRegistry = options.metricsRegistry ?? defaultMetricsRegistry
  const hstsHeader = options.hstsHeader

  return new Elysia({ name: 'request-observability' })
    .derive('global', ({ request }) => {
      const url = getRequestUrl(request)
      return {
        startTime: performance.now(),
        requestId: getOrCreateRequestId(request),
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
