export type WebhookHeaderMap = Record<string, string>

export function calculateJitteredBackoffDelay(
  attempt: number,
  baseSeconds = 10,
  maxSeconds = 300,
  retryAfterSeconds?: number
): number {
  const cap = Math.min(maxSeconds, baseSeconds * 2 ** Math.max(0, attempt - 1))
  const min = Math.max(1, Math.floor(baseSeconds / 2))
  const jittered = cap <= min ? min : Math.floor(Math.random() * (cap - min + 1)) + min
  // A receiver-supplied Retry-After (delta-seconds) floors the delay, itself
  // capped at 3600s, so throttling receivers are not hammered while shed.
  if (retryAfterSeconds === undefined || !Number.isFinite(retryAfterSeconds)) {
    return jittered
  }
  return Math.max(jittered, Math.min(3600, Math.ceil(retryAfterSeconds)))
}

const utf8Encoder = new TextEncoder()

// Key cache (mirrors auth/jwt.ts): importKey per signature dominated the
// delivery hot path.
const hmacKeyCache = new Map<string, Promise<CryptoKey>>()

function getCachedHmacKey(secret: string): Promise<CryptoKey> {
  let cached = hmacKeyCache.get(secret)
  if (!cached) {
    cached = crypto.subtle.importKey(
      'raw',
      utf8Encoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    )
    hmacKeyCache.set(secret, cached)
  }
  return cached
}

export function __resetHmacKeyCacheForTests(): void {
  hmacKeyCache.clear()
}

async function generateHmacHex(message: string, secret: string): Promise<string> {
  const cryptoKey = await getCachedHmacKey(secret)
  const signature = await crypto.subtle.sign('HMAC', cryptoKey, utf8Encoder.encode(message))
  const hashArray = Array.from(new Uint8Array(signature))
  return hashArray.map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function generateHmacSignature(payload: unknown, secret: string): Promise<string> {
  const payloadString = JSON.stringify(payload)
  const hashHex = await generateHmacHex(payloadString, secret)
  return `sha256=${hashHex}`
}

export async function signPayload(secret: string, payload: unknown): Promise<WebhookHeaderMap> {
  const signature = await generateHmacSignature(payload, secret)
  return {
    'x-edgecms-signature': signature,
    'x-webhook-signature': signature,
  }
}

/**
 * Sign an already-serialized body (consumers serialize once for the fetch
 * body and sign that exact string). Mirrors MAIN webhook-delivery.service.
 */
export async function signSerializedPayload(
  secret: string,
  body: string
): Promise<WebhookHeaderMap> {
  const signature = `sha256=${await generateHmacHex(body, secret)}`
  return {
    'x-edgecms-signature': signature,
    'x-webhook-signature': signature,
  }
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
