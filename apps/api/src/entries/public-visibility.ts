
import { publicEntryStatuses } from '@/shared/schemas/entry'
export type PublicVisibilityEntry = {
  status: string
  publishAt?: string | null
  unpublishAt?: string | null
}

export function isEntryVisibleAtRequestTime(
  entry: PublicVisibilityEntry,
  nowIso: string = new Date().toISOString()
): boolean {
  if (!(publicEntryStatuses as readonly string[]).includes(entry.status)) {
    return false
  }

  // Mirrors buildPublicVisibilityConditions (entries/visibility.ts): a
  // 'scheduled' row with no publishAt has no window to be due against, and
  // the admin REST PUT can produce that state. publishAt && alone would let
  // it through, desynchronising this copy from the SQL predicate that hides it.
  if (entry.status === 'scheduled' && !entry.publishAt) {
    return false
  }

  if (entry.publishAt && entry.publishAt > nowIso) {
    return false
  }

  if (entry.unpublishAt && entry.unpublishAt <= nowIso) {
    return false
  }

  return true
}
