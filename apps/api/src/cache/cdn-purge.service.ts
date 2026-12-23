import type { Env } from '@/env'
import { logger } from '@/observability/logger'
import { incrementMetric } from '@/observability/metrics'
import { validateWebhookDestination } from '@/webhooks/webhook-destination-policy'

const CF_API_BASE = 'https://api.cloudflare.com/client/v4'

const ZONE_ID_RE = /^[A-Za-z0-9_-]{4,64}$/
/** Dev-only exception to the webhook HTTPS policy (see validateRevalidationTarget). */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

/**
 * R18 P2-02 (MAIN parity): the revalidation/purge webhook carries the
 * shared secret in headers, so its destination gets the webhook policy
 * (HTTPS only, no embedded credentials, no private/loopback IP
 * literals) plus a redirect refusal at fetch time — a redirect would
 * forward the secret to whatever host the target points at. Loopback
 * over plain http is allowed because local dev points the URL at a
 * Vite/Next dev server; it still gets the redirect refusal.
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

interface CdnPurgeResult {
  success: boolean
  tagsPurged: string[]
  error?: string
}

interface RevalidationDispatchResult {
  success: boolean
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

export const cdnPurgeService = {
  async purgeCloudflareCacheTags(
    env: Partial<Env> | undefined,
    tags: string[],
    fetchImpl: typeof fetch = fetch
  ): Promise<CdnPurgeResult> {
    const requested = Array.isArray(tags)
      ? tags.filter((tag) => typeof tag === 'string' && tag.length > 0)
      : []
    if (requested.length === 0) {
      return { success: true, tagsPurged: [] }
    }

    const apiToken = env?.CF_API_TOKEN
    const zoneId = env?.CLOUDFLARE_ZONE_ID

    // R8 P1#4 (MAIN parity): unconfigured is NOT success — certifying a
    // purge that never happened left immutable edge copies serving with
    // no alertable signal.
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
        tagsPurged: [],
        error: 'CF_API_TOKEN / CLOUDFLARE_ZONE_ID not configured: edge cache NOT invalidated',
      }
    }

    // R18 P2-02 (MAIN parity): a malformed zone id builds a nonsense API
    // URL; refuse it before any fetch carries the Bearer token.
    if (!ZONE_ID_RE.test(zoneId)) {
      incrementMetric('cdn_purge_failed_total', { reason: 'invalid_zone_id' })
      logger.error('cloudflare_cdn_purge_invalid_zone', { zoneId })
      return {
        success: false,
        tagsPurged: [],
        error: 'Invalid Cloudflare zone id',
      }
    }

    // R8 P1#4: chunk to the Cloudflare 30-tag per-request ceiling —
    // one oversized request failed wholesale.
    const MAX_TAGS_PER_REQUEST = 30
    const tagsPurged: string[] = []
    let lastError: string | undefined
    for (let i = 0; i < requested.length; i += MAX_TAGS_PER_REQUEST) {
      const chunk = requested.slice(i, i + MAX_TAGS_PER_REQUEST)
      try {
        const response = await fetchImpl(`${CF_API_BASE}/zones/${zoneId}/purge_cache`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ tags: chunk }),
          // R18 P2-02 (MAIN parity): never follow redirects with the Bearer token.
          redirect: 'manual',
          // R15 P3-24 (SAAS parity): bound the purge call so a hung
          // Cloudflare API cannot stall the committing request path.
          signal:
            typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
              ? AbortSignal.timeout(5000)
              : undefined,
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
            error: errorText,
            tags: chunk,
          })
          continue
        }
        tagsPurged.push(...chunk)
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err)
        logger.error('cloudflare_cdn_purge_exception', { error: lastError, tags: chunk })
      }
    }

    if (lastError) {
      return { success: false, tagsPurged, error: lastError }
    }
    logger.info('cloudflare_cdn_purge_success', {
      tagsCount: requested.length,
      tags: requested,
    })
    return { success: true, tagsPurged }
  },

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
      return { success: true }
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
        // R31 P3 (KV-16): bound revalidation like the purge call above.
        signal: AbortSignal.timeout(5000),
        // R18 P2-02 (MAIN parity): secrets travel in headers; never let a
        // redirect carry them onward.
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
          error: errorText,
        })
        return {
          success: false,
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
        url: revalidateUrl,
        error: message,
      }
    }
  },
}
