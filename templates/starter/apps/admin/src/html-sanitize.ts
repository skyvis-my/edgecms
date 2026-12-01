/**
 * Local, dependency-free HTML sanitizer for the starter admin boot page.
 *
 * Why this file exists: `create-edgecms-app` copies this template to a directory with no
 * link back to the EdgeCMS monorepo, and every `packages/*` workspace is still
 * `"private": true`, so the registry cannot supply `@edgecms/client`. Importing it here made
 * every generated app fail its own `bun run validate` with
 * `TS2307: Cannot find module '@edgecms/client'` (and the same error at runtime). The
 * template must therefore resolve with zero unpublished workspace packages.
 *
 * The rules below mirror `sanitizeHtmlString` from `packages/client/src/serializer.ts` for the
 * markup this template ships — the same blocked tag / blocked element / blocked attribute /
 * URL-scheme-allowlist sets — so the rendered page stays byte-identical. It is deliberately
 * simpler than the package version (no entity-aware tokenizer state machine): this is
 * defense-in-depth over markup this file's author controls, not the primary control. The
 * primary control is `normalizeApiOrigin()` in `index.ts`, which reduces the one interpolated
 * value to a `scheme://host:port` origin before it ever reaches the template.
 *
 * `packages/create-app/scripts/check-package.ts` asserts that the real package still exports
 * `sanitizeHtmlString`, so if that symbol is renamed or its entry points drift the repository
 * gate fails loudly while the shipped template keeps working.
 */

/** Tags whose text is removed; those also in BLOCKED_ELEMENTS lose their whole subtree/body. */
const BLOCKED_TAGS = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'svg', 'math', 'link', 'meta', 'base',
  'form', 'input', 'button', 'textarea', 'select', 'option', 'frame', 'frameset', 'applet',
  'xmp', 'noembed', 'noframes', 'template',
])

/** Tags removed together with their content when a matching end tag is present. */
const BLOCKED_ELEMENTS = new Set([
  'script', 'style', 'iframe', 'object', 'textarea', 'xmp', 'noembed', 'template',
])

/**
 * Blocked elements the HTML tokenizer reads as raw text: with no closing tag their content
 * runs to EOF, so an unclosed one must drop the remainder too. `iframe`/`template` carry
 * fallback content parsed as markup instead, so their bodies are sanitized, not dropped.
 */
const RAW_TEXT_ELEMENTS = new Set(['script', 'style', 'textarea', 'xmp', 'noembed'])

const BLOCKED_ATTRS = new Set([
  'style', 'srcset', 'srcdoc', 'formaction', 'xlink:href', 'ping', 'background',
])

/** Attributes treated as URL sinks and checked against the scheme allowlist. */
const URL_ATTRS = new Set([
  'href', 'src', 'action', 'formaction', 'data', 'srcset', 'poster', 'background',
])

const SAFE_URL_SCHEME = /^https?:$|^mailto:$|^tel:$|^sms:$/i

type Attr = {
  /** Index where this attribute's leading whitespace begins, so kept attrs copy verbatim. */
  leadStart: number
  /** Index just after the attribute name. */
  nameEnd: number
  /** Index just after the whole attribute (value included). */
  end: number
  name: string
  value: string
  hasValue: boolean
}

type Tag = {
  end: number
  closing: boolean
  selfClosing: boolean
  /** False when the tag ran to EOF without a `>`; such markup is dropped, not copied. */
  terminated: boolean
  name: string
  attrs: Attr[]
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", tab: '\t', newline: '\n',
}

/** Decodes `&x;` / `&#nn;` / `&#xnn;` so `&#106;avascript:` cannot smuggle a scheme past the allowlist. */
function decodeEntities(value: string): string {
  if (!value.includes('&')) return value
  return value.replace(/&(#x?[0-9a-f]+|[a-z]+);?/gi, (whole, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16)
      return Number.isNaN(code) ? whole : String.fromCodePoint(code)
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10)
      return Number.isNaN(code) ? whole : String.fromCodePoint(code)
    }
    const decoded = NAMED_ENTITIES[body.toLowerCase()]
    return decoded === undefined ? whole : decoded
  })
}

/**
 * True for relative/anchor URLs and allowlisted schemes. Whitespace and control characters are
 * removed before the scheme test so `jav\tascript:` and `java script:` are rejected, and
 * protocol-relative or backslash-prefixed values (`//evil.com`, `/\evil.com`) are rejected
 * because a browser resolves them against an attacker-chosen host.
 */
function isSafeUrlValue(raw: string): boolean {
  // Control characters are stripped on purpose: `jav\tascript:alert(1)` and `java script:...`
  // must normalize to a scheme the allowlist can reject, and browsers ignore them in URLs.
  // eslint-disable-next-line no-control-regex
  const value = decodeEntities(raw).replace(/[\u0000-\u0020\u007f-\u009f]/g, '')
  if (!value) return true
  if (value.startsWith('//') || value.startsWith('/\\') || value.startsWith('\\')) return false
  const scheme = /^[a-z][a-z0-9+.-]*:/i.exec(value)
  if (!scheme) return true
  return SAFE_URL_SCHEME.test(scheme[0])
}

