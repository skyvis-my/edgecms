/**
 * ROUND 5 ROOT — `toServiceResponse` is the single code→status map every admin route
 * funnels through, and it had no branch for `LIMIT_EXCEEDED`. The only producer of that
 * code (`webhooks.service.ts:218`, the per-tenant webhook quota) therefore answered a
 * capacity refusal with `400`, which is what `webhooks.controller.ts:86` passes as its
 * `defaultErrorStatus` — so a client could not tell "you sent me a bad body" from "you
 * have hit a ceiling, retrying with the same body will never work". 429 is the code that
 * means back off; a quota refusal is not a malformed request.
 */
import { describe, expect, it } from 'bun:test'
import { toServiceResponse } from '@/shared/utils/service-response'

function failure(code: string) {
  return { success: false as const, error: { code, message: `${code} message` } }
}

function call(result: ReturnType<typeof failure>, options?: Parameters<typeof toServiceResponse>[2]) {
  const set: { status?: number | string | unknown } = {}
  const returned = toServiceResponse(set, result as never, options)
  return { status: set.status, returned }
}

describe('toServiceResponse code → HTTP status', () => {
  it('maps LIMIT_EXCEEDED to 429 even when the route defaults failures to 400', () => {
    expect(call(failure('LIMIT_EXCEEDED'), { defaultErrorStatus: 400 }).status).toBe(429)
  })

  it('maps LIMIT_EXCEEDED to 429 with no options at all', () => {
    expect(call(failure('LIMIT_EXCEEDED')).status).toBe(429)
  })

  it('still lets a route override the code explicitly', () => {
    expect(
      call(failure('LIMIT_EXCEEDED'), { errorStatusMap: { LIMIT_EXCEEDED: 400 } }).status
    ).toBe(400)
  })

  it('keeps the established mappings for the other known codes', () => {
    expect(call(failure('NOT_FOUND')).status).toBe(404)
    expect(call(failure('CONFLICT')).status).toBe(409)
    expect(call(failure('MANAGED_SCHEMA_IMMUTABLE')).status).toBe(409)
    expect(call(failure('UNAUTHORIZED')).status).toBe(401)
    expect(call(failure('FORBIDDEN')).status).toBe(403)
  })

  it('falls back to the route default for an unknown code, and to 400 without one', () => {
    expect(call(failure('SOMETHING_NEW'), { defaultErrorStatus: 503 }).status).toBe(503)
    expect(call(failure('SOMETHING_NEW')).status).toBe(400)
  })

  it('returns the result untouched, including the error envelope, on a refusal', () => {
    const result = failure('LIMIT_EXCEEDED')
    const { returned } = call(result, { defaultErrorStatus: 400 })

    expect(returned).toBe(result)
    expect((returned as { error: { code: string } }).error.code).toBe('LIMIT_EXCEEDED')
  })
})
