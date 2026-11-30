/**
 * Single source of truth for pagination input handling.
 *
 * Drizzle omits the `LIMIT` clause entirely for a negative or NaN expression
 * (`.limit(-1)` / `.limit(NaN)` emit no SQL at all), so an un-clamped page size
 * does not fail a query — it silently turns it into a full-table scan that
 * additionally gets cached as a public snapshot. Every dynamic `limit`/`offset`
 * in the API must therefore be floored, capped and floored-to-integer here
 * rather than re-typed per repository.
 */

/** `page * perPage` ceiling: deep-offset scans are not allowed to reach the far end of a table. */
export const MAX_PAGE_WINDOW = 10000

export const DEFAULT_PER_PAGE = 20
export const MAX_PER_PAGE = 100

/**
 * Parse a query-string value into a positive integer, or `undefined` when the
 * value is absent or unusable, so the caller can keep its own default rather
 * than reaching the repository with `NaN`.
 */
export function parseOptionalPositiveInt(value: string | undefined): number | undefined {
  if (!value) return undefined
  const parsed = Number.parseInt(value, 10)
  return Number.isNaN(parsed) || parsed < 1 ? undefined : parsed
}

/** Same contract as above, with the default inlined for call sites that just need a number. */
export function parsePositiveInt(value: string | undefined, fallback: number): number {
  return parseOptionalPositiveInt(value) ?? fallback
}

/**
 * Floor/cap a numeric page size: non-finite input becomes `fallback`, fractions
 * are floored (SQLite rejects a non-integer LIMIT expression), and the result is
 * clamped to `[1, cap]`. A `0` request is treated as "unspecified" rather than
 * "give me nothing" — callers that need a real zero-limit path (e.g. the outbox
 * relay contract) clamp their own bound instead of using this.
 */
export function clampPerPage(
  value: number | undefined,
  fallback = DEFAULT_PER_PAGE,
  cap = MAX_PER_PAGE
): number {
  const perPage = Number.isFinite(value) ? Math.floor(value as number) : fallback
  return Math.min(cap, Math.max(1, perPage || fallback))
}

/**
 * Bound a page number against a page size so the derived offset stays inside
 * `MAX_PAGE_WINDOW` rows. Non-finite input falls back to page 1.
 */
export function clampPage(page: number | undefined, perPage: number, windowMax = MAX_PAGE_WINDOW): number {
  const safePage = Number.isFinite(page) ? Math.floor(page as number) : 1
  const maxPage = Math.max(1, Math.floor(windowMax / Math.max(1, perPage)))
  return Math.min(Math.max(1, safePage || 1), maxPage)
}

/**
 * Repository-side row bound for callers that pass a number straight from a
 * service or an admin query (`Math.min(cap, Math.max(1, …))` written once).
 * Unlike `clampPerPage` this preserves a literal `0` request as the minimum of
 * one row, because several internal sweeps ask for the smallest possible batch
 * on purpose; a page size from a user query has no such meaning.
 */
export function clampCount(value: number | undefined, fallback: number, cap: number): number {
  const count = Number.isFinite(value) ? Math.floor(value as number) : fallback
  return Math.min(cap, Math.max(1, count))
}
