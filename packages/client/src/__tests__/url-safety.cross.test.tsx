import { describe, expect, it } from 'bun:test'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { EdgeContent } from '../react'
import { renderContentToHtml } from '../serializer'

/**
 * `EdgeContent` (the documented browser/SSR renderer) and `renderContentToHtml`
 * must apply ONE url policy. They are separate code paths, so a table-driven
 * cross-check is the regression guard against them drifting again.
 */

const BLOCKED = ['#', '&#x27;', '']

function linkHrefIn(markup: string): string {
  const match = /href="([^"]*)"/.exec(markup)
  if (!match) throw new Error(`no href in rendered output: ${markup}`)
  return match[1]!
}

function srcIn(markup: string): string {
  const match = /src="([^"]*)"/.exec(markup)
  if (!match) throw new Error(`no src in rendered output: ${markup}`)
  return match[1]!
}

function reactLink(url: string): string {
  return renderToString(
    React.createElement(EdgeContent, {
      content: {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'anchor', marks: [{ type: 'link', attrs: { href: url } }] },
            ],
          },
        ],
      },
    })
  )
}

function htmlLink(url: string): string {
  return renderContentToHtml({
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'anchor', marks: [{ type: 'link', attrs: { href: url } }] },
        ],
      },
    ],
  })
}

function reactImage(url: string): string {
  return renderToString(
    React.createElement(EdgeContent, {
      content: { type: 'doc', content: [{ type: 'image', attrs: { src: url } }] },
    })
  )
}

function htmlImage(url: string): string {
  return renderContentToHtml({ type: 'doc', content: [{ type: 'image', attrs: { src: url } }] })
}

/** Resolving a rendered href against the app URL: the origin it lands on. */
function resolvesToEvilOrigin(href: string): boolean {
  if (href === '#') return false
  try {
    return new URL(href, 'http://app.example.com/admin').origin === 'http://evil.com'
  } catch {
    return false
  }
}

const OFF_ORIGIN = ['//evil.com/x', '/\\evil.com/x', '///evil.com', '  //evil.com  ']
const SCRIPT_SCHEME = ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'JAVASCRIPT:alert(1)']
const SAME_ORIGIN_OR_SAFE = [
  '/blog/hello',
  './rel/path',
  '../up/path',
  '#fragment',
  'mailto:hi@example.com',
  'tel:+15551234567',
  'https://edgecms.dev/docs',
  'http://edgecms.dev/docs',
]

describe('URL policy: protocol-relative and backslash escapes are inert', () => {
  for (const url of OFF_ORIGIN) {
    it(`EdgeContent neutralises "${url}" instead of emitting an off-origin href`, () => {
      const href = linkHrefIn(reactLink(url))
      expect(BLOCKED).toContain(href)
      expect(resolvesToEvilOrigin(href)).toBe(false)
    })

    it(`renderContentToHtml neutralises "${url}"`, () => {
      const href = linkHrefIn(htmlLink(url))
      expect(BLOCKED).toContain(href)
      expect(resolvesToEvilOrigin(href)).toBe(false)
    })
  }

  for (const url of SCRIPT_SCHEME) {
    it(`both renderers neutralise the script scheme "${url}"`, () => {
      expect(linkHrefIn(reactLink(url))).toBe('#')
      expect(linkHrefIn(htmlLink(url))).toBe('#')
    })
  }
})

describe('URL policy: legitimate links survive', () => {
  for (const url of SAME_ORIGIN_OR_SAFE) {
    it(`EdgeContent keeps "${url}"`, () => {
      expect(linkHrefIn(reactLink(url))).toBe(url)
    })

    it(`renderContentToHtml keeps "${url}"`, () => {
      expect(linkHrefIn(htmlLink(url))).toBe(url)
    })
  }
})

describe('EdgeContent and renderContentToHtml agree on every input (anti-divergence)', () => {
  for (const url of [...OFF_ORIGIN, ...SCRIPT_SCHEME, ...SAME_ORIGIN_OR_SAFE]) {
    it(`link href for "${url}" is identical in both renderers`, () => {
      expect(linkHrefIn(reactLink(url))).toBe(linkHrefIn(htmlLink(url)))
    })

    it(`image src for "${url}" is identical in both renderers`, () => {
      expect(srcIn(reactImage(url))).toBe(srcIn(htmlImage(url)))
    })
  }

  it('image src escapes the same protocol-relative payload to the inert target', () => {
    expect(srcIn(reactImage('//evil.com/x'))).toBe('#')
    expect(srcIn(htmlImage('//evil.com/x'))).toBe('#')
  })
})
