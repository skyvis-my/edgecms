import { describe, expect, it } from 'bun:test'
import { getSafeRedirectPath } from './redirect'
import { redirectSearchSchema } from './redirect-search-schema'

/** Same-origin relative paths must survive byte-for-byte (query + fragment included). */
const SAFE_PATHS = [
  '/',
  '/dashboard',
  '/entries?tab=history#top',
  '/tenants/acme/admin/entries?a=1#frag',
  '/a/b/c?x=1&y=2',
  '/path_with-dash.2~tilde',
  '/otp?code=123456',
]

/** [label, hostile value] — every one must be rejected by both the function and the schema. */
const HOSTILE_VALUES: Array<[string, unknown]> = [
  ['protocol-relative', '//evil.com'],
  ['protocol-relative with path', '//evil.com/x'],
  ['backslash origin escape', '/\\evil.com'],
  ['leading backslash', '\\\\evil.com'],
  ['absolute https', 'https://evil.com'],
  ['absolute http with path', 'http://evil.com/path'],
  ['same-origin absolute', 'http://localhost:5173/dashboard'],
  ['javascript scheme', 'javascript:alert(1)'],
  ['data uri', 'data:text/html;base64,PHNjcmlwdD4='],
  ['ftp scheme', 'ftp://evil.com'],
  ['bare host path', 'evil.com/path'],
  ['relative dot-dot', '../evil'],
  ['tab inside', '/a\tb'],
  ['newline inside', '/a\nb'],
  ['carriage return inside', '/a\r\nb'],
  ['vertical tab inside', '/a\u000bb'],
  ['null byte prefix', '/\u0000evil'],
  ['unit separator 0x1f', '/a\u001fb'],
  ['space inside', '/a b'],
  ['DEL 0x7f', '/a\u007fb'],
  ['leading space, protocol-relative', ' //evil.com'],
  ['leading space, scheme', ' https://evil.com'],
  ['leading space, path', ' /dashboard'],
  ['leading tab', '\t/evil.com'],
  ['trailing newline', '/dashboard\n'],
  ['empty string', ''],
]

const NON_STRING_VALUES: Array<[string, unknown]> = [
  ['undefined', undefined],
  ['null', null],
  ['number', 42],
  ['boolean', true],
  ['array', ['//evil.com']],
  ['object', { toString: () => '/ok' }],
]

describe('getSafeRedirectPath', () => {
  it.each(SAFE_PATHS)('passes same-origin path %s through unchanged', (path) => {
    expect(getSafeRedirectPath(path)).toBe(path)
  })

  it.each(HOSTILE_VALUES)('rejects %s (%j)', (_label, value) => {
    expect(getSafeRedirectPath(value as string)).toBe('/')
  })

  it.each(NON_STRING_VALUES)('falls back to / for non-string input: %s', (_label, value) => {
    expect(getSafeRedirectPath(value as string | undefined)).toBe('/')
  })
})

describe('redirectSearchSchema', () => {
  it.each(SAFE_PATHS)('accepts %s', (path) => {
    expect(redirectSearchSchema.safeParse(path).success).toBe(true)
  })

  it.each(HOSTILE_VALUES)('rejects %s without throwing', (_label, value) => {
    expect(redirectSearchSchema.safeParse(value).success).toBe(false)
  })

  it.each(NON_STRING_VALUES)('rejects non-string input: %s', (_label, value) => {
    expect(redirectSearchSchema.safeParse(value).success).toBe(false)
  })

  it('never disagrees with getSafeRedirectPath (one rule, one answer)', () => {
    const inputs: unknown[] = [
      ...SAFE_PATHS,
      ...HOSTILE_VALUES.map(([, v]) => v),
      ...NON_STRING_VALUES.map(([, v]) => v),
    ]
    for (const input of inputs) {
      expect(redirectSearchSchema.safeParse(input).success).toBe(
        typeof input === 'string' && getSafeRedirectPath(input) === input
      )
    }
  })
})
