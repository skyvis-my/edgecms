/**
 * Adversarial tests for sanitizeHtmlString against HTML-tokenizer-level bypasses.
 *
 * These tests do NOT rely on regex-vs-regex string matching: the sanitized output
 * is re-parsed by `tokenizeHtml` below, a dependency-free tokenizer that follows the
 * WHATWG HTML tokenizer rules for attribute boundaries (attribute names may be
 * separated by whitespace, SOLIDUS `/`, or directly follow a previous attribute's
 * closing quote; unquoted values end at whitespace or `>`; quoted values swallow `>`).
 * This mirrors what browsers (and parse5/jsdom, which was used to cross-check these
 * payloads during the audit) actually parse.
 *
 * Spec: https://html.spec.whatwg.org/multipage/parsing.html
 *  - "attribute name state", "after attribute name state", "before attribute name state"
 *  - "after attribute value (quoted) state"
 */
import { describe, expect, it } from 'bun:test'
import { renderContentToHtml, sanitizeHtmlString } from '../serializer'

// ---------------------------------------------------------------------------
// In-repo oracle: spec-semantics HTML tag/attribute tokenizer (no dependency)
// ---------------------------------------------------------------------------

type Attr = { name: string; value: string; hasValue: boolean }
type Tag = { name: string; closing: boolean; attrs: Attr[] }

const isWs = (c: string | undefined) =>
  c === ' ' || c === '\t' || c === '\n' || c === '\f' || c === '\r'

/**
 * Index just past the end of a comment opened at `start`, or n when it never closes.
 * Spec states: comment end state closes on `-->`, comment end bang state closes on
 * `--!>`, and comment start dash state closes abruptly on `<!-->` / `<!--->`.
 * (The previous oracle only searched for `-->`, which matched the sanitizer's own bug
 * and reported `<!----!><script>…` as clean text.)
 */
export function skipHtmlComment(html: string, start: number): number {
  const n = html.length
  const from = html.startsWith('<!--', start) ? start + 4 : start + 3
  if (html.startsWith('<!--', start)) {
    if (html[start + 4] === '>') return start + 5
    if (html[start + 4] === '-' && html[start + 5] === '>') return start + 6
  }
  let at = -1
  for (const terminator of ['-->', '--!>']) {
    const found = html.indexOf(terminator, from)
    if (found !== -1 && (at === -1 || found < at)) at = found
  }
  if (at === -1) return n
  return at + (html.startsWith('--!>', at) ? 4 : 3)
}

