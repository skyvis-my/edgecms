import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { ACTIVE_TENANT_STORAGE_KEY, getCurrentTenantSlug } from './tenant-storage'
import { isValidTenantSlug, TENANT_SLUG_PATTERN } from './tenant-slug'
import { resolveTenantSlugFromPathname } from './tenant-route'
import { prefixTenantPath } from './tenant-path'

/**
 * The tenant slug arrives from a decoded route param and is interpolated into
 * request paths (`/tenants/<slug>/admin/...`) and the `x-tenant` header, so it
 * must be validated at the write boundary, not only on the read side.
 */

const REJECTED = [
  ['path traversal', 'x/../y'],
  ['header-breaking newline', 'a\nb'],
  ['uppercase + traversal', 'A/../B'],
  ['protocol-relative', '//evil'],
  ['empty string', ''],
  ['space padded', ' acme '],
  ['query injection', 'acme?tenant=other'],
  ['percent encoded slash', 'a%2Fb'],
] as const

describe('setCurrentTenantSlug rejects anything outside the tenant slug pattern', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    localStorage.clear()
    vi.restoreAllMocks()
  })

  for (const [label, slug] of REJECTED) {
    it(`does not persist "${slug}" (${label})`, async () => {
      const { setCurrentTenantSlug } = await import('./tenant-storage')
      localStorage.setItem(ACTIVE_TENANT_STORAGE_KEY, 'legit-tenant')

      const accepted = setCurrentTenantSlug(slug)

      expect(accepted).toBeFalsy()
      expect(localStorage.getItem(ACTIVE_TENANT_STORAGE_KEY)).toBeNull()
      expect(getCurrentTenantSlug()).toBeNull()
    })
  }

  it('round-trips a legitimate slug', async () => {
    const { setCurrentTenantSlug } = await import('./tenant-storage')
    expect(setCurrentTenantSlug('acme-2')).toBe(true)
    expect(getCurrentTenantSlug()).toBe('acme-2')
  })

  it('still clears the stored slug when set to null', async () => {
    const { setCurrentTenantSlug } = await import('./tenant-storage')
    setCurrentTenantSlug('acme')
    setCurrentTenantSlug(null)
    expect(getCurrentTenantSlug()).toBeNull()
  })

  it('broadcasts the cleared scope so downstream caches drop the rejected slug', async () => {
    const { setCurrentTenantSlug, TENANT_SWITCH_EVENT } = await import('./tenant-storage')
    setCurrentTenantSlug('acme')
    const seen: Array<CustomEvent<{ slug: string | null }>> = []
    window.addEventListener(TENANT_SWITCH_EVENT, (event) => {
      seen.push(event as CustomEvent<{ slug: string | null }>)
    })

    setCurrentTenantSlug('x/../y')

    expect(seen.length).toBe(1)
    expect(seen[0]!.detail.slug).toBeNull()
  })
})

describe('prefixTenantPath never interpolates an unvalidated slug', () => {
  it.each([
    ['x/../y'],
    ['A/../B'],
    ['a\nb'],
    ['//evil'],
    ['acme/../other'],
  ])('leaves the path untouched for "%s"', (slug) => {
    const path = prefixTenantPath('/admin/entries', slug)
    expect(path).toBe('/admin/entries')
    expect(path).not.toContain('..')
  })

  it('still prefixes a legitimate slug', () => {
    expect(prefixTenantPath('/admin/entries', 'acme')).toBe('/tenants/acme/admin/entries')
  })
})

describe('write boundary agrees with the read-side pattern', () => {
  // Single-segment values: the read side parses a pathname, so it truncates at
  // the first "/" rather than rejecting it. Anything else must be judged the same
  // way by both sides, otherwise one boundary can accept what the other rejects.
  const SEGMENTS = ['acme', 'acme-1', 'a-b-c', 'A', 'Acme', 'a b', 'a\nb', '', '*', 'a?b', 'a%2Fb', 'a#b', 'a.b']

  it('declares the same pattern text as the canonical constant', () => {
    expect(TENANT_SLUG_PATTERN.source).toBe('^[a-z0-9-]+$')
  })

  for (const slug of SEGMENTS) {
    it(`agrees with resolveTenantSlugFromPathname for "${slug}"`, () => {
      const readAccepts = resolveTenantSlugFromPathname(`/tenants/${slug}`) !== null
      expect(isValidTenantSlug(slug)).toBe(readAccepts)
    })
  }
})

describe('eden-client refuses to carry an unvalidated tenant slug', () => {
  beforeEach(() => {
    localStorage.clear()
    document.cookie = 'csrf_token=; max-age=0; path=/'
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: vi.fn().mockResolvedValue(JSON.stringify({ success: true, data: [] })),
    })
  })

  afterEach(() => {
    localStorage.clear()
    vi.restoreAllMocks()
  })

  it.each([
    ['x/../y'],
    ['a\nb'],
    ['A/../B'],
  ])('does not send "%s" in the path or the x-tenant header', async (slug) => {
    // Crafted/legacy storage value written outside setCurrentTenantSlug: the
    // request boundary must revalidate rather than trust storage.
    localStorage.setItem(ACTIVE_TENANT_STORAGE_KEY, slug)
    window.dispatchEvent(new CustomEvent('edgecms:tenant-switch', { detail: { slug } }))

    const { edenGet } = await import('./eden-client')
    await edenGet('/admin/entries')

    const calls = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls
    expect(calls.length).toBeGreaterThan(0)
    for (const [url, init] of calls) {
      expect(String(url)).not.toContain('..')
      const headers = (init as RequestInit | undefined)?.headers as
        | Record<string, string>
        | undefined
      expect(headers?.['x-tenant']).toBeUndefined()
    }
  })

  it('drops a slug pushed through a cross-tab storage event', async () => {
    const { edenGet } = await import('./eden-client')
    await edenGet('/admin/entries')
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockClear()

    window.dispatchEvent(
      new window.StorageEvent('storage', {
        key: ACTIVE_TENANT_STORAGE_KEY,
        newValue: 'x/../y',
      })
    )
    await edenGet('/admin/entries')

    for (const [url, init] of (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls) {
      expect(String(url)).not.toContain('..')
      const headers = (init as RequestInit | undefined)?.headers as
        | Record<string, string>
        | undefined
      expect(headers?.['x-tenant']).toBeUndefined()
    }
  })

  it('still sends a legitimate slug in both path and header', async () => {
    localStorage.setItem(ACTIVE_TENANT_STORAGE_KEY, 'acme')
    window.dispatchEvent(new CustomEvent('edgecms:tenant-switch', { detail: { slug: 'acme' } }))

    const { edenGet } = await import('./eden-client')
    await edenGet('/admin/entries')

    const first = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0]!
    expect(String(first[0])).toBe('/api/tenants/acme/admin/entries')
    expect((first[1] as RequestInit).headers).toMatchObject({ 'x-tenant': 'acme' })
  })
})
