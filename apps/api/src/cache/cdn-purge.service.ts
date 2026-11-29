import type { Env } from '@/env'
import { incrementMetric } from '@/observability/metrics'
import { validateWebhookDestination } from '@/webhooks/webhook-destination-policy'
import { logger } from '@/observability/logger'

const CF_API_BASE = 'https://api.cloudflare.com/client/v4'

/**
 * Cloudflare caps a purge_cache-by-tags request at 100 tags per call
 * (https://developers.cloudflare.com/cache/how-to/purge-cache/purge-by-tags/).
 * Oversized tag lists are chunked to stay inside it. Exact runtime enforcement
 * is UNVERIFIED here (no live CF account in the test path).
 */
export const CF_PURGE_MAX_TAGS_PER_REQUEST = 100

/** Zone ids go into the request path: keep them to safe characters. */
const ZONE_ID_RE = /^[A-Za-z0-9_-]{4,64}$/

/** Dev-only exception to the webhook HTTPS policy (see validateRevalidationTarget). */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

export type CdnPurgeOutcome = 'purged' | 'partial' | 'failed' | 'skipped' | 'noop'

export interface CdnPurgeResult {
  /** True only when every requested tag was actually purged. */
  success: boolean
  /** Explicit outcome so callers/health checks never read `success` as "purged". */
  outcome: CdnPurgeOutcome
  /** True when no CDN purge happened (unconfigured or nothing to purge). */
  skipped: boolean
  /** Machine-readable reason, present whenever `skipped` or `success === false`. */
  reason?: string
  tagsPurged: string[]
  /** Tags handed to the service, before chunking. */
  tagsRequested: number
  /** HTTP purge requests issued. */
  requests: number
  error?: string
}

export type RevalidationOutcome = 'dispatched' | 'refused' | 'failed' | 'skipped'

export interface RevalidationDispatchResult {
  success: boolean
  outcome: RevalidationOutcome
  skipped: boolean
  reason?: string
  url?: string
  status?: number
  error?: string
}

async function generateHmacSha256(payload: string, secret: string): Promise<string> {
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(payload))
  return Array.from(new Uint8Array(signature))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

function chunkTags(tags: string[], size: number): string[][] {
  const chunks: string[][] = []
  for (let i = 0; i < tags.length; i += size) {
    chunks.push(tags.slice(i, i + size))
  }
  return chunks
}

/**
 * Destination policy for operator-configured revalidation endpoints.
 *
 * Mirrors the outbound webhook POST policy (`webhooks/queue-consumer.ts:329` +
 * `validateWebhookDestination`): HTTPS only, no embedded credentials, no
 * private/loopback IP literals. Loopback over plain http is allowed because
 * local dev points FRONTEND_REVALIDATE_URL at a Vite/Next dev server; it still
 * gets the redirect refusal below, which is the actual secret-leak fix.
 */
function validateRevalidationTarget(url: string): { valid: true } | { valid: false; error: string } {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return { valid: false, error: 'Invalid revalidation URL' }
  }
  if (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return { valid: true }
  }
  const policy = validateWebhookDestination(url)
  if (!policy.valid) {
    return { valid: false, error: `Revalidation destination refused: ${policy.error}` }
  }
  return { valid: true }
}

/**
 * Service for triggering on-demand CDN cache invalidation and frontend revalidation.
 */
