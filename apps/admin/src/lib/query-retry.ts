import { ApiClientError } from './api-error'

/** Maximum number of retries (i.e. up to 3 total attempts). */
export const MAX_QUERY_RETRIES = 2

/**
 * Query retry policy: retry only transient failures.
 *
 * - Non-`ApiClientError` failures (network errors, aborted fetches, parse
 *   errors) are considered transient and retried.
 * - `ApiClientError` is retried only for 5xx server errors.
 * - 4xx client errors (400/401/403/404/429, ...) are never retried:
 *   refetching cannot fix a bad request, an expired session, or a rate limit.
 */
export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  if (failureCount >= MAX_QUERY_RETRIES) return false
  if (error instanceof ApiClientError) {
    const status = error.status ?? 0
    return status >= 500
  }
  return true
}