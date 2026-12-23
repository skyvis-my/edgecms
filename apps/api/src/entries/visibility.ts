import { eq, gt, inArray, isNotNull, isNull, lte, or } from 'drizzle-orm'
import type { SQL } from 'drizzle-orm'
import { entries } from '@/database/schema'
import { publicEntryStatuses } from '@/shared/schemas/entry'

/**
 * Public-visibility SQL conditions (shared by the public read path and the
 * RAG DB fallback, which must honor the same publish windows in SQL).
 *
 * Lives in its own module so consumers that import it do not drag the whole
 * entries repository surface (and its test mocks) along.
 */
export function buildPublicVisibilityConditions(now: string): SQL[] {
  return [
    inArray(entries.status, publicEntryStatuses),
    // 'scheduled' is a public status so a late scheduler cannot hide content that
    // is due, but that only makes sense with a date to be due against. A row at
    // 'scheduled' with no publishAt is producible from the admin REST PUT (which
    // takes `status` and no date) and would otherwise go public on save. Only a
    // 'published' row may have no publishAt, meaning publish-immediately.
    or(eq(entries.status, 'published'), isNotNull(entries.publishAt))!,
    or(isNull(entries.publishAt), lte(entries.publishAt, now))!,
    or(isNull(entries.unpublishAt), gt(entries.unpublishAt, now))!,
  ]
}
