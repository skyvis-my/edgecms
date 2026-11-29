import { describe, expect, it } from 'bun:test'
import { renderContentToHtml, sanitizeHtmlString } from '../serializer'

describe('sanitizeHtmlString hardened blocklist (defense-in-depth)', () => {
  it('strips formaction attributes (quoted and unquoted)', () => {
    const html = '<button formaction="javascript:alert(1)">x</button>'
    const sanitized = sanitizeHtmlString(html)
    expect(sanitized).not.toContain('formaction')
    expect(sanitized).not.toContain('javascript:')

    const unquoted = sanitizeHtmlString('<button formaction=javascript:alert(1)>x</button>')
    expect(unquoted).not.toContain('formaction')
  })

  it('strips srcset attributes', () => {
    const sanitized = sanitizeHtmlString('<img src="ok.png" srcset="javascript:alert(1) 1x, evil.png 2x">')
    expect(sanitized).not.toContain('srcset')
    expect(sanitized).toContain('src="ok.png"')
  })

  it('strips xlink:href and srcdoc attributes', () => {
    const sanitized = sanitizeHtmlString('<a xlink:href="javascript:alert(1)">x</a>')
    expect(sanitized).not.toContain('xlink:href')
    expect(sanitized).not.toContain('javascript:')

    const srcdoc = sanitizeHtmlString('<iframe srcdoc="<script>alert(1)</script>"></iframe>')
    expect(srcdoc).not.toContain('srcdoc')
    expect(srcdoc).not.toContain('<script>')
  })

  it('strips inline style attributes', () => {
    const sanitized = sanitizeHtmlString(
      '<p style="background-image: url(javascript:alert(1))">x</p>'
    )
    expect(sanitized).not.toContain('style=')
    expect(sanitized).toContain('<p>x</p>')
  })

  it('neutralizes entity-encoded javascript: schemes in href', () => {
    for (const payload of [
      '&#106;avascript:alert(1)',
      '&#x6a;avascript:alert(1)',
      '&#0000106;avascript:alert(1)',
      'javascript&colon;alert(1)',
      'java&#9;script:alert(1)',
      'java&Tab;script:alert(1)',
      'java&NewLine;script:alert(1)',
      '&amp;#106;avascript:alert(1)',
    ]) {
      const sanitized = sanitizeHtmlString(`<a href="${payload}">click</a>`)
      expect(sanitized).toContain('href="#"')
      expect(sanitized.toLowerCase()).not.toContain('javascript:')
    }
  })

  it('neutralizes control-character and whitespace-obfuscated schemes', () => {
    const sanitized = sanitizeHtmlString('<a href="jav\tascript:alert(1)">x</a>')
    expect(sanitized).toContain('href="#"')
    const newline = sanitizeHtmlString('<a href="jav\nascript:alert(1)">x</a>')
    expect(newline).toContain('href="#"')
  })

  it('neutralizes unquoted and uppercase javascript: URLs', () => {
    expect(sanitizeHtmlString('<a href=javascript:alert(1)>x</a>')).toContain('href="#"')
    expect(sanitizeHtmlString('<a href="JaVaScRiPt:alert(1)">x</a>')).toContain('href="#"')
    expect(sanitizeHtmlString('<img src=javascript:alert(1)>')).toContain('src="#"')
    expect(sanitizeHtmlString('<a href="vbscript:msgbox(1)">x</a>')).toContain('href="#"')
    expect(sanitizeHtmlString('<a href="data:text/html;base64,PHNjcmlwdD4=">x</a>')).toContain(
      'href="#"'
    )
  })

  it('rejects protocol-relative URLs in raw href/src', () => {
    expect(sanitizeHtmlString('<a href="//evil.com/x">x</a>')).toContain('href="#"')
    expect(sanitizeHtmlString('<a href="/\\evil.com/x">x</a>')).toContain('href="#"')
  })

  it('keeps benign http(s), mailto, tel and relative URLs intact', () => {
    const sanitized = sanitizeHtmlString(
      '<a href="https://example.com/?a=1&amp;b=2">x</a><a href="/local">y</a><a href="mailto:a@b.c">m</a><img src="https://cdn.example.com/i.png">'
    )
    expect(sanitized).toContain('href="https://example.com/?a=1&amp;b=2"')
    expect(sanitized).toContain('href="/local"')
    expect(sanitized).toContain('href="mailto:a@b.c"')
    expect(sanitized).toContain('src="https://cdn.example.com/i.png"')
  })

  it('strips form/input/meta/base/link tags and unclosed script tags', () => {
    const sanitized = sanitizeHtmlString(
      '<form action="https://evil.com"><input name="p"><button>x</button></form><meta http-equiv="refresh" content="0;url=https://evil.com"><base href="https://evil.com"><script>alert(1)'
    )
    expect(sanitized).not.toContain('<form')
    expect(sanitized).not.toContain('<input')
    expect(sanitized).not.toContain('<meta')
    expect(sanitized).not.toContain('<base')
    expect(sanitized).not.toContain('<script')
  })

  it('renderContentToHtml applies hardened sanitizer to string content', () => {
    const html = renderContentToHtml(
      '<p>Hi</p><a href="&#106;avascript:alert(1)">x</a><img srcset="evil 1x">'
    )
    expect(html).toContain('<p>Hi</p>')
    expect(html).toContain('href="#"')
    expect(html).not.toContain('srcset')
  })

  it('AST serializer rejects protocol-relative link/image URLs', () => {
    const doc = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'text',
              text: 'link',
              marks: [{ type: 'link', attrs: { href: '//evil.com' } }],
            },
          ],
        },
        { type: 'image', attrs: { src: '/\\evil.com/x.png' } },
      ],
    }
    const html = renderContentToHtml(doc)
    expect(html).toContain('href="#"')
    expect(html).toContain('src="#"')
  })
})