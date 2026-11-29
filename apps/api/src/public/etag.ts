const ENTRIES_MARKER_LIMIT = 25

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
  const itemKeys = entries.slice(0, ENTRIES_MARKER_LIMIT).map(listEntryMarker).join(',')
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
  if (typeof record.generatedAt === 'string') {
    return record.generatedAt
  }
  if (isRecord(record.entry)) {
    return entryMarker(record.entry)
  }
  if (Array.isArray(record.entries)) {
    return entriesMarker(record.entries, record.total)
  }
  return jsonMarker(record)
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
