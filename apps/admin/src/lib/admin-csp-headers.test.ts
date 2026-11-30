import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'bun:test'

/**
 * `public/_headers` is the CSP that is actually enforced in production (see the
 * note in index.html about the meta preview), so a silent regression there is a
 * security regression rather than a cosmetic one.
 */
const headersFile = readFileSync(new URL('../../public/_headers', import.meta.url), 'utf8')
const cspLine = headersFile
  .split('\n')
  .find((line) => line.includes('Content-Security-Policy:'))!
const directives = new Map(
  cspLine
    .slice(cspLine.indexOf('Content-Security-Policy:') + 'Content-Security-Policy:'.length)
    .split(';')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [name, ...rest] = entry.split(/\s+/)
      return [name!, rest.join(' ')] as const
    })
)

describe('enforced admin CSP in public/_headers', () => {
  it('pins form submission to the admin origin', () => {
    expect(directives.get('form-action')).toBe("'self'")
  })

  it('keeps the existing navigation and embedding restrictions', () => {
    expect(directives.get('base-uri')).toBe("'self'")
    expect(directives.get('object-src')).toBe("'none'")
    expect(directives.get('frame-ancestors')).toBe("'none'")
  })

  it('ships the matching X-Frame-Options header', () => {
    expect(headersFile).toMatch(/X-Frame-Options:\s*DENY/)
  })
})