function readTagName(html: string, start: number): Tag | null {
  let i = start + 1
  let closing = false
  if (html[i] === '/') {
    closing = true
    i += 1
  }
  const nameStart = i
  while (i < html.length && !/[\s/>]/.test(html[i]!)) i += 1
  const name = html.slice(nameStart, i)
  if (!name) return null

  const attrs: Attr[] = []
  let selfClosing = false
  let terminated = false

  while (i < html.length) {
    const leadStart = i
    while (i < html.length && /\s/.test(html[i]!)) i += 1
    const ch = html[i]
    if (ch === undefined) break
    if (ch === '>') {
      i += 1
      terminated = true
      break
    }
    if (ch === '/') {
      if (html[i + 1] === '>') {
        selfClosing = true
        i += 2
        terminated = true
        break
      }
      i += 1
      continue
    }

    const nameStartAt = i
    while (i < html.length && !/[\s/=]/.test(html[i]!)) i += 1
    const attrName = html.slice(nameStartAt, i)
    if (!attrName) {
      i += 1
      continue
    }

    // End of the name, captured before the value scan advances `i` past it.
    const nameEnd = i
    let value = ''
    let hasValue = false
    let probe = i
    while (probe < html.length && /\s/.test(html[probe]!)) probe += 1
    if (html[probe] === '=') {
      hasValue = true
      probe += 1
      while (probe < html.length && /\s/.test(html[probe]!)) probe += 1
      const quote = html[probe]
      if (quote === '"' || quote === "'") {
        probe += 1
        const close = html.indexOf(quote, probe)
        if (close === -1) {
          value = html.slice(probe, html.length)
          probe = html.length
        } else {
          value = html.slice(probe, close)
          probe = close + 1
        }
      } else {
        const unquotedStart = probe
        while (probe < html.length && !/[\s>]/.test(html[probe]!)) probe += 1
        value = html.slice(unquotedStart, probe)
      }
      i = probe
    }

    attrs.push({ leadStart, nameEnd, end: i, name: attrName, value, hasValue })
  }

  return { end: i, closing, selfClosing, terminated, name, attrs }
}

function findEndTag(html: string, from: number, name: string): number {
  const pattern = new RegExp(`</${name.replace(/[^a-z0-9-]/gi, '')}(?:\\s|>|/|$)`, 'i')
  const match = pattern.exec(html.slice(from))
  return match ? from + match.index : -1
}

function skipEndTag(html: string, at: number): number {
  const close = html.indexOf('>', at)
  return close === -1 ? html.length : close + 1
}

/**
 * Removes blocked elements (with their bodies), blocked and `on*` attributes, and neutralizes
 * non-allowlisted URLs to `#`. Tags that need no change are copied verbatim, including original
 * attribute spacing, so already-safe markup round-trips byte for byte.
 */
export function sanitizeHtmlString(rawHtml: string): string {
  if (!rawHtml) return ''

  let out = ''
  let i = 0

  while (i < rawHtml.length) {
    const lt = rawHtml.indexOf('<', i)
    if (lt === -1) {
      out += rawHtml.slice(i)
      break
    }
    out += rawHtml.slice(i, lt)

    const next = rawHtml[lt + 1]

    // Comments: keep well-formed ones, drop unterminated ones instead of handing the rest of
    // the document to the parser as live markup.
    if (rawHtml.startsWith('<!--', lt)) {
      const close = /-->|--!>/.exec(rawHtml.slice(lt))
      if (!close) break
      out += rawHtml.slice(lt, lt + close.index + close[0].length)
      i = lt + close.index + close[0].length
      continue
    }

    // Declarations / processing instructions (`<!DOCTYPE html>`, `<?xml ...?>`): copy through
    // the first `>`; an unterminated one swallows the remainder rather than leaking it.
    if (next === '!' || next === '?') {
      const close = rawHtml.indexOf('>', lt)
      if (close === -1) break
      out += rawHtml.slice(lt, close + 1)
      i = close + 1
      continue
    }

    const tag = readTagName(rawHtml, lt)
    if (!tag) {
      out += '<'
      i = lt + 1
      continue
    }

    // An unterminated tag swallows the rest of the document instead of echoing it back as live
    // markup. A name containing anything outside [A-Za-z0-9-] (`<img&#10;onerror=alert(1)>`) is
    // dropped outright: browsers disagree with a plain string scan about where that name ends,
    // so it cannot be re-emitted safely.
    if (!tag.terminated) break
    if (!/^[a-zA-Z][a-zA-Z0-9-]*$/.test(tag.name)) {
      i = tag.end
      continue
    }

    const lowerName = tag.name.toLowerCase()

    if (BLOCKED_TAGS.has(lowerName)) {
      if (!tag.closing && BLOCKED_ELEMENTS.has(lowerName) && !tag.selfClosing) {
        const endAt = findEndTag(rawHtml, tag.end, lowerName)
        if (endAt !== -1) {
          i = skipEndTag(rawHtml, endAt)
          continue
        }
        if (RAW_TEXT_ELEMENTS.has(lowerName)) break
      }
      i = tag.end
      continue
    }

    if (!tag.attrs.length) {
      out += rawHtml.slice(lt, tag.end)
      i = tag.end
      continue
    }

    let changed = false
    const chunks: string[] = []
    for (const attr of tag.attrs) {
      const lowerAttr = attr.name.toLowerCase()
      const isHandler = lowerAttr.startsWith('on') && lowerAttr.length > 2
      if (isHandler || BLOCKED_ATTRS.has(lowerAttr)) {
        changed = true
        continue
      }
      if (attr.hasValue && URL_ATTRS.has(lowerAttr) && !isSafeUrlValue(attr.value)) {
        changed = true
        chunks.push(rawHtml.slice(attr.leadStart, attr.nameEnd) + '="#"')
        continue
      }
      chunks.push(rawHtml.slice(attr.leadStart, attr.end))
    }

    // Nothing was dropped or rewritten: preserve the original tag text exactly, so the
    // template's own markup round-trips byte for byte.
    out += changed
      ? '<' + (tag.closing ? '/' : '') + tag.name + chunks.join('') + (tag.selfClosing ? ' /' : '') + '>'
      : rawHtml.slice(lt, tag.end)
    i = tag.end
  }

  return out
}
