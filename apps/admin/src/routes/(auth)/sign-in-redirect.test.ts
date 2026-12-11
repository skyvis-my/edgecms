import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'bun:test'
import { redirectSearchSchema } from '@/lib/redirect-search-schema'
import { Route, buildRelativeRedirect } from './sign-in'

type SearchValidator = { safeParse: (input: unknown) => { success: boolean; data?: { redirect?: string } } }
const validateSearch = Route.options.validateSearch as unknown as SearchValidator

/**
 * `_authenticated/route.tsx` and `main.tsx` hand the sign-in route a "where did
 * the user come from" value. The param is relative-only, so an absolute
 * `location.href` used to be rejected outright (and, being the only
 * non-throw-proof validateSearch in the app, it failed route matching).
 */
describe('redirect search param accepts the shape the app actually produces', () => {
  it('a safe relative redirect survives the round trip', () => {
    const location = {
      href: 'http://localhost:5173/tenants/acme/admin/entries?a=1#frag',
      pathname: '/tenants/acme/admin/entries',
      search: '?a=1',
      hash: '#frag',
    }
    const parsed = validateSearch.safeParse({ redirect: buildRelativeRedirect(location) })
    expect(parsed.success).toBe(true)
    expect(parsed.data?.redirect).toBe('/tenants/acme/admin/entries?a=1#frag')
  })

  it('builds a relative path from an absolute href alone', () => {
    expect(
      buildRelativeRedirect({ href: 'https://admin.example.com/admin/users?page=2#top' })
    ).toBe('/admin/users?page=2#top')
  })

  it('builds from the location parts without needing href', () => {
    expect(buildRelativeRedirect({ pathname: '/admin/media', search: '', hash: '' })).toBe(
      '/admin/media'
    )
  })

  it('returns an empty string for a non-relative or off-origin href', () => {
    expect(buildRelativeRedirect({ href: 'javascript:alert(1)' })).toBe('')
    expect(buildRelativeRedirect({ href: '//evil.com/x' })).toBe('')
    expect(buildRelativeRedirect({})).toBe('')
  })
})

describe('redirect search param rejects off-origin values without throwing', () => {
  it.each([
    ['protocol-relative', '//evil.com/x'],
    ['absolute cross-origin', 'https://evil.com/x'],
    ['backslash escape', '/\\evil.com'],
    ['newline', '/a\nb'],
    ['array', ['//evil.com']],
    ['object', { toString: () => '/ok' }],
    ['number', 42],
  ])('"%s" is not used and does not fail route matching', (_label, value) => {
    const parsed = validateSearch.safeParse({ redirect: value })
    expect(parsed.success).toBe(true)
    expect(parsed.data?.redirect).toBeUndefined()
  })

  it('an absolute href (the pre-fix call-site value) is dropped, not thrown on', () => {
    const parsed = validateSearch.safeParse({
      redirect: 'http://localhost:5173/tenants/acme/admin/entries',
    })
    expect(parsed.success).toBe(true)
    expect(parsed.data?.redirect).toBeUndefined()
  })

  it('keeps the relative-only rule enforced in the schema itself', () => {
    expect(redirectSearchSchema.safeParse('/admin/entries').success).toBe(true)
    expect(redirectSearchSchema.safeParse('//evil.com').success).toBe(false)
    expect(redirectSearchSchema.safeParse('https://evil.com').success).toBe(false)
    expect(redirectSearchSchema.safeParse('/\\evil.com').success).toBe(false)
    expect(redirectSearchSchema.safeParse('/a\nb').success).toBe(false)
  })
})

/**
 * `beforeLoad` of the authenticated layout cannot be driven in isolation here
 * (it pulls the auth client and the layout tree), so the call sites are pinned
 * at the source level: both must route the value through buildRelativeRedirect.
 */
describe('call sites pass the relative shape', () => {
  const layoutRoute = readFileSync(new URL('../_authenticated/route.tsx', import.meta.url), 'utf8')
  const mainEntry = readFileSync(new URL('../../main.tsx', import.meta.url), 'utf8')

  it('authenticated layout route builds the redirect instead of passing href', () => {
    expect(layoutRoute).toContain('redirect: buildRelativeRedirect(location)')
    expect(layoutRoute).not.toMatch(/redirect:\s*location\.href/)
  })

  it('session-expiry handler builds the redirect instead of passing href', () => {
    expect(mainEntry).toContain('buildRelativeRedirect(router.history.location)')
    expect(mainEntry).not.toMatch(/redirect\s*=\s*`\$\{router\.history\.location\.href\}`/)
  })
})
