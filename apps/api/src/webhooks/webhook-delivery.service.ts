export type WebhookHeaderMap = Record<string, string>

/** Hard ceiling for the exponential component of the retry delay. */
export const MAX_BACKOFF_DELAY_SECONDS = 900
/** Hard ceiling for a receiver-supplied Retry-After floor. */
export const MAX_RETRY_AFTER_SECONDS = 3600

/**
 * Exponential retry delay: 10s * 3^(attempt-1), capped at
 * MAX_BACKOFF_DELAY_SECONDS. A receiver-supplied Retry-After (delta-seconds)
 * acts as a floor, itself capped at MAX_RETRY_AFTER_SECONDS — honoring it
 * keeps a throttling receiver from being hammered while its shed load
 * recovers. Jitter is applied by callers (queue consumers), not here, so
 * this stays a pure, exactly-testable function.
 */
export function calculateBackoffDelay(attempt: number, retryAfterSeconds?: number): number {
  const base = Math.min(MAX_BACKOFF_DELAY_SECONDS, 10 * 3 ** (Math.max(1, attempt) - 1))
  if (retryAfterSeconds === undefined || !Number.isFinite(retryAfterSeconds)) {
    return base
  }
  return Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(base, Math.ceil(retryAfterSeconds)))
}

const utf8Encoder = new TextEncoder()

// Same key-cache pattern as auth/jwt.ts: importKey per delivery dominated
// the consumer hot path. Bounded by distinct webhook secrets in flight.
const hmacKeyCache = new Map<string, Promise<CryptoKey>>()
// Bounded (W5-04 P3): an unbounded secret-keyed cache retains every secret
// ever signed for the isolate lifetime (incl. rotated/deleted ones) and
// would cache a rejected importKey forever. Cap with oldest-first eviction
// and delete-on-reject.
const HMAC_KEY_CACHE_MAX = 128

function cacheHmacKey(cache: Map<string, Promise<CryptoKey>>, key: string, promise: Promise<CryptoKey>): Promise<CryptoKey> {
  if (cache.size >= HMAC_KEY_CACHE_MAX) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, promise)
  promise.catch(() => {
    if (cache.get(key) === promise) cache.delete(key)
  })
  return promise
}

function getCachedHmacKey(secret: string): Promise<CryptoKey> {
  let cached = hmacKeyCache.get(secret)
  if (!cached) {
    cached = cacheHmacKey(
      hmacKeyCache,
      secret,
      crypto.subtle.importKey(
        'raw',
        utf8Encoder.encode(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
      )
    )
  }
  return cached
}

export function __resetHmacKeyCacheForTests(): void {
  hmacKeyCache.clear()
}

async function generateHmacSignature(payloadString: string, secret: string): Promise<string> {
  const cryptoKey = await getCachedHmacKey(secret)
  const signature = await crypto.subtle.sign('HMAC', cryptoKey, utf8Encoder.encode(payloadString))
  const hashArray = Array.from(new Uint8Array(signature))
  const hashHex = hashArray.map((byte) => byte.toString(16).padStart(2, '0')).join('')
  return `sha256=${hashHex}`
}

/**
 * Sign an already-serialized body. Queue consumers serialize the event
 * payload once for the fetch body and sign that exact string, instead of
 * stringifying twice (sign + send) per delivery.
 */
export async function signSerializedPayload(
  secret: string,
  body: string
): Promise<WebhookHeaderMap> {
  const signature = await generateHmacSignature(body, secret)
  return {
    'x-edgecms-signature': signature,
    'x-webhook-signature': signature,
  }
}

export async function signPayload(secret: string, payload: unknown): Promise<WebhookHeaderMap> {
  return signSerializedPayload(secret, JSON.stringify(payload))
}

/**
 * Reads a webhook response body with a hard memory bound.
 *
 * `response.text()` buffers the ENTIRE body before any truncation, so a
 * hostile or broken endpoint streaming gigabytes would OOM the consumer
 * before a post-hoc slice could help. This streams instead: it stops
 * reading once `maxChars * 4` UTF-8 bytes are buffered (the worst-case byte
 * length of `maxChars` characters), cancels the reader, decodes what was
 * read, and slices to `maxChars` — preserving the stored-body semantics of
 * the previous text()+slice sites while bounding peak memory.
 */
export async function readResponseBodyCapped(
  response: Response,
  maxChars: number
): Promise<string> {
  if (!response.body) return ''

  const maxBytes = maxChars * 4
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  try {
    while (totalBytes < maxBytes) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      const remaining = maxBytes - totalBytes
      // slice() copies, so an oversized chunk does not retain its full buffer.
      chunks.push(value.byteLength > remaining ? value.slice(0, remaining) : value)
      totalBytes += Math.min(value.byteLength, remaining)
    }
  } finally {
    await reader.cancel().catch(() => {})
  }

  const bytes = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(bytes).slice(0, maxChars)
}
