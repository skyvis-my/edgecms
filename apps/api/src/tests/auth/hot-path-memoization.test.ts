/**
 * Regression tests: hot-path memoization + dev-gated CORS seed.
 *
 * parseSuperAdminEmails is memoized by raw env string; the admin CORS
 * default seed only includes the localhost dev origin in dev/test
 * environments (never production), and outside dev only an https BASE_URL.
 */

import { describe, expect, it, mock } from 'bun:test'

mock.module('cloudflare:workers', () => ({ env: {} }))

const { adminCorsDefaultOrigins, buildHstsHeader } = await import(
  `../../auth/cors?bypass=${Date.now()}`
)
const { parseSuperAdminEmails } = await import(`../../auth/super-admin?bypass=${Date.now() + 1}`)

describe('parseSuperAdminEmails memoization', () => {
  it('parses, dedupes, and normalizes case/whitespace', () => {
    expect(parseSuperAdminEmails(' Admin@Example.com ,admin@example.com, ops@example.com ')).toEqual(
      ['admin@example.com', 'ops@example.com']
    )
    expect(parseSuperAdminEmails(undefined)).toEqual([])
    expect(parseSuperAdminEmails('')).toEqual([])
  })

  it('returns a stable result for the same raw string', () => {
    const raw = 'root@example.com'
    expect(parseSuperAdminEmails(raw)).toBe(parseSuperAdminEmails(raw))
  })
})

describe('adminCorsDefaultOrigins dev-gated seed', () => {
  it('seeds the localhost dev origin only in development', () => {
    expect(adminCorsDefaultOrigins({ ENVIRONMENT: 'development' })).toContain(
      'http://localhost:5173'
    )
    expect(adminCorsDefaultOrigins({ ENVIRONMENT: 'dev' })).toContain('http://localhost:5173')
    expect(adminCorsDefaultOrigins({ ENVIRONMENT: 'test' })).toContain('http://localhost:5173')
  })

  it('never seeds localhost in production', () => {
    expect(adminCorsDefaultOrigins({ ENVIRONMENT: 'production' })).toEqual([])
    expect(adminCorsDefaultOrigins({})).toEqual([])
  })

  it('seeds an https BASE_URL outside dev, but not an http one', () => {
    expect(
      adminCorsDefaultOrigins({ ENVIRONMENT: 'production', BASE_URL: 'https://app.example.com' })
    ).toEqual(['https://app.example.com'])
    expect(
      adminCorsDefaultOrigins({ ENVIRONMENT: 'production', BASE_URL: 'http://localhost:3000' })
    ).toEqual([])
  })

  it('includes BASE_URL alongside localhost in development', () => {
    expect(
      adminCorsDefaultOrigins({ ENVIRONMENT: 'development', BASE_URL: 'https://app.example.com' })
    ).toEqual(['http://localhost:5173', 'https://app.example.com'])
  })
})

describe('buildHstsHeader behavior', () => {
  it('builds from env and rejects invalid preload combos', () => {
    expect(buildHstsHeader({ HSTS_MAX_AGE_SECONDS: '60' })).toBe('max-age=60')
    expect(buildHstsHeader({})).toBeUndefined()
    expect(() =>
      buildHstsHeader({ HSTS_MAX_AGE_SECONDS: '60', HSTS_PRELOAD: 'true' })
    ).toThrow()
  })
})