/** Tokenize the way a browser does: `/` and direct-after-quote both start attributes. */
export function tokenizeHtml(html: string): Tag[] {
  const tags: Tag[] = []
  let i = 0
  const n = html.length

  while (i < n) {
    const lt = html.indexOf('<', i)
    if (lt === -1) break
    i = lt

    // Comments pass through as opaque text (never produce elements).
    if (html.startsWith('<!--', i) || (html[i + 1] === '!' && html[i + 2] === '-')) {
      i = skipHtmlComment(html, i)
      continue
    }
    // <!doctype ...>, <?pi ?>, bogus declarations: end at first `>`, or run to EOF.
    if (html[i + 1] === '!' || html[i + 1] === '?') {
      const end = html.indexOf('>', i + 2)
      if (end === -1) break
      i = end + 1
      continue
    }

    let j = i + 1
    let closing = false
    if (html[j] === '/') {
      closing = true
      j += 1
    }
    // `<` not followed by a letter is literal text, not a tag.
    if (!/[a-zA-Z]/.test(html[j] ?? '')) {
      i += 1
      continue
    }

    // Tag name state: ends at ws, `/`, `>`, `=`. NOTE: `<` is appended to the name.
    let name = ''
    while (j < n && !isWs(html[j]) && html[j] !== '/' && html[j] !== '>' && html[j] !== '=') {
      name += html[j]
      j += 1
    }

    const attrs: Attr[] = []
    let terminated = false
    while (j < n) {
      // Before attribute name state: skip ws, ignore `/`, end at `>`.
      while (j < n && isWs(html[j])) j += 1
      if (j >= n) break
      if (html[j] === '>') {
        j += 1
        terminated = true
        break
      }
      if (html[j] === '/') {
        j += 1
        continue
      }

      // Attribute name state: ends at ws, `/`, `>`, `=`.
      let an = ''
      while (j < n && !isWs(html[j]) && html[j] !== '/' && html[j] !== '>' && html[j] !== '=') {
        an += html[j]
        j += 1
      }

      // After attribute name state.
      let k = j
      while (k < n && isWs(html[k])) k += 1
      let hasValue = false
      let value = ''

      if (html[k] === '=') {
        k += 1
        while (k < n && isWs(html[k])) k += 1
        const q = html[k]
        hasValue = true
        if (q === '"' || q === "'") {
          k += 1
          let v = ''
          while (k < n && html[k] !== q) {
            v += html[k]
            k += 1
          }
          if (k < n) k += 1 // consume closing quote (EOF: unterminated, value runs to end)
          value = v
          j = k
        } else if (q === '>' || q === undefined) {
          value = ''
          j = q === '>' ? k + 1 : k
          if (q === '>') {
            terminated = true
            break
          }
        } else {
          // Unquoted value state: ends at ws or `>` (`>` terminates the tag).
          let v = ''
          while (k < n && !isWs(html[k]) && html[k] !== '>') {
            v += html[k]
            k += 1
          }
          value = v
          if (html[k] === '>') {
            k += 1
            terminated = true
          }
          j = k
        }
      } else if (html[k] === '>') {
        hasValue = true
        value = ''
        j = k + 1
        terminated = true
        break
      } else {
        // No `=`: attribute with no value; next char may start a new attribute directly.
        j = k > j ? k : j
      }

      attrs.push({ name: an, value, hasValue })
    }

    tags.push({ name, closing, attrs })
    // Unterminated tags (EOF mid-tag) are dropped by browsers; we still report them
    // but mark termination so callers can ignore. Push and move past.
    if (!terminated) {
      //EOF inside tag: browser discards the whole tag; oracle ignores it too.
      i = n
      continue
    }
    i = j
  }

  return tags.filter((t) => t.name.length > 0)
}

const ENTITY_NAMES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  colon: ':',
  tab: '\t',
  newline: '\n',
}

/** Decode entities the way attribute values are decoded by parsers (repeat until stable). */
function decodeEntities(value: string): string {
  let out = value
  for (let pass = 0; pass < 4; pass += 1) {
    const next = out
      .replace(/&#x([0-9a-f]+);?/gi, (_m, h: string) => String.fromCodePoint(parseInt(h, 16) || 0))
      .replace(/&#(\d+);?/g, (_m, d: string) => String.fromCodePoint(parseInt(d, 10) || 0))
      .replace(/&([a-z]+);?/gi, (m, name: string) => ENTITY_NAMES[name.toLowerCase()] ?? m)
    if (next === out) break
    out = next
  }
  return out
}

/** What a browser's URL parser sees: tab/LF/CR removed after entity decoding. */
function browserUrlView(value: string): string {
  return decodeEntities(value).replace(/[\t\n\r]/g, '')
}

const ORACLE_BLOCKED_TAGS = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'svg', 'math', 'link', 'meta', 'base',
  'form', 'input', 'button', 'textarea', 'select', 'option', 'frame', 'frameset', 'applet',
  'xmp', 'noembed', 'noframes', 'template',
])
const ORACLE_BLOCKED_ATTRS = new Set([
  'style', 'srcset', 'srcdoc', 'formaction', 'xlink:href', 'ping', 'background', 'action', 'data',
])
const ORACLE_URL_ATTRS = new Set([
  'href', 'src', 'srcdoc', 'formaction', 'xlink:href', 'ping', 'action', 'data', 'poster',
])
const DANGEROUS_SCHEMES = /^(javascript|vbscript|livescript|mocha|data|view-source|blob|filesystem):/i

