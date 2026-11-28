/**
 * Shared HTTP conditional-request and byte-range validators for the public
 * delivery plane. Previously duplicated (byte-identical) between
 * public.controller.ts and public.service.ts — consolidated here so range and
 * If-None-Match / If-Range semantics cannot drift between the fast path
 * (pre-rendered variant) and the service path (R2 original/fallback).
 *
 * Behaviour is unchanged from the copies; RFC 7233 references are preserved.
 */

/**
 * Weak-comparison If-None-Match match per RFC 9110 §8.8.3.4:
 * `*` matches, weak/strong tags compare after removing the `W/` prefix and quotes.
 */
export function isIfNoneMatch(headerValue: string | null | undefined, etag: string): boolean {
  if (!headerValue || !etag) return false
  const trimmed = headerValue.trim()
  if (trimmed === '*' || trimmed === 'W/"*"') return true
  const candidates = trimmed.split(',').map((c) => c.trim())
  const normalizedEtag = etag.replace(/^W\//, '').replace(/"/g, '')
  for (const candidate of candidates) {
    if (!candidate) continue
    if (candidate === '*' || candidate === 'W/"*"') return true
    const normalizedCandidate = candidate.replace(/^W\//, '').replace(/"/g, '')
    if (candidate === etag || normalizedCandidate === normalizedEtag) {
      return true
    }
  }
  return false
}

/**
 * Strong-comparison If-Range validator.
 * RFC 7233 §3.2: An entity-tag validator in If-Range MUST use strong comparison.
 * Weak entity-tags cannot be used with If-Range.
 */
function isIfRangeMatch(
  ifRangeHeader: string | null | undefined,
  etag: string | undefined
): boolean {
  if (!ifRangeHeader || !etag) return false
  const trimmed = ifRangeHeader.trim()
  // RFC 7233 §3.2: An entity-tag validator in If-Range MUST use strong comparison.
  // Weak entity-tags cannot be used with If-Range.
  if (trimmed.startsWith('W/') || etag.startsWith('W/')) return false
  const cleanIfRange = trimmed.replace(/^"/, '').replace(/"$/, '')
  const cleanEtag = etag.replace(/^"/, '').replace(/"$/, '')
  return cleanIfRange === cleanEtag
}

/**
 * Parse a single `bytes=` range spec. Supports open-ended
 * (`bytes=N-`, `bytes=-N`) forms; returns null for anything unsatisfiable or
 * multi-range callers should have filtered out before calling.
 */
function parseRangeHeader(
  rangeHeader: string,
  total: number
): { start: number; end: number } | null {
  if (total <= 0) return null
  const match = /^bytes\s*=\s*(\d*)\s*-\s*(\d*)$/.exec(rangeHeader.trim())
  if (!match) return null
  const [, startStr, endStr] = match
  if (!startStr && !endStr) return null
  if (!startStr) {
    const suffix = Number.parseInt(endStr as string, 10)
    if (!Number.isFinite(suffix) || suffix <= 0) return null
    if (suffix >= total) return { start: 0, end: total - 1 }
    return { start: total - suffix, end: total - 1 }
  }
  const start = Number.parseInt(startStr as string, 10)
  if (!Number.isFinite(start) || start < 0 || start >= total) return null
  if (!endStr) return { start, end: total - 1 }
  const end = Number.parseInt(endStr as string, 10)
  if (!Number.isFinite(end) || end < start) return null
  return { start, end: Math.min(end, total - 1) }
}

/**
 * 304 Not Modified for immutable asset variants. Both the controller fast
 * path and the service R2 path previously built this header set inline,
 * identically.
 */
export function buildImmutableNotModifiedResponse(cacheTag: string, etag: string): Response {
  return new Response(null, {
    status: 304,
    headers: {
      'Cache-Control': 'public, max-age=31536000, immutable',
      'CDN-Cache-Control': 'public, max-age=31536000',
      'Vary': 'Accept',
      'Accept-Ranges': 'bytes',
      'Cache-Tag': cacheTag,
      ETag: etag,
    },
  })
}

/**
 * Serve a Range request against an R2-style object, shared by the
 * assets fast path in public.controller and the R2 fallback in public.service
 * (the 206/416/full-fallthrough semantics of both copies were identical).
 *
 * Returns a Response (206 Partial Content or 416 Range Not Satisfiable) when
 * the range is served, or null when the caller must serve the full
 * representation (unknown range unit, If-Range validator mismatch, multipart
 * ranges, unknown total size, or the sliced object read returned no body) —
 * per RFC 7233 §3.1/§3.2.
 */
export async function serveByteRangeRequest(params: {
  rangeHeader: string
  ifRange: string | null | undefined
  etag: string | undefined
  total: unknown
  cacheTag: string
  baseHeaders: Record<string, string>
  getSlice: (offset: number, length: number) => Promise<unknown>
}): Promise<Response | null> {
  const trimmedRange = params.rangeHeader.trim()
  // RFC 7233 §3.1: An origin server MUST ignore a Range header field that contains a range unit it does not understand.
  if (!trimmedRange.startsWith('bytes=')) return null
  // RFC 7233 §3.2: If-Range header evaluation
  const isIfRangeSatisfied = !params.ifRange || !params.etag || isIfRangeMatch(params.ifRange, params.etag)
  if (!isIfRangeSatisfied) return null
  // Check for multipart ranges (comma-separated): ignore if multipart per RFC 7233 §3.1
  const byteRanges = trimmedRange.slice(6).split(',').map((s) => s.trim()).filter(Boolean)
  if (byteRanges.length !== 1) return null
  const total = params.total
  if (typeof total !== 'number' || !Number.isFinite(total) || total < 0) return null

  const range = parseRangeHeader(trimmedRange, total)
  if (!range) {
    return new Response(null, {
      status: 416,
      headers: {
        'Content-Range': `bytes */${total}`,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'public, max-age=31536000, immutable',
        'CDN-Cache-Control': 'public, max-age=31536000',
        'Cache-Tag': params.cacheTag,
        ...(params.etag ? { ETag: params.etag } : {}),
      },
    })
  }

  const ranged = (await params.getSlice(
    range.start,
    range.end - range.start + 1
  )) as { body?: unknown; size?: unknown } | null | undefined
  const body = ranged?.body
  if (!ranged || body === undefined) return null
  const rangedSize = ranged.size
  return new Response(body as unknown as ReadableStream, {
    status: 206,
    headers: {
      ...params.baseHeaders,
      'Content-Range': `bytes ${range.start}-${range.end}/${total}`,
      'Content-Length': String(
        typeof rangedSize === 'number' ? rangedSize : range.end - range.start + 1
      ),
    },
  })
}