export const cdnPurgeService = {
  /**
   * Purge Cloudflare CDN edge cache by Cache-Tags using Cloudflare API v4.
   *
   * Unconfigured bindings are LOUD, not silently successful: the result is
   * `{ success: false, skipped: true, outcome: 'skipped' }` and a warn log plus
   * the `cdn_purge_skipped_total` counter are emitted. Publishes must not fail
   * because a purge was skipped, so both production callers
   * (`commands/engine.ts:766`, `entries/publishing-effects.ts:157`) hand this
   * promise to `scheduleDeferredWork`, which ignores the resolved value and
   * only guards rejections — verified, no behavior change on that path.
   *
   * @param env - Cloudflare Worker environment bindings
   * @param tags - Array of Cache-Tags to purge (e.g. ['collection:posts', 'entry:post-1'])
   * @param fetchImpl - Optional fetch implementation for testing
   */
  async purgeCloudflareCacheTags(
    env: Partial<Env> | undefined,
    tags: string[],
    fetchImpl: typeof fetch = fetch
  ): Promise<CdnPurgeResult> {
    const requested = Array.isArray(tags) ? tags.filter((tag) => typeof tag === 'string' && tag.length > 0) : []

    if (requested.length === 0) {
      return {
        success: true,
        outcome: 'noop',
        skipped: true,
        reason: 'no_tags',
        tagsPurged: [],
        tagsRequested: 0,
        requests: 0,
      }
    }

    const apiToken = env?.CF_API_TOKEN
    const zoneId = env?.CLOUDFLARE_ZONE_ID

    if (!apiToken || !zoneId) {
      const reason = !apiToken && !zoneId
        ? 'missing_cf_api_token_and_zone_id'
        : !apiToken
          ? 'missing_cf_api_token'
          : 'missing_cloudflare_zone_id'
      incrementMetric('cdn_purge_skipped_total', { reason })
      logger.warn('cloudflare_cdn_purge_skipped', {
        reason,
        detail: 'CF_API_TOKEN / CLOUDFLARE_ZONE_ID not configured: edge cache NOT invalidated',
        tagsCount: requested.length,
      })
      return {
        success: false,
        outcome: 'skipped',
        skipped: true,
        reason,
        tagsPurged: [],
        tagsRequested: requested.length,
        requests: 0,
      }
    }

    if (!ZONE_ID_RE.test(zoneId)) {
      incrementMetric('cdn_purge_failed_total', { reason: 'invalid_zone_id' })
      logger.error('cloudflare_cdn_purge_invalid_zone', { zoneId })
      return {
        success: false,
        outcome: 'failed',
        skipped: false,
        reason: 'invalid_zone_id',
        tagsPurged: [],
        tagsRequested: requested.length,
        requests: 0,
        error: 'CLOUDFLARE_ZONE_ID contains characters not allowed in the purge path',
      }
    }

    const chunks = chunkTags(requested, CF_PURGE_MAX_TAGS_PER_REQUEST)
    const tagsPurged: string[] = []
    let requests = 0
    let lastError = ''

    for (const chunk of chunks) {
      requests += 1
      try {
        // redirect: 'manual' — the bearer token must never be replayed to a
        // host a 3xx points at (same pattern as webhooks/queue-consumer.ts:232).
        const response = await fetchImpl(`${CF_API_BASE}/zones/${zoneId}/purge_cache`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ tags: chunk }),
          redirect: 'manual',
        })

        if (response.status >= 300 && response.status < 400) {
          lastError = `Cloudflare purge endpoint returned redirect (${response.status}); not followed`
          logger.error('cloudflare_cdn_purge_redirect_refused', {
            status: response.status,
            location: response.headers.get('location') ?? '',
            tagsCount: chunk.length,
          })
          continue
        }

        if (!response.ok) {
          const errorText = await response.text()
          lastError = `Cloudflare API returned status ${response.status}: ${errorText}`
          logger.error('cloudflare_cdn_purge_failed', {
            status: response.status,
            error: errorText.slice(0, 500),
            tagsCount: chunk.length,
          })
          continue
        }

        tagsPurged.push(...chunk)
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err)
        // Never log headers/token: the message is attacker-visible text.
        logger.error('cloudflare_cdn_purge_exception', { error: lastError, tagsCount: chunk.length })
      }
    }

    const allPurged = tagsPurged.length === requested.length
    const outcome: CdnPurgeOutcome = allPurged ? 'purged' : tagsPurged.length > 0 ? 'partial' : 'failed'

    if (allPurged) {
      // Count, not the tag list: a 100-tag chunk would blow up every log line.
      logger.info('cloudflare_cdn_purge_success', {
        tagsCount: tagsPurged.length,
        requests,
      })
    } else {
      incrementMetric('cdn_purge_failed_total', { reason: 'api_error' })
    }

    return {
      success: allPurged,
      outcome,
      skipped: false,
      ...(allPurged ? {} : { reason: 'purge_incomplete', error: lastError }),
      tagsPurged,
      tagsRequested: requested.length,
      requests,
    }
  },

  /**
   * Dispatch an on-demand revalidation webhook directly to a frontend framework
   * (Next.js / Astro ISR endpoint).
   *
   * The revalidation secret is sent in Authorization / x-revalidate-token and
   * HMAC headers, so the request (a) is destination-validated before it leaves
   * the worker and (b) refuses redirects: a 3xx target could be attacker-
   * controlled and following it would leak the secret.
   *
   * @param revalidateUrl - Target revalidation webhook URL
   * @param payload - Payload containing tags, paths, and event info
   * @param secret - Optional revalidation secret token (sent via Bearer, header token, and HMAC SHA-256)
   * @param fetchImpl - Optional fetch implementation for testing
   */
  async dispatchFrontendRevalidation(
    revalidateUrl: string | undefined,
    payload: {
      event: string
      tags: string[]
      paths?: string[]
      entryId?: string
      collectionSlug?: string
    },
    secret?: string,
    fetchImpl: typeof fetch = fetch
  ): Promise<RevalidationDispatchResult> {
    if (!revalidateUrl) {
      return { success: true, outcome: 'skipped', skipped: true, reason: 'no_revalidate_url' }
    }

    const destination = validateRevalidationTarget(revalidateUrl)
    if (!destination.valid) {
      incrementMetric('frontend_revalidation_refused_total', { reason: 'invalid_destination' })
      logger.warn('frontend_revalidation_destination_refused', {
        url: revalidateUrl,
        error: destination.error,
      })
      return {
        success: false,
        outcome: 'refused',
        skipped: true,
        reason: 'invalid_destination',
        url: revalidateUrl,
        error: destination.error,
      }
    }

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'User-Agent': 'EdgeCMS-Revalidate/1.0',
      }

      const bodyString = JSON.stringify(payload)

      if (secret) {
        headers['Authorization'] = `Bearer ${secret}`
        headers['x-revalidate-token'] = secret
        const hexSig = await generateHmacSha256(bodyString, secret)
        headers['x-edgecms-signature'] = `sha256=${hexSig}`
        headers['x-hub-signature-256'] = `sha256=${hexSig}`
      }

      const response = await fetchImpl(revalidateUrl, {
        method: 'POST',
        headers,
        body: bodyString,
        // Secrets travel in headers: never let a redirect carry them onward.
        redirect: 'manual',
      })

      if (response.status >= 300 && response.status < 400) {
        incrementMetric('frontend_revalidation_refused_total', { reason: 'redirect' })
        logger.warn('frontend_revalidation_redirect_refused', {
          url: revalidateUrl,
          status: response.status,
          location: response.headers.get('location') ?? '',
        })
        return {
          success: false,
          outcome: 'refused',
          skipped: true,
          reason: 'redirect_not_followed',
          url: revalidateUrl,
          status: response.status,
          error: `Revalidation refused: endpoint returned redirect (${response.status}); redirects are not followed because the secret would be forwarded`,
        }
      }

      if (!response.ok) {
        const errorText = await response.text()
        logger.warn('frontend_revalidation_webhook_failed', {
          url: revalidateUrl,
          status: response.status,
          error: errorText.slice(0, 500),
        })
        return {
          success: false,
          outcome: 'failed',
          skipped: false,
          url: revalidateUrl,
          status: response.status,
          error: errorText,
        }
      }

      logger.info('frontend_revalidation_webhook_success', {
        url: revalidateUrl,
        status: response.status,
      })

      return {
        success: true,
        outcome: 'dispatched',
        skipped: false,
        url: revalidateUrl,
        status: response.status,
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      logger.error('frontend_revalidation_webhook_error', {
        url: revalidateUrl,
        error: message,
      })
      return {
        success: false,
        outcome: 'failed',
        skipped: false,
        url: revalidateUrl,
        error: message,
      }
    }
  },
}
