import { describe, expect, it } from 'bun:test'
import {
  hasSessionCredentials,
  requiresCsrf,
  requiresCsrfForRequest,
} from './csrf.middleware'

function requestWithCookie(method: string, cookie?: string): Request {
  return new Request('http://localhost/api/tenants/acme/api/entries', {
    method,
    headers: cookie ? { cookie } : {},
  })
}

describe('CSRF coverage for credentialed unsafe requests (regression)', () => {
  it('requires CSRF on non-admin unsafe paths when a session cookie is present', () => {
    const request = requestWithCookie('POST', 'better-auth.session_token=abc123')
    expect(hasSessionCredentials(request)).toBe(true)
    expect(requiresCsrfForRequest(request, '/api/tenants/acme/api/entries', 'POST')).toBe(true)
    expect(requiresCsrfForRequest(request, '/api/sync/pull', 'POST')).toBe(true)
    expect(requiresCsrfForRequest(request, '/api/graphql', 'POST')).toBe(true)
  })

  it('detects the secure-prefixed session cookie', () => {
    const request = requestWithCookie('DELETE', '__Secure-better-auth.session_token=abc123')
    expect(hasSessionCredentials(request)).toBe(true)
    expect(requiresCsrfForRequest(request, '/api/some/path', 'DELETE')).toBe(true)
  })

  it('does not require CSRF on non-admin unsafe paths without session credentials', () => {
    const anonymous = requestWithCookie('POST')
    expect(hasSessionCredentials(anonymous)).toBe(false)
    expect(requiresCsrfForRequest(anonymous, '/api/sync/pull', 'POST')).toBe(false)

    const unrelatedCookie = requestWithCookie('POST', 'csrf_token=xyz; other=1')
    expect(hasSessionCredentials(unrelatedCookie)).toBe(false)
    expect(requiresCsrfForRequest(unrelatedCookie, '/api/sync/pull', 'POST')).toBe(false)
  })

  it('does not match lookalike cookie names', () => {
    const request = requestWithCookie('POST', 'better-auth.session_token_other=abc')
    expect(hasSessionCredentials(request)).toBe(false)
  })

  it('never requires CSRF for safe methods even with session credentials', () => {
    const request = requestWithCookie('GET', 'better-auth.session_token=abc123')
    expect(requiresCsrfForRequest(request, '/api/admin/entries', 'GET')).toBe(false)
    expect(requiresCsrfForRequest(request, '/api/sync/pull', 'HEAD')).toBe(false)
    expect(requiresCsrfForRequest(request, '/api/sync/pull', 'OPTIONS')).toBe(false)
  })

  it('keeps the legacy admin-path rule regardless of credentials', () => {
    const anonymous = requestWithCookie('POST')
    expect(requiresCsrfForRequest(anonymous, '/api/admin/entries', 'POST')).toBe(true)
    // Path-only semantics of requiresCsrf are unchanged.
    expect(requiresCsrf('/api/admin/entries', 'POST')).toBe(true)
    expect(requiresCsrf('/api/auth/login', 'POST')).toBe(false)
    expect(requiresCsrf('/api/health', 'POST')).toBe(false)
  })
})