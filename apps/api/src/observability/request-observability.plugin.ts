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
        requestMetrics: createRequestMetrics(),
        metrics: metricsRegistry,
        parsedUrl: url,
        pathname: url.pathname,
      }
    })
    .onAfterHandle('global', (ctx) => {
      const pathname = (ctx as { pathname?: string }).pathname ?? getRequestPathname(ctx.request)
      const requestId = ctx.requestId ?? getOrCreateRequestId(ctx.request)

      // Flush per-request metrics in batch
      ctx.requestMetrics?.flush((name: string, labels: Record<string, string>, _value: number) => {
        metricsRegistry.increment(name, labels)
      })

      metricsRegistry.increment('http_requests_total', {
        method: ctx.request.method,
        path: pathname,
        status: String(ctx.set.status ?? 200),
      })
      setRequestIdHeader(ctx.set, requestId)

      // Set W3C traceparent header for distributed tracing
      const traceparent = createTraceparentHeader(requestId)
      const headers = ctx.set.headers as MutableHeaders
      headers['traceparent'] = traceparent

      logger.info('request_completed', {
        method: ctx.request.method,
        path: pathname,
        status: String(ctx.set.status ?? 200),
        requestId,
      })

      // API version header
      headers['X-API-Version'] = API_VERSION

      // Security headers
      applyApiSecurityHeaders(headers, pathname)
      const url = (ctx as { parsedUrl?: URL }).parsedUrl ?? getRequestUrl(ctx.request)
      if (hstsHeader && url.protocol === 'https:') {
        headers['Strict-Transport-Security'] = hstsHeader
      }
    })
}
