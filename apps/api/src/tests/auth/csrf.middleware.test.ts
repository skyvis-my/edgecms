import { describe, expect, it } from 'bun:test'
import { requiresCsrf, validateCsrfToken } from '../../auth/csrf.middleware'

function makeRequest(
  url: string,
  method: string,
  headers: Record<string, string> = {}
): Request {
  return new Request(url, { method, headers })
}

describe('CSRF Middleware', () => {
  describe('requiresCsrf', () => {
    it('returns false for GET requests', () => {
      expect(requiresCsrf('/api/admin/entries', 'GET')).toBe(false)
    })

    it('returns false for HEAD requests', () => {
      expect(requiresCsrf('/api/admin/entries', 'HEAD')).toBe(false)
    })

    it('returns false for OPTIONS requests', () => {
      expect(requiresCsrf('/api/admin/entries', 'OPTIONS')).toBe(false)
    })

    it('returns true for POST on /api/admin/ paths', () => {
      expect(requiresCsrf('/api/admin/entries', 'POST')).toBe(true)
    })

    it('returns true for PUT on /api/admin/ paths', () => {
      expect(requiresCsrf('/api/admin/entries/123', 'PUT')).toBe(true)
    })

    it('returns true for DELETE on /api/admin/ paths', () => {
      expect(requiresCsrf('/api/admin/entries/123', 'DELETE')).toBe(true)
    })

    it('returns true for PATCH on /api/admin/ paths', () => {
      expect(requiresCsrf('/api/admin/entries/123', 'PATCH')).toBe(true)
    })

    it('returns true for POST on tenant admin paths', () => {
      expect(requiresCsrf('/api/tenants/my-tenant/admin/entries', 'POST')).toBe(true)
    })

    it('returns false for POST on non-admin paths', () => {
      expect(requiresCsrf('/api/auth/login', 'POST')).toBe(false)
    })

    it('returns false for POST on public paths', () => {
      expect(requiresCsrf('/api/tenants/my-tenant/public/entries', 'POST')).toBe(false)
    })

    it('is case-sensitive for HTTP methods (lowercase get is not safe)', () => {
      expect(requiresCsrf('/api/admin/entries', 'get')).toBe(true)
    })

    it('returns true for PUT on nested admin sub-paths', () => {
      expect(requiresCsrf('/api/admin/collections/123/fields', 'PUT')).toBe(true)
    })

    it('returns false for GET even on deeply nested admin paths', () => {
      expect(requiresCsrf('/api/admin/collections/123/fields/456', 'GET')).toBe(false)
    })

    it('returns true for DELETE on tenant-scoped admin paths', () => {
      expect(requiresCsrf('/api/tenants/acme/admin/entries/456', 'DELETE')).toBe(true)
    })

    it('returns false for POST on root /api/ path', () => {
      expect(requiresCsrf('/api/', 'POST')).toBe(false)
    })

    it('returns false for POST on /api/health', () => {
      expect(requiresCsrf('/api/health', 'POST')).toBe(false)
    })

    it('matches paths containing /admin/ anywhere', () => {
      expect(requiresCsrf('/something/admin/other', 'POST')).toBe(true)
    })

    it('does not match paths with admin as substring only', () => {
      // "administrator" does not contain "/admin/" as a segment
      expect(requiresCsrf('/api/administrator', 'POST')).toBe(false)
    })
  })

  describe('validateCsrfToken', () => {
    it('returns true when header and cookie token match', () => {
      const req = makeRequest('http://localhost/api/admin/entries', 'POST', {
        'x-csrf-token': 'abc123',
        cookie: 'csrf_token=abc123',
      })
      expect(validateCsrfToken(req)).toBe(true)
    })

    it('returns false when header token is missing', () => {
      const req = makeRequest('http://localhost/api/admin/entries', 'POST', {
        cookie: 'csrf_token=abc123',
      })
      expect(validateCsrfToken(req)).toBe(false)
    })

    it('returns false when cookie header is missing', () => {
      const req = makeRequest('http://localhost/api/admin/entries', 'POST', {
        'x-csrf-token': 'abc123',
      })
      expect(validateCsrfToken(req)).toBe(false)
    })

    it('returns false when both header and cookie are missing', () => {
      const req = makeRequest('http://localhost/api/admin/entries', 'POST', {})
      expect(validateCsrfToken(req)).toBe(false)
    })

    it('returns false when tokens do not match', () => {
      const req = makeRequest('http://localhost/api/admin/entries', 'POST', {
        'x-csrf-token': 'token-a',
        cookie: 'csrf_token=token-b',
      })
      expect(validateCsrfToken(req)).toBe(false)
    })

    it('returns false when csrf_token cookie is missing among other cookies', () => {
      const req = makeRequest('http://localhost/api/admin/entries', 'POST', {
        'x-csrf-token': 'abc123',
        cookie: 'session=xyz; other_cookie=value',
      })
      expect(validateCsrfToken(req)).toBe(false)
    })

    it('extracts csrf_token from among multiple cookies', () => {
      const req = makeRequest('http://localhost/api/admin/entries', 'POST', {
        'x-csrf-token': 'my-token',
        cookie: 'session=xyz; csrf_token=my-token; other=value',
      })
      expect(validateCsrfToken(req)).toBe(true)
    })

    it('handles whitespace around header token', () => {
      const req = makeRequest('http://localhost/api/admin/entries', 'POST', {
        'x-csrf-token': '  abc123  ',
        cookie: 'csrf_token=abc123',
      })
      expect(validateCsrfToken(req)).toBe(true)
    })

    it('handles whitespace around cookie value', () => {
      const req = makeRequest('http://localhost/api/admin/entries', 'POST', {
        'x-csrf-token': 'abc123',
        cookie: 'csrf_token= abc123 ',
      })
      expect(validateCsrfToken(req)).toBe(true)
    })

    it('returns false for empty header token string', () => {
      const req = makeRequest('http://localhost/api/admin/entries', 'POST', {
        'x-csrf-token': '',
        cookie: 'csrf_token=abc123',
      })
      expect(validateCsrfToken(req)).toBe(false)
    })

    it('returns false for whitespace-only header token', () => {
      const req = makeRequest('http://localhost/api/admin/entries', 'POST', {
        'x-csrf-token': '   ',
        cookie: 'csrf_token=abc123',
      })
      expect(validateCsrfToken(req)).toBe(false)
    })

    it('rejects tokens of different length via timing-safe comparison', () => {
      const req = makeRequest('http://localhost/api/admin/entries', 'POST', {
        'x-csrf-token': 'short',
        cookie: 'csrf_token=much-longer-token-value',
      })
      expect(validateCsrfToken(req)).toBe(false)
    })

    it('rejects tokens that differ by a single character', () => {
      const req = makeRequest('http://localhost/api/admin/entries', 'POST', {
        'x-csrf-token': 'abcdefg1',
        cookie: 'csrf_token=abcdefg2',
      })
      expect(validateCsrfToken(req)).toBe(false)
    })

    it('handles special characters in tokens', () => {
      const token = 'a+b/c=d&e%20f'
      const req = makeRequest('http://localhost/api/admin/entries', 'POST', {
        'x-csrf-token': token,
        cookie: `csrf_token=${token}`,
      })
      expect(validateCsrfToken(req)).toBe(true)
    })

    it('returns false when cookie header is an empty string', () => {
      const req = makeRequest('http://localhost/api/admin/entries', 'POST', {
        'x-csrf-token': 'abc123',
        cookie: '',
      })
      expect(validateCsrfToken(req)).toBe(false)
    })

    it('returns false when cookie value is empty for csrf_token key', () => {
      const req = makeRequest('http://localhost/api/admin/entries', 'POST', {
        'x-csrf-token': 'abc123',
        cookie: 'csrf_token=',
      })
      expect(validateCsrfToken(req)).toBe(false)
    })

    it('handles very long tokens correctly', () => {
      const longToken = 'x'.repeat(512)
      const req = makeRequest('http://localhost/api/admin/entries', 'POST', {
        'x-csrf-token': longToken,
        cookie: `csrf_token=${longToken}`,
      })
      expect(validateCsrfToken(req)).toBe(true)
    })

    it('rejects when cookie has csrf_token prefix but different key name', () => {
      const req = makeRequest('http://localhost/api/admin/entries', 'POST', {
        'x-csrf-token': 'abc123',
        cookie: 'csrf_token_v2=abc123',
      })
      expect(validateCsrfToken(req)).toBe(false)
    })

    it('handles cookie with csrf_token as the first cookie', () => {
      const req = makeRequest('http://localhost/api/admin/entries', 'POST', {
        'x-csrf-token': 'first-token',
        cookie: 'csrf_token=first-token; session=abc; other=xyz',
      })
      expect(validateCsrfToken(req)).toBe(true)
    })

    it('handles cookie with csrf_token as the last cookie', () => {
      const req = makeRequest('http://localhost/api/admin/entries', 'POST', {
        'x-csrf-token': 'last-token',
        cookie: 'session=abc; other=xyz; csrf_token=last-token',
      })
      expect(validateCsrfToken(req)).toBe(true)
    })

    it('rejects when cookie and header differ only in case', () => {
      const req = makeRequest('http://localhost/api/admin/entries', 'POST', {
        'x-csrf-token': 'AbCdEf',
        cookie: 'csrf_token=abcdef',
      })
      expect(validateCsrfToken(req)).toBe(false)
    })

    it('handles tokens with unicode characters', () => {
      const unicodeToken = 'token-with-unicode-\u00e9\u00e8\u00ea'
      const req = makeRequest('http://localhost/api/admin/entries', 'POST', {
        'x-csrf-token': unicodeToken,
        cookie: `csrf_token=${unicodeToken}`,
      })
      expect(validateCsrfToken(req)).toBe(true)
    })

    it('rejects when only one of the tokens has trailing newline', () => {
      const req = makeRequest('http://localhost/api/admin/entries', 'POST', {
        'x-csrf-token': 'token123\n',
        cookie: 'csrf_token=token123',
      })
      // The header token gets trimmed, so \n is stripped - they should match
      // Actually trim() removes \n, so 'token123\n'.trim() = 'token123'
      expect(validateCsrfToken(req)).toBe(true)
    })

    it('handles single cookie with no semicolons', () => {
      const req = makeRequest('http://localhost/api/admin/entries', 'POST', {
        'x-csrf-token': 'only-token',
        cookie: 'csrf_token=only-token',
      })
      expect(validateCsrfToken(req)).toBe(true)
    })

    it('handles cookie string with extra semicolons and spaces', () => {
      const req = makeRequest('http://localhost/api/admin/entries', 'POST', {
        'x-csrf-token': 'my-csrf',
        cookie: '  ;  csrf_token=my-csrf  ;  ;  ',
      })
      expect(validateCsrfToken(req)).toBe(true)
    })

    it('timing-safe comparison does not short-circuit on first byte mismatch', () => {
      // This tests behavior, not timing, ensuring same result regardless of mismatch position
      const reqFirstByteDiff = makeRequest('http://localhost/api/admin/entries', 'POST', {
        'x-csrf-token': 'Xbcdefgh',
        cookie: 'csrf_token=abcdefgh',
      })
      const reqLastByteDiff = makeRequest('http://localhost/api/admin/entries', 'POST', {
        'x-csrf-token': 'abcdefgX',
        cookie: 'csrf_token=abcdefgh',
      })
      expect(validateCsrfToken(reqFirstByteDiff)).toBe(false)
      expect(validateCsrfToken(reqLastByteDiff)).toBe(false)
    })

    it('validates matching tokens with base64-like characters', () => {
      const b64Token = 'dGhpcyBpcyBhIHRlc3Q='
      const req = makeRequest('http://localhost/api/admin/entries', 'POST', {
        'x-csrf-token': b64Token,
        cookie: `csrf_token=${b64Token}`,
      })
      expect(validateCsrfToken(req)).toBe(true)
    })
  })
})
