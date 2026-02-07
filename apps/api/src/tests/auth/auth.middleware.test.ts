import { describe, expect, it } from 'bun:test'
import { requiresCsrf, validateCsrfToken } from '../../auth/csrf.middleware'
import { canMutate, isAdminMutationPath } from '../../auth/rbac'

describe('auth middleware foundations', () => {
  it('blocks non-safe admin mutations unless actor can mutate', () => {
    expect(isAdminMutationPath('/api/admin/entries', 'POST')).toBe(true)
    expect(canMutate('viewer')).toBe(false)
    expect(canMutate('editor')).toBe(true)
  })

  it('requires csrf token on admin write paths', () => {
    const req = new Request('http://localhost/api/admin/entries', {
      method: 'POST',
      headers: {
        'x-csrf-token': 'token-1',
        cookie: 'csrf_token=token-1',
      },
    })

    expect(requiresCsrf('/api/admin/entries', 'POST')).toBe(true)
    expect(validateCsrfToken(req)).toBe(true)
  })

  it('rejects non-empty csrf token when it does not match csrf cookie', () => {
    const req = new Request('http://localhost/api/admin/entries', {
      method: 'POST',
      headers: {
        'x-csrf-token': 'token-1',
        cookie: 'csrf_token=token-2',
      },
    })

    expect(validateCsrfToken(req)).toBe(false)
  })
})
