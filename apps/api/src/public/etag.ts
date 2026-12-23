function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object'
}

function entryMarker(entry: Record<string, unknown>): string {
  return `${String(entry.id ?? '')}:${String(entry.updatedAt ?? entry.version ?? '')}`
}

function listEntryMarker(item: unknown): string {
  if (isRecord(item)) {
    return `${item.id ?? ''}:${item.updatedAt ?? item.version ?? ''}`
  }
  return String(item ?? '')
}

function entriesMarker(entries: unknown[], total: unknown): string {
  const itemKeys = entries.map(listEntryMarker).join(',')
  return `${total ?? entries.length}:${itemKeys}`
}

function jsonMarker(record: Record<string, unknown>): string {
  try {
    return JSON.stringify(record)
  } catch {
    return ''
  }
}

function objectMarker(record: Record<string, unknown>): string {
  // R42 PE-175: never short-circuit on generatedAt — it is regenerated
  // per request, so the ETag would differ even for identical content
  // and conditional GETs could never 304.
  // PE-248: a populate-truncated (degraded) payload must not share an
  // ETag with the complete one — a 304 would keep the degraded body.
  const truncSuffix = record.populateTruncated === true ? ':truncated' : ''
  if (isRecord(record.entry)) {
    return entryMarker(record.entry) + truncSuffix
  }
  if (Array.isArray(record.entries)) {
    return entriesMarker(record.entries, record.total) + truncSuffix
  }
  if (Array.isArray(record)) return jsonMarker(record)
  const { generatedAt: _generatedAt, ...rest } = record
  return jsonMarker(rest)
}

function payloadMarker(payload: unknown): string {
  if (isRecord(payload)) {
    return objectMarker(payload)
  }
  return String(payload ?? '')
}

export function generateWeakETag(tag: string, payload: unknown): string {
  const str = `${tag}:${payloadMarker(payload)}`
  let h = 0x811c9dc5
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  const hex = (h >>> 0).toString(16)
  return `W/"${hex}"`
}
