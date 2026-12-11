export const TRACEPARENT_REGEX = /^00-([a-f0-9]{32})-([a-f0-9]{16})-([a-f0-9]{2})$/

// Memoize the minted ID per Request object so every lifecycle hook (derive,
// onAfterHandle, onError) observes the same ID that is written to the response.
// WeakMap keys are garbage-collected with the request; safe for concurrent
// requests sharing an isolate (unlike shared Elysia store state).
const mintedRequestIds = new WeakMap<Request, string>()

export function getOrCreateRequestId(request: Request): string {
  const minted = mintedRequestIds.get(request)
  if (minted) return minted
  const requestId = deriveRequestId(request)
  mintedRequestIds.set(request, requestId)
  return requestId
}

// Inbound x-request-id must be a hex/dash UUID shape (dashed UUID or 32-hex
// trace ID). Anything else is attacker-controlled free text that could poison
// logs or produce malformed traceparent headers, so we mint a fresh ID instead.
const UUID_SHAPE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TRACE_ID_SHAPE_RE = /^[0-9a-f]{32}$/i

// W3C trace-context: an all-zero trace-id or span-id is invalid and must never
// be propagated. A caller can deliberately send `00-0<31>-0<15>-00` (the null
// traceparent); if echoed back, every such request collapses into ONE shared
// trace id / x-request-id and cross-contaminates logs, audit rows and any
// downstream correlation.
function isAllZeroId(value: string): boolean {
  const hex = value.toLowerCase().replace(/[^0-9a-f]/g, '')
  return hex.length > 0 && /^0+$/.test(hex)
}

/** Captures from TRACEPARENT_REGEX are already [a-f0-9] — a plain zero-run
 * test suffices (ticket 44: skip lowercase + strip-replace per capture). */
function isAllZeroHexId(hex: string): boolean {
  return /^0+$/.test(hex)
}

export function isValidInboundRequestId(value: string): boolean {
  return (
    value.length <= 64 &&
    (UUID_SHAPE_RE.test(value) || TRACE_ID_SHAPE_RE.test(value)) &&
    // Same all-zero rule as traceparent: an all-zero id is not a usable
    // correlation identity, so it must not be echoed into response headers.
    !isAllZeroId(value)
  )
}

/**
 * Validate an inbound traceparent for propagation: it must match the W3C
 * version-00 shape AND carry a non-zero trace-id and span-id. Mirrors the
 * isValidInboundRequestId decision for the traceparent header.
 */
export function isValidInboundTraceparent(value: string): boolean {
  const match = value.match(TRACEPARENT_REGEX)
  if (!match) return false
  return !isAllZeroHexId(match[1] as string) && !isAllZeroHexId(match[2] as string)
}

function deriveRequestId(request: Request): string {
  const traceparent = request.headers.get('traceparent')
  // A conforming inbound trace must still propagate (that is the point of
  // traceparent); only invalid shapes — malformed or all-zero ids — are
  // rejected, in which case we mint a fresh ID instead.
  if (traceparent) {
    // Single match: validate the captured ids directly instead of matching
    // once in isValidInboundTraceparent and again here.
    const match = traceparent.match(TRACEPARENT_REGEX)
    if (match && !isAllZeroHexId(match[1] as string) && !isAllZeroHexId(match[2] as string)) {
      return match[1] as string
    }
  }
  const inbound = request.headers.get('x-request-id')
  if (inbound && isValidInboundRequestId(inbound)) return inbound
  return crypto.randomUUID()
}

export function setRequestIdHeader(set: { headers?: unknown }, requestId: string): void {
  if (!set.headers) {
    set.headers = { 'x-request-id': requestId }
    return
  }
  if (set.headers instanceof Headers || hasHeadersSetMethod(set.headers)) {
    set.headers.set('x-request-id', requestId)
    return
  }
  if (typeof set.headers === 'object' && set.headers !== null) {
    ;(set.headers as Record<string, string>)['x-request-id'] = requestId
  }
}

/** Deterministic non-cryptographic hash (FNV-1a 32-bit) as 8 hex chars. */
function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/**
 * Build a W3C traceparent (version 00, sampled flag 01) from a requestId.
 * The trace ID is always 32 lowercase hex chars and never all-zero: dashed
 * UUIDs map to their hex digits; other shapes are stripped to hex and
 * zero-padded, with a deterministic hash fallback so non-hex requestIds still
 * yield a valid, stable trace ID. Exported for outbound webhook propagation.
 */
const traceIdCache = new Map<string, string>()
const TRACE_ID_CACHE_MAX = 256

function deriveTraceId(requestId: string): string {
  // Ticket 44 fast path: minted UUIDs / 32-hex trace ids are unique per
  // request, so the cache could never hit — and paid a get/set plus three
  // scans per miss. Their hex is the trace id directly (dash-strip only).
  if (UUID_SHAPE_RE.test(requestId) || TRACE_ID_SHAPE_RE.test(requestId)) {
    const hex = requestId.toLowerCase().replace(/-/g, '')
    if (!/^0+$/.test(hex)) return hex
    // All-zero: fall through to the hash fallback (uncached).
  } else {
    const cached = traceIdCache.get(requestId)
    if (cached) return cached
  }
  let hex = requestId.toLowerCase().replace(/-/g, '').replace(/[^0-9a-f]/g, '')
  if (hex.length === 0) {
    hex = fnv1aHex(requestId)
  }
  // traceId is hex-only from here on, so a plain zero-run test suffices.
  let traceId = hex.padEnd(32, '0').slice(0, 32)
  if (/^0+$/.test(traceId)) {
    const hash = fnv1aHex(requestId)
    traceId = (hash + hash + hash + hash).slice(0, 32)
    if (/^0+$/.test(traceId)) traceId = `${traceId.slice(0, 31)}1`
  }
  // Cache only exotic shapes (the fast path never reaches here with a hit
  // candidate); evict the oldest entry instead of clear()-ing every
  // still-live baseline at the cap.
  if (UUID_SHAPE_RE.test(requestId) || TRACE_ID_SHAPE_RE.test(requestId)) {
    return traceId
  }
  if (traceIdCache.size >= TRACE_ID_CACHE_MAX) {
    const oldest = traceIdCache.keys().next().value
    if (oldest !== undefined) traceIdCache.delete(oldest)
  }
  traceIdCache.set(requestId, traceId)
  return traceId
}

let spanCounter = 0

export function buildTraceparent(requestId: string): string {
  const traceId = deriveTraceId(requestId)
  // Ticket 44: span ids need only per-call uniqueness — a counter-seeded
  // hash pair is far cheaper than a fresh crypto.randomUUID() per request.
  const seq = spanCounter++
  let spanId = (fnv1aHex(`${traceId}:${seq}`) + fnv1aHex(`${seq}:${traceId}`)).slice(0, 16)
  if (/^0+$/.test(spanId)) spanId = `${spanId.slice(0, 15)}1`
  return `00-${traceId}-${spanId}-01`
}

export function createTraceparentHeader(traceId: string): string {
  return buildTraceparent(traceId)
}

function hasHeadersSetMethod(
  value: unknown
): value is { set: (key: string, value: string) => void } {
  return (
    typeof value === 'object' && value !== null && 'set' in value && typeof value.set === 'function'
  )
}
