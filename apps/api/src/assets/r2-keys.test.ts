import { describe, expect, it } from 'bun:test'
import { ALLOWED_VARIANT_FORMATS, buildVariantKey } from './r2-keys'

describe('r2-keys variant allowlist', () => {
  it('accepts safe variant names and formats', () => {
    expect(buildVariantKey('t1', 'a1', 'thumbnail', 'webp')).toBe(
      'tenants/t1/assets/a1/variants/thumbnail.webp'
    )
    expect(buildVariantKey(undefined, 'a1', 'md', 'avif')).toBe('assets/a1/variants/md.avif')
    expect(buildVariantKey(undefined, 'a1', 'hero-2', 'original')).toBe(
      'assets/a1/variants/hero-2.original'
    )
  })

  it('normalizes format case/whitespace against the allowlist', () => {
    expect(buildVariantKey(undefined, 'a1', 'md', ' WEBP ')).toBe('assets/a1/variants/md.webp')
  })

  const INVALID_VARIANT_NAMES = [
    '../evil',
    '..%2Fevil',
    'a/b',
    'thumb.jpg',
    'UPPER',
    '',
    '-leading',
    'x'.repeat(65),
    'thumb\n',
    'thumb;rm',
  ]
  for (const name of INVALID_VARIANT_NAMES) {
    it(`rejects variant name outside the allowlist: ${JSON.stringify(name)}`, () => {
      expect(() => buildVariantKey('t1', 'a1', name, 'webp')).toThrow(
        'Invalid asset variant name'
      )
    })
  }

  const INVALID_FORMATS = ['svg+xml', 'html', 'exe', 'js', '', 'bin', 'orig', 'svg']
  for (const format of INVALID_FORMATS) {
    it(`rejects format outside the allowlist: ${JSON.stringify(format)}`, () => {
      expect(() => buildVariantKey('t1', 'a1', 'thumbnail', format)).toThrow(
        'Invalid asset variant format'
      )
    })
  }

  it('never allows script-renderable formats', () => {
    expect(ALLOWED_VARIANT_FORMATS.has('svg+xml')).toBe(false)
    expect(ALLOWED_VARIANT_FORMATS.has('html')).toBe(false)
  })
})