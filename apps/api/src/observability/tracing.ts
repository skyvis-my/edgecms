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

export function isValidInboundRequestId(value: string): boolean {
  return value.length <= 64 && (UUID_SHAPE_RE.test(value) || TRACE_ID_SHAPE_RE.test(value))
}

function deriveRequestId(request: Request): string {
  const traceparent = request.headers.get('traceparent')
  if (traceparent) {
    const match = traceparent.match(TRACEPARENT_REGEX)
    const traceId = match?.[1]
    if (traceId) {
      return traceId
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
export function buildTraceparent(requestId: string): string {
  let hex = requestId.toLowerCase().replace(/-/g, '').replace(/[^0-9a-f]/g, '')
  if (hex.length === 0) {
    hex = fnv1aHex(requestId)
  }
  let traceId = hex.padEnd(32, '0').slice(0, 32)
  if (/^0+$/.test(traceId)) {
    const hash = fnv1aHex(requestId)
    traceId = (hash + hash + hash + hash).slice(0, 32)
    if (/^0+$/.test(traceId)) traceId = `${traceId.slice(0, 31)}1`
  }
  let spanId = crypto.randomUUID().replace(/-/g, '').slice(0, 16)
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
