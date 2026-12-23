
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

function isIfRangeMatch(
  ifRangeHeader: string | null | undefined,
  etag: string | undefined
): boolean {
  if (!ifRangeHeader || !etag) return false
  const trimmed = ifRangeHeader.trim()
  if (trimmed.startsWith('W/') || etag.startsWith('W/')) return false
  const cleanIfRange = trimmed.replace(/^"/, '').replace(/"$/, '')
  const cleanEtag = etag.replace(/^"/, '').replace(/"$/, '')
  return cleanIfRange === cleanEtag
}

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

export function buildImmutableNotModifiedResponse(cacheTag: string, etag: string): Response {
  return new Response(null, {
    status: 304,
    headers: {
      'Cache-Control': 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
      'CDN-Cache-Control': 'public, max-age=31536000',
      'Vary': 'Origin, Accept, x-edgecms-raw-image',
      'Accept-Ranges': 'bytes',
      'Cache-Tag': cacheTag,
      ETag: etag,
    },
  })
}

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
  if (!trimmedRange.startsWith('bytes=')) return null
  const isIfRangeSatisfied = !params.ifRange || !params.etag || isIfRangeMatch(params.ifRange, params.etag)
  if (!isIfRangeSatisfied) return null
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
        'Cache-Control': 'no-store',
        'CDN-Cache-Control': 'no-store',
        'Vary': 'Origin, Accept, x-edgecms-raw-image',
      'X-Content-Type-Options': 'nosniff',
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
  return new Response(body as unknown as ReadableStream, {
    status: 206,
    headers: {
      ...params.baseHeaders,
      'Content-Range': `bytes ${range.start}-${range.end}/${total}`,
      'Content-Length': String(range.end - range.start + 1),
    },
  })
}
