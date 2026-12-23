import { ApiClientError } from './api-error'

/** Maximum number of retries (i.e. up to 3 total attempts). */
export const MAX_QUERY_RETRIES = 2

/**
 * Query retry policy: retry only transient failures (MAIN parity).
 * - Non-ApiClientError failures are considered transient and retried.
 * - ApiClientError is retried only for 5xx server errors.
 * - 4xx client errors are never retried: refetching cannot fix them.
 */
export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  if (failureCount >= MAX_QUERY_RETRIES) return false
  if (error instanceof ApiClientError) {
    const status = error.status ?? 0
    return status >= 500
  }
  return true
}
