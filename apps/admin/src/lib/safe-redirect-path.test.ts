import { describe, expect, it } from 'bun:test'
import { redirectPathFromLocation, safeRedirectPath } from './safe-redirect-path'

describe('safeRedirectPath', () => {
  it('keeps same-origin relative paths', () => {
    expect(safeRedirectPath('/entries')).toBe('/entries')
    expect(safeRedirectPath('/tenants/partner/releases?x=1#y')).toBe(
      '/tenants/partner/releases?x=1#y'
    )
  })

  it('rejects protocol-relative and external URLs', () => {
    expect(safeRedirectPath('//evil.example')).toBe('/')
    expect(safeRedirectPath('https://evil.example')).toBe('/')
    expect(safeRedirectPath(undefined)).toBe('/')
    expect(safeRedirectPath('')).toBe('/')
  })

  it('rejects backslash and control-char origin escapes (R42 PE-129)', () => {
    expect(safeRedirectPath('/\\evil.example/phish')).toBe('/')
    expect(safeRedirectPath('/entries\u0000.evil.example')).toBe('/')
    expect(safeRedirectPath('/entries next')).toBe('/')
  })

  it('extracts path from absolute same-origin URLs', () => {
    const original = globalThis.location
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      value: { origin: 'https://edgecms-api-staging.cheongnanfeng.workers.dev' },
    })
    try {
      expect(
        safeRedirectPath(
          'https://edgecms-api-staging.cheongnanfeng.workers.dev/tenants/partner/media?q=1'
        )
      ).toBe('/tenants/partner/media?q=1')
    } finally {
      Object.defineProperty(globalThis, 'location', {
        configurable: true,
        value: original,
      })
    }
  })
})

describe('redirectPathFromLocation', () => {
  it('prefers TanStack href when it is already a path', () => {
    expect(
      redirectPathFromLocation({
        href: '/tenants/partner/releases?tab=history',
        pathname: '/tenants/partner/releases',
      })
    ).toBe('/tenants/partner/releases?tab=history')
  })

  it('builds path+search+hash from searchStr', () => {
    expect(
      redirectPathFromLocation({
        pathname: '/tenants/partner/collections',
        searchStr: '?filter=pages',
        hash: '',
      })
    ).toBe('/tenants/partner/collections?filter=pages')
  })
})