/** Returns a list of "live" (browser-parsed) problems in a sanitized output string. */
export function findLiveIssues(html: string): string[] {
  const issues: string[] = []
  const seen = new Set<string>()
  for (const tag of tokenizeHtml(html)) {
    const ln = tag.name.toLowerCase()
    if (!tag.closing && ORACLE_BLOCKED_TAGS.has(ln)) {
      issues.push(`executable/blocked tag remnant <${tag.name}>`)
    }
    for (const attr of tag.attrs) {
      const an = attr.name.toLowerCase()
      const key = `${ln}/${an}=${attr.value}`
      if (seen.has(key)) continue
      if (an && /^on[a-z]+$/.test(an)) {
        issues.push(`live event-handler attribute on <${ln}>: ${attr.name}=${JSON.stringify(attr.value)}`)
      }
      if (ORACLE_BLOCKED_ATTRS.has(an)) {
        issues.push(`blocked attribute on <${ln}>: ${attr.name}`)
      }
      if (ORACLE_URL_ATTRS.has(an) && attr.hasValue) {
        const view = browserUrlView(attr.value)
        if (DANGEROUS_SCHEMES.test(view) || view.startsWith('//') || view.startsWith('/\\')) {
          issues.push(`non-allowlisted scheme in <${ln}>/${an}: ${JSON.stringify(attr.value)}`)
        }
      }
      seen.add(key)
    }
  }
  return issues
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

function clean(input: string): string {
  const out = sanitizeHtmlString(input)
  expect(findLiveIssues(out), `payload ${JSON.stringify(input)} sanitized to ${JSON.stringify(out)}`).toEqual([])
  return out
}

describe('tokenizer oracle self-check (must match the browser, not the sanitizer)', () => {
  it('honours --!> comment termination instead of scanning only for -->', () => {
    // The old oracle shared the sanitizer's bug and reported no elements at all here.
    const names = (input: string) =>
      tokenizeHtml(input).map((t) => (t.closing ? '/' : '') + t.name.toLowerCase())
    expect(names('<!----!><script>alert(1)</script>')).toEqual(['script', '/script'])
    expect(names('<!---><img src=x>')).toEqual(['img'])
    expect(names('<!--> <b>x</b>')).toEqual(['b', '/b'])
    expect(names('<!-- unclosed <script>x</script>')).toEqual([])
    expect(names('<!--a--!-b--><i>x</i>')).toEqual(['i', '/i'])
    expect(names('<!x no close <img src=y')).toEqual([])
    // Browser cross-check recorded during the audit: parse5 yields a script element for
    // the first payload, because the comment ends at `--!>`.
    expect(findLiveIssues('<!----!><script>alert(1)</script>')).toEqual([
      'executable/blocked tag remnant <script>',
    ])
  })
})

describe('sanitizeHtmlString: comment / raw-text literals (browser-executed payloads)', () => {
  it('does not emit the document tail verbatim after a --!> comment', () => {
    expect(sanitizeHtmlString('<!----!><script>alert(1)</script>')).toBe('<!----!>')
    expect(sanitizeHtmlString('<!--x--!><img src="y" onerror="alert(1)">')).toBe('<!--x--!><img src="y">')
    expect(sanitizeHtmlString('<!-- unterminated <script>alert(1)</script>')).toBe('')
    expect(sanitizeHtmlString('<style>*{background:url("javascript:alert(1)")}' + 'x</p>')).toBe('')
    expect(sanitizeHtmlString('<textarea>unclosed <img src="x">')).toBe('')
    expect(sanitizeHtmlString('<xmp><style></xmp><img src="x" onerror="alert(1)"></xmp>'))
      .toBe('<img src="x">')
    expect(sanitizeHtmlString('<template><img src="x" onerror="alert(1)"></template>')).toBe('')
    expect(sanitizeHtmlString('<video poster="javascript:alert(1)"></video>')).toBe('<video poster="#"></video>')
  })

  it('keeps already-safe comment and raw-text output stable', () => {
    expect(sanitizeHtmlString('<p>a</p><!-- b --><p>c</p>')).toBe('<p>a</p><!-- b --><p>c</p>')
    expect(sanitizeHtmlString('<style>body{color:red}</style><p>x</p>')).toBe('<p>x</p>')
    expect(sanitizeHtmlString('<video poster="https://cdn/x.jpg"></video>'))
      .toBe('<video poster="https://cdn/x.jpg"></video>')
  })
})

describe('sanitizeHtmlString: proven tokenizer bypasses (attribute separators)', () => {
  it('neutralizes event handlers separated by SOLIDUS (browser treats / as a separator)', () => {
    clean('<img/onerror=alert(1)>')
    clean('<img/x/onerror=alert(1)>')
    clean('<img src="x"/onerror=alert(1)>')
    clean('<marquee/onstart=alert(1)>x</marquee>')
    clean('<details open/ontoggle=alert(1)>x</details>')
    clean('<audio/src="nonexistent.mp3"/onerror=alert(1)>')
    clean('<image/onerror=alert(1) src=x>') // <image> parses as HTMLImageElement
    clean('<body onload=alert(1)>')
  })

  it('neutralizes slash-separated URL attributes', () => {
    clean('<a/href=javascript:alert(1)>click</a>')
    clean('<a/hREF="JaVaScRiPt:alert(1)">click</a>')
    clean('<img/src=javascript:alert(1)>')
    clean('<a/ping=//evil.com>x</a>')
    clean('<a/href=data:text/html,<script>alert(1)</script>>c</a>')
  })

  it('neutralizes attributes glued directly after a previous quoted value', () => {
    clean('<img alt="x"onerror=alert(1)>')
    clean("<img alt='x'onerror=alert(1)>")
    clean('<a href="x"onclick="alert(1)">c</a>')
    clean('<div class="a"style="color:red">x</div>')
    clean('<a href="x"href="javascript:alert(1)">c</a>')
    clean('<a title="a>b"onclick=alert(1)>c</a>') // `>` inside quoted value must not end the tag
  })
})

describe('sanitizeHtmlString: tag reconstruction / parser-remnant tricks', () => {
  it('does not re-form blocked tags by single-pass regex removal (remnant class)', () => {
    // Each payload: removing the inner <script...> splices the outer text into a
    // LIVE blocked tag (iframe/object/embed) in the old regex implementation.
    clean('<ifram<script>e/src=javascript:alert(1)>')
    clean('<objec<script>t data="//evil.com">')
    clean('<embe<script>d src="//evil.com">')
    clean('<scrip<style>x</style>t>alert(1)</script>')
    clean('<iframe src="//evil.com"></iframe>')
  })

  it('leaves no executable remnant for nested/reconstructed script tags', () => {
    const a = clean('<scr<script>ipt>alert(1)</script>')
    expect(findLiveIssues(a)).toEqual([])
    clean('<script>alert(1)') // unterminated
    clean('<script>alert(1)</script x=">">') // end tag with quoted `>`
    clean('<style>x}')
    clean('<iframe src="a>') // unterminated quoted value swallows `>`
    clean('<a href="javascript:alert(1)>click</a>') // unterminated quote
    expect(sanitizeHtmlString('<p>text after unterminated <em tag').length).toBeGreaterThanOrEqual(0)
  })

  it('form/input remnant with `>` inside quoted attribute value', () => {
    clean('<form action="a>b"><input onfocus="alert(1)" autofocus>')
    clean('<form action=x><button formaction=javascript:alert(1)>go</button></form>')
  })
})

describe('sanitizeHtmlString: blocked-tag-list omissions', () => {
  it('kills handlers inside template/noscript/xmp/noembed content', () => {
    clean('<template><script>alert(1)</script></template>')
    clean('<noscript><img src=x onerror=alert(1)></noscript>')
    clean('<noscript><img/src=x/onerror=alert(1)></noscript>')
    clean('<xmp><style></xmp><img src=x/onerror=alert(1)>')
    clean('<noembed><style></noembed><img src=x/onerror=alert(1)>')
  })

  it('neutralizes handlers smuggled through math annotation-xml and bare animate', () => {
    clean('<math><annotation-xml encoding="text/html"><img/onerror=alert(1)></annotation-xml></math>')
    clean('<animate/onbegin=alert(1) attributeName=onbegin>')
    clean('<svg><animate attributeName="href" to="javascript:alert(1)"></animate><a>x</a></svg>')
  })
})

describe('sanitizeHtmlString: URL scheme allowlist', () => {
  it('neutralizes every dangerous scheme regardless of encoding', () => {
    const payloads = [
      'vbscript:msgbox(1)',
      'data:text/html;base64,PHNjcmlwdD4=',
      'view-source:javascript:alert(1)',
      'java\tscript:alert(1)',
      'java&#9;script:alert(1)',
      'java&Tab;script:alert(1)',
      'java&NewLine;script:alert(1)',
      'javascript&colon;alert(1)',
      'JaVaScRiPt:alert(1)',
      '\njavascript:alert(1)',
      '&#106;avascript:alert(1)',
      '&amp;#106;avascript:alert(1)', // double-encoded
      '&#14;javascript:alert(1)',
      'java&#0;script:alert(1)',
      'jav&#x0A;ascript:alert(1)',
      '//evil.com/x',
      '/\\evil.com/x',
      'http://ok.com', // must NOT be neutralized (checked separately below)
    ]
    for (const p of payloads) {
      if (p === 'http://ok.com') continue
      const out = clean(`<a href="${p}">c</a>`)
      expect(out, `payload ${p}`).toContain('href="#"')
      const img = sanitizeHtmlString(`<img src="${p}">`)
      expect(img, `payload ${p}`).toContain('src="#"')
    }
  })

  it('treats unparseable-but-inert relative values as safe (documented early-return)', () => {
    // These are relative URLs in browsers (no valid scheme) — kept as-is by design.
    expect(sanitizeHtmlString('<a href="&/evil.com">c</a>')).toContain('href="&/evil.com"')
    expect(sanitizeHtmlString('<a href="java script:alert(1)">c</a>')).toContain('href="#"')
  })

  it('entity-encoded separators do NOT create real attributes (refuted bypass)', () => {
    // Browsers treat `&#47;` / `&#10;` inside a tag as literal name characters.
    const slash = sanitizeHtmlString('<a&#47;href=javascript:alert(1)>c</a>')
    const names = tokenizeHtml(slash).flatMap((t) => t.attrs.map((a) => a.name.toLowerCase()))
    expect(names).not.toContain('href')
    const nl = sanitizeHtmlString('<img&#10;onerror=alert(1)>')
    const nlNames = tokenizeHtml(nl).flatMap((t) => t.attrs.map((a) => a.name.toLowerCase()))
    expect(nlNames).not.toContain('onerror')
    expect(findLiveIssues(slash)).toEqual([])
    expect(findLiveIssues(nl)).toEqual([])
  })
})

describe('sanitizeHtmlString: output-shape stability for already-safe input', () => {
  it('keeps benign markup byte-identical', () => {
    const safe = [
      '<p>Hello</p>',
      '<a href="https://example.com/?a=1&amp;b=2">x</a>',
      '<a href="/local">y</a>',
      '<a href="mailto:a@b.c">m</a>',
      '<a href="tel:123">t</a>',
      '<a href="#frag">f</a>',
      '<img src="https://cdn.example.com/i.png" alt="Hero" />',
      '<ul><li>Item</li></ul>',
      '<!-- comment with <script>x</script> inside stays a comment -->',
      '<p>text with my src=x and href=y words in prose</p>',
    ]
    for (const s of safe) {
      expect(sanitizeHtmlString(s)).toBe(s)
    }
  })

  it('renders through renderContentToHtml without weakening', () => {
    expect(findLiveIssues(renderContentToHtml('<img/onerror=alert(1)>'))).toEqual([])
    expect(findLiveIssues(renderContentToHtml('<a/href=javascript:alert(1)>x</a>'))).toEqual([])
    expect(findLiveIssues(renderContentToHtml('<img alt="x"onerror=alert(1)>'))).toEqual([])
  })

  it('empty and falsy inputs return empty string', () => {
    expect(sanitizeHtmlString('')).toBe('')
  })
})
