import { describe, expect, it } from 'bun:test'
import { ApiClientError } from './api-error'
import { MAX_QUERY_RETRIES, shouldRetryQuery } from './query-retry'

const apiError = (status?: number) => new ApiClientError({ status, message: 'boom' })

describe('shouldRetryQuery', () => {
  it('never retries 4xx client errors (400/401/403/404/429)', () => {
    for (const status of [400, 401, 403, 404, 409, 422, 429]) {
      expect(shouldRetryQuery(0, apiError(status))).toBe(false)
    }
  })

  it('does not retry ApiClientError without a status', () => {
    expect(shouldRetryQuery(0, apiError(undefined))).toBe(false)
  })

  it('retries 5xx server errors up to the max', () => {
    for (const status of [500, 502, 503]) {
      expect(shouldRetryQuery(0, apiError(status))).toBe(true)
      expect(shouldRetryQuery(1, apiError(status))).toBe(true)
      expect(shouldRetryQuery(MAX_QUERY_RETRIES, apiError(status))).toBe(false)
    }
  })

  it('retries network/unknown errors up to the max', () => {
    expect(shouldRetryQuery(0, new TypeError('Failed to fetch'))).toBe(true)
    expect(shouldRetryQuery(1, new Error('network down'))).toBe(true)
    expect(shouldRetryQuery(MAX_QUERY_RETRIES, new Error('network down'))).toBe(false)
  })

  it('caps total retries at 2', () => {
    expect(MAX_QUERY_RETRIES).toBe(2)
    expect(shouldRetryQuery(2, new Error('x'))).toBe(false)
    expect(shouldRetryQuery(3, new Error('x'))).toBe(false)
  })
})