/**
 * Regression tests: per-request hot-path memoization.
 *
 * buildAdmin/PublicCorsAllowedOrigins, buildHstsHeader, and
 * parseSuperAdminEmails run on (nearly) every request against env-derived
 * config. They are memoized by their raw env inputs:
 * - same inputs return equal results without re-parsing (new URL per origin)
 * - returned origin sets are copies: caller mutation cannot poison the cache
 * - changed inputs recompute
 * - malformed CORS config keeps throwing (never cached), so the app.ts
 *   live-env fallback to the startup snapshot still engages
 */

import { describe, expect, it, mock } from 'bun:test'

mock.module('cloudflare:workers', () => ({ env: {} }))

const { buildAdminCorsAllowedOrigins, buildHstsHeader, buildPublicCorsAllowedOrigins } =
  await import(`../../auth/cors?bypass=${Date.now()}`)
const { parseSuperAdminEmails } = await import(`../../auth/super-admin?bypass=${Date.now() + 1}`)

describe('buildAdminCorsAllowedOrigins memoization', () => {
  it('returns equal sets for equal env inputs across config objects', () => {
    const a = buildAdminCorsAllowedOrigins({
      ADMIN_CORS_ALLOWED_ORIGINS: 'https://admin.example.com',
      ENVIRONMENT: 'production',
    })
    const b = buildAdminCorsAllowedOrigins({
      ADMIN_CORS_ALLOWED_ORIGINS: 'https://admin.example.com',
      ENVIRONMENT: 'production',
    })

    expect(b).toEqual(a)
    expect(b.has('https://admin.example.com')).toBe(true)
  })

  it('caller mutation of a returned set does not poison later calls', () => {
    const first = buildAdminCorsAllowedOrigins({
      ADMIN_CORS_ALLOWED_ORIGINS: 'https://admin.example.com',
      ENVIRONMENT: 'production',
    })
    first.add('https://attacker.example.com')
    first.delete('https://admin.example.com')

    const second = buildAdminCorsAllowedOrigins({
      ADMIN_CORS_ALLOWED_ORIGINS: 'https://admin.example.com',
      ENVIRONMENT: 'production',
    })

    expect(second.has('https://admin.example.com')).toBe(true)
    expect(second.has('https://attacker.example.com')).toBe(false)
  })

  it('recomputes when the configured origins change', () => {
    buildAdminCorsAllowedOrigins({
      ADMIN_CORS_ALLOWED_ORIGINS: 'https://one.example.com',
      ENVIRONMENT: 'production',
    })
    const changed = buildAdminCorsAllowedOrigins({
      ADMIN_CORS_ALLOWED_ORIGINS: 'https://two.example.com',
      ENVIRONMENT: 'production',
    })

    expect(changed.has('https://two.example.com')).toBe(true)
    expect(changed.has('https://one.example.com')).toBe(false)
  })

  it('recomputes when BASE_URL changes the default seed', () => {
    const withBase = buildAdminCorsAllowedOrigins({
      BASE_URL: 'https://app.example.com',
      ENVIRONMENT: 'production',
    })
    expect(withBase.has('https://app.example.com')).toBe(true)

    const withoutBase = buildAdminCorsAllowedOrigins({ ENVIRONMENT: 'production' })
    expect(withoutBase.has('https://app.example.com')).toBe(false)
  })

  it('still throws on malformed origins on repeated calls', () => {
    const bad = { ADMIN_CORS_ALLOWED_ORIGINS: '*', ENVIRONMENT: 'production' }
    expect(() => buildAdminCorsAllowedOrigins(bad)).toThrow('Invalid CORS origin')
    expect(() => buildAdminCorsAllowedOrigins(bad)).toThrow('Invalid CORS origin')
  })
})

describe('buildPublicCorsAllowedOrigins memoization', () => {
  it('memoizes by raw value with copy-on-return', () => {
    const first = buildPublicCorsAllowedOrigins({
      PUBLIC_CORS_ALLOWED_ORIGINS: 'https://pub.example.com',
    })
    first.clear()

    const second = buildPublicCorsAllowedOrigins({
      PUBLIC_CORS_ALLOWED_ORIGINS: 'https://pub.example.com',
    })

    expect(second.has('https://pub.example.com')).toBe(true)
  })
})

describe('buildHstsHeader memoization', () => {
  it('returns the same header for the same env triple', () => {
    const config = {
      HSTS_MAX_AGE_SECONDS: '31536000',
      HSTS_INCLUDE_SUBDOMAINS: 'true',
      HSTS_PRELOAD: 'true',
    }
    expect(buildHstsHeader(config)).toBe(buildHstsHeader({ ...config }))
    expect(buildHstsHeader(config)).toContain('max-age=31536000')
  })

  it('recomputes when inputs change and still throws on invalid combos', () => {
    expect(buildHstsHeader({ HSTS_MAX_AGE_SECONDS: '60' })).toBe('max-age=60')
    expect(buildHstsHeader({})).toBeUndefined()
    expect(() =>
      buildHstsHeader({ HSTS_MAX_AGE_SECONDS: '60', HSTS_PRELOAD: 'true' })
    ).toThrow('HSTS_PRELOAD requires')
    // A throw must not poison the cache for the previous valid inputs.
    expect(buildHstsHeader({ HSTS_MAX_AGE_SECONDS: '60' })).toBe('max-age=60')
  })
})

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
