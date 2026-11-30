import type { RenderHtmlOptions, TipTapMark, TipTapNode } from './types'

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function sanitizeUrl(url?: unknown): string {
  if (typeof url !== 'string') return ''
  const trimmed = url.trim()
  // Protocol-relative ("//host") and backslash ("/\host") URLs escape the origin.
  if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) return '#'
  if (
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('mailto:') ||
    trimmed.startsWith('tel:') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../')
  ) {
    return escapeHtml(trimmed)
  }
  return '#'
}

function renderMarks(text: string, marks?: TipTapMark[]): string {
  if (!marks || marks.length === 0) return escapeHtml(text)

  let rendered = escapeHtml(text)

  for (const mark of marks) {
    switch (mark.type) {
      case 'bold':
      case 'strong':
        rendered = `<strong>${rendered}</strong>`
        break
      case 'italic':
      case 'em':
        rendered = `<em>${rendered}</em>`
        break
      case 'strike':
      case 's':
        rendered = `<s>${rendered}</s>`
        break
      case 'code':
        rendered = `<code>${rendered}</code>`
        break
      case 'underline':
      case 'u':
        rendered = `<u>${rendered}</u>`
        break
      case 'link': {
        const href = sanitizeUrl(mark.attrs?.href)
        const target = mark.attrs?.target ? ` target="${escapeHtml(String(mark.attrs.target))}"` : ''
        const rel = mark.attrs?.target === '_blank' ? ' rel="noopener noreferrer"' : ''
        rendered = `<a href="${href}"${target}${rel}>${rendered}</a>`
        break
      }
      case 'highlight': {
        const rawColor = mark.attrs?.color ? String(mark.attrs.color) : ''
        const safeColor = /^[#a-zA-Z0-9(),. %-]+$/.test(rawColor) ? rawColor : ''
        const color = safeColor ? ` style="background-color: ${escapeHtml(safeColor)};"` : ''
        rendered = `<mark${color}>${rendered}</mark>`
        break
      }
      case 'subscript':
      case 'sub':
        rendered = `<sub>${rendered}</sub>`
        break
      case 'superscript':
      case 'sup':
        rendered = `<sup>${rendered}</sup>`
        break
    }
  }

  return rendered
}

function renderChildren(nodes?: TipTapNode[], options?: RenderHtmlOptions): string {
  if (!nodes || !Array.isArray(nodes) || nodes.length === 0) return ''
  return nodes.map((child) => renderNode(child, options)).join('')
}

function renderNode(node: TipTapNode, options?: RenderHtmlOptions): string {
  if (!node || typeof node !== 'object') return ''

  if (options?.customRenderers?.[node.type || '']) {
    return options.customRenderers[node.type || '']!(node)
  }

  switch (node.type) {
    case 'doc':
      return renderChildren(node.content, options)

    case 'paragraph': {
      const inner = renderChildren(node.content, options)
      return inner ? `<p>${inner}</p>` : '<p></p>'
    }

    case 'heading': {
      const level = Math.min(Math.max(Number(node.attrs?.level) || 1, 1), 6)
      const inner = renderChildren(node.content, options)
      return `<h${level}>${inner}</h${level}>`
    }

    case 'blockquote': {
      const inner = renderChildren(node.content, options)
      return `<blockquote>${inner}</blockquote>`
    }

    case 'bulletList': {
      const inner = renderChildren(node.content, options)
      return `<ul>${inner}</ul>`
    }

    case 'orderedList': {
      const start = node.attrs?.start ? ` start="${Number(node.attrs.start)}"` : ''
      const inner = renderChildren(node.content, options)
      return `<ol${start}>${inner}</ol>`
    }

    case 'listItem': {
      const inner = renderChildren(node.content, options)
      return `<li>${inner}</li>`
    }

    case 'codeBlock': {
      const lang = node.attrs?.language ? ` class="language-${escapeHtml(String(node.attrs.language))}"` : ''
      const codeText = node.content?.map((c) => c.text ?? '').join('') ?? (node.text || '')
      return `<pre><code${lang}>${escapeHtml(codeText)}</code></pre>`
    }

    case 'image': {
      const src = sanitizeUrl(node.attrs?.src)
      const alt = node.attrs?.alt ? ` alt="${escapeHtml(String(node.attrs.alt))}"` : ' alt=""'
      const title = node.attrs?.title ? ` title="${escapeHtml(String(node.attrs.title))}"` : ''
      return `<img src="${src}"${alt}${title} />`
    }

    case 'horizontalRule':
      return '<hr />'

    case 'hardBreak':
      return '<br />'

    case 'text':
      return renderMarks(node.text || '', node.marks)

    default:
      if (node.content && node.content.length > 0) {
        return renderChildren(node.content, options)
      }
      return node.text ? escapeHtml(node.text) : ''
  }
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  colon: ':',
  tab: '\t',
  newline: '\n',
}

function codePointToString(code: number): string {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return ''
  try {
    return String.fromCodePoint(code)
  } catch {
    return ''
  }
}

function decodeHtmlEntitiesOnce(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_match, hex: string) => codePointToString(parseInt(hex, 16)))
    .replace(/&#(\d+);?/g, (_match, dec: string) => codePointToString(parseInt(dec, 10)))
    .replace(/&([a-z]+);/gi, (match, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? match)
}

/**
 * Decodes nested HTML entities so scheme checks cannot be bypassed with
 * entity-encoded payloads such as `&#106;avascript:` or `javascript&colon;`.
 */
function decodeHtmlEntities(value: string): string {
  let decoded = value
  for (let i = 0; i < 5; i += 1) {
    const next = decodeHtmlEntitiesOnce(decoded)
    if (next === decoded) break
    decoded = next
  }
  return decoded
}

/**
 * Allowlist-based URL safety check for raw HTML attributes. Decodes entities and
 * strips control characters/whitespace before inspecting the scheme, so tricks
 * like `java&#9;script:` or `jav\tascript:` are rejected.
 */
function isSafeRawUrl(rawUrl: string): boolean {
  const decoded = decodeHtmlEntities(rawUrl)
  const compact = decoded.replace(/[\u0000-\u0020\u007f-\u009f]/g, '')
  if (compact.startsWith('//') || compact.startsWith('/\\')) return false
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(compact)
  if (!schemeMatch) return true // relative URL / fragment
  const scheme = schemeMatch[1]!.toLowerCase()
  return scheme === 'http' || scheme === 'https' || scheme === 'mailto' || scheme === 'tel'
}

const RAW_HTML_BLOCKED_TAGS = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'svg', 'math', 'link', 'meta', 'base',
  'form', 'input', 'button', 'textarea', 'select', 'option', 'frame', 'frameset', 'applet',
  'xmp', 'noembed', 'noframes', 'template',
])

/** Tags whose entire element (start tag, content, end tag) is removed when closed. */
const RAW_HTML_BLOCKED_ELEMENTS = new Set([
  'script', 'style', 'iframe', 'object', 'textarea', 'xmp', 'noembed', 'template',
])

/**
 * Blocked elements whose content the tokenizer reads as raw text rather than markup.
 * With no closing tag their content runs to EOF and is emitted as the element's data,
 * so removing the element must remove the body too. `iframe`, `noframes` and `template`
 * carry fallback content and stay in normal markup parsing, so their bodies are still
 * sanitized rather than dropped.
 */
const RAW_HTML_RAWTEXT_ELEMENTS = new Set(['script', 'style', 'textarea', 'xmp', 'noembed'])

const RAW_HTML_BLOCKED_ATTRS = new Set([
  'style', 'srcset', 'srcdoc', 'formaction', 'xlink:href', 'ping', 'background',
])

/**
 * URL sinks checked against the scheme allowlist. `srcset`, `formaction` and `background`
 * are dropped earlier by RAW_HTML_BLOCKED_ATTRS and are listed only so the sink stays
 * documented if that removal ever moves.
 */
const RAW_HTML_URL_ATTRS = new Set([
  'href', 'src', 'action', 'formaction', 'data', 'srcset', 'poster', 'background',
])

type RawHtmlAttr = { name: string; value: string; hasValue: boolean }

type RawHtmlTag = {
  /** Index just after the tag's terminating `>` (or html.length when unterminated). */
  end: number
  terminated: boolean
  closing: boolean
  name: string
  attrs: RawHtmlAttr[]
}

function isHtmlWhitespace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\f' || ch === '\r'
}

/**
 * Scans one start/end tag beginning at `start` (the `<`), following the WHATWG
 * HTML tokenizer rules for attribute boundaries: names terminate at whitespace,
 * `/`, `>`, or `=`; a new attribute may start immediately after a previous value's
 * closing quote or after a `/`; unquoted values end at whitespace or `>`; quoted
 * values swallow `>`. Returns null when `<` does not open a tag (per spec, a `<`
 * not followed by a letter is literal text).
 */
function readRawHtmlTag(html: string, start: number): RawHtmlTag | null {
  const n = html.length
  let i = start + 1
  let closing = false
  if (html[i] === '/') {
    closing = true
    i += 1
  }
  if (!/[a-zA-Z]/.test(html[i] ?? '')) return null

  let name = ''
  while (
    i < n &&
    !isHtmlWhitespace(html[i]) &&
    html[i] !== '/' &&
    html[i] !== '>' &&
    html[i] !== '='
  ) {
    name += html[i]
    i += 1
  }

  const attrs: RawHtmlAttr[] = []
  let terminated = false
  while (i < n) {
    while (i < n && isHtmlWhitespace(html[i])) i += 1
    if (i >= n) break
    if (html[i] === '>') {
      i += 1
      terminated = true
      break
    }
    if (html[i] === '/') {
      i += 1
      continue
    }

    let attrName = ''
    while (
      i < n &&
      !isHtmlWhitespace(html[i]) &&
      html[i] !== '/' &&
      html[i] !== '>' &&
      html[i] !== '='
    ) {
      attrName += html[i]
      i += 1
    }

    let k = i
    while (k < n && isHtmlWhitespace(html[k])) k += 1
    let value = ''
    let hasValue = false

    if (html[k] === '=') {
      k += 1
      while (k < n && isHtmlWhitespace(html[k])) k += 1
      hasValue = true
      const quote = html[k]
      if (quote === '"' || quote === "'") {
        k += 1
        while (k < n && html[k] !== quote) {
          value += html[k]
          k += 1
        }
        if (k < n) k += 1
        i = k
        attrs.push({ name: attrName, value, hasValue })
      } else if (quote === '>' || quote === undefined) {
        attrs.push({ name: attrName, value: '', hasValue: true })
        i = quote === '>' ? k + 1 : k
        if (quote === '>') {
          terminated = true
          break
        }
      } else {
        while (k < n && !isHtmlWhitespace(html[k]) && html[k] !== '>') {
          value += html[k]
          k += 1
        }
        if (html[k] === '>') {
          k += 1
          terminated = true
        }
        i = k
        attrs.push({ name: attrName, value, hasValue })
        if (terminated) break
      }
    } else if (html[k] === '>') {
      attrs.push({ name: attrName, value: '', hasValue: true })
      i = k + 1
      terminated = true
      break
    } else {
      attrs.push({ name: attrName, value, hasValue })
      i = k > i ? k : i
    }
  }

  return { end: i, terminated, closing, name, attrs }
}

function escapeRawHtmlNamePart(value: string): string {
  return value.replace(/</g, '&lt;').replace(/"/g, '&quot;')
}

function escapeRawHtmlValue(value: string): string {
  return value.replace(/</g, '&lt;').replace(/"/g, '&quot;')
}

/** Finds the end (index after `>`) of `</tagName ...>` starting from `from`, quote-aware. */
function findRawHtmlElementEnd(html: string, from: number, tagName: string): number {
  const closeRe = new RegExp('</' + tagName + '[\\s/>]', 'i')
  const rest = html.slice(from)
  const match = closeRe.exec(rest)
  if (!match) return -1
  const tag = readRawHtmlTag(html, from + match.index)
  if (!tag || !tag.terminated) return html.length
  return tag.end
}

/**
 * Index just past a comment opened at `start` (`<!--` or `<!-`), or -1 when it never
 * terminates. The tokenizer closes a comment in the comment end state (`-->`) and in the
 * comment end bang state (`--!>`), and the comment start dash state closes abruptly on
 * `<!-->` and `<!--->`. Taking the earliest of the two terminators reproduces the state
 * machine: reaching either sequence means the last two characters moved the tokenizer into
 * the comment end state, and from there `!` only advances to the comment end bang state.
 */
function findCommentEnd(html: string, start: number): number {
  const marker = html.startsWith('<!--', start)
  const from = marker ? start + 4 : start + 3
  if (marker) {
    if (html[start + 4] === '>') return start + 5
    if (html[start + 4] === '-' && html[start + 5] === '>') return start + 6
  }
  let at = -1
  for (const terminator of ['-->', '--!>']) {
    const found = html.indexOf(terminator, from)
    if (found !== -1 && (at === -1 || found < at)) at = found
  }
  if (at === -1) return -1
  return at + (html.startsWith('--!>', at) ? 4 : 3)
}

/**
 * Single-pass tag sanitizer: parses tags with browser attribute-boundary rules,
 * removes blocked tags (and whole blocked elements), drops event-handler and
 * dangerous attributes, and neutralizes non-allowlisted href/src schemes.
 * Clean, well-formed tags are emitted byte-identical; only tags that need a
 * change (or contain `<`/quote artifacts in names) are rebuilt with quoted,
 * escaped values so removals can never splice a new live tag together.
 */
function sanitizeRawHtmlTags(html: string): string {
  let out = ''
  let i = 0
  const n = html.length

  while (i < n) {
    const lt = html.indexOf('<', i)
    if (lt === -1) {
      out += html.slice(i)
      break
    }
    out += html.slice(i, lt)
    i = lt

    if (html.startsWith('<!--', i) || (html[i + 1] === '!' && html[i + 2] === '-')) {
      const stop = findCommentEnd(html, i)
      if (stop === -1) {
        // Unterminated comment: the tokenizer keeps it open to EOF and emits nothing, so the
        // tail is dropped. Stopping at `n` instead (the old behaviour) copied everything after
        // `<!----!>` — a comment that browsers had already closed — straight into the DOM.
        break
      }
      out += html.slice(i, stop)
      i = stop
      continue
    }
    if (html[i + 1] === '!' || html[i + 1] === '?') {
      const gt = html.indexOf('>', i + 2)
      if (gt === -1) break // bogus comment state runs to EOF; emit nothing rather than the tail
      out += html.slice(i, gt + 1)
      i = gt + 1
      continue
    }

    const tag = readRawHtmlTag(html, i)
    if (!tag) {
      out += '<'
      i += 1
      continue
    }

    const lowerName = tag.name.toLowerCase()
    if (RAW_HTML_BLOCKED_TAGS.has(lowerName)) {
      if (!tag.closing && RAW_HTML_BLOCKED_ELEMENTS.has(lowerName)) {
        const elemEnd = findRawHtmlElementEnd(html, tag.end, lowerName)
        if (elemEnd !== -1) {
          i = elemEnd
          continue
        }
        if (RAW_HTML_RAWTEXT_ELEMENTS.has(lowerName)) {
          // Never closed: its body is raw text to the tokenizer and dies with the element.
          // Reaching here would emit `<style>`/`<script>` source as text, which turns live
          // once the output is placed in a style, attribute or raw-text context.
          break
        }
      }
      i = tag.end
      continue
    }

    if (!tag.terminated) {
      // Browsers discard an unterminated tag (and everything after its `<`);
      // dropping it here matches that and prevents quote-revival on concatenation.
      i = n
      continue
    }

    let changed = false
    const kept: RawHtmlAttr[] = []
    for (const attr of tag.attrs) {
      const lowerAttr = attr.name.toLowerCase()
      if (/^on[a-z]+$/.test(lowerAttr)) {
        changed = true
        continue
      }
      if (RAW_HTML_BLOCKED_ATTRS.has(lowerAttr)) {
        changed = true
        continue
      }
      if (lowerAttr === '' || lowerAttr.startsWith('=') || lowerAttr.includes('"') || lowerAttr.includes('<')) {
        changed = true
        continue
      }
      if (RAW_HTML_URL_ATTRS.has(lowerAttr) && attr.hasValue && !isSafeRawUrl(attr.value)) {
        kept.push({ name: attr.name, value: '#', hasValue: true })
        changed = true
        continue
      }
      kept.push(attr)
    }

    const original = html.slice(i, tag.end)
    if (!changed && !tag.name.includes('<')) {
      out += original
    } else {
      let rebuilt = '<' + (tag.closing ? '/' : '') + escapeRawHtmlNamePart(tag.name)
      for (const attr of kept) {
        rebuilt += ' ' + escapeRawHtmlNamePart(attr.name)
        if (attr.hasValue) rebuilt += '="' + escapeRawHtmlValue(attr.value) + '"'
      }
      rebuilt += '>'
      out += rebuilt
    }
    i = tag.end
  }

  return out
}

/**
 * Sanitizes arbitrary raw HTML strings. Defense-in-depth only: callers rendering
 * untrusted HTML must still isolate it (e.g. a sandboxed iframe without
 * allow-same-origin). Parses tags with browser attribute-boundary rules
 * (whitespace, `/`, and post-closing-quote adjacency all start attributes) and
 * removes blocked tags (whole script/style/iframe/object/textarea/xmp/noembed/template
 * elements are dropped, including the body of an unclosed raw-text element), event-handler
 * attributes (on*), dangerous attributes (style, srcset, srcdoc, formaction, xlink:href,
 * ping, background), and neutralizes non-allowlisted schemes in every URL sink (href, src,
 * action, data, poster, …), including entity-encoded variants. Comments follow the
 * tokenizer's end states (`-->`, `--!>`, `<!-->`, `<!--->`) and unterminated comments and
 * declarations are dropped instead of copied, so neither can hand the rest of the document
 * to the DOM untouched.
 * Because rules apply per parsed attribute (not per regex match on the raw
 * string), separator tricks such as `<img/onerror=...>` or
 * `<a href="x"onclick=...>` are caught.
 */
export function sanitizeHtmlString(rawHtml: string): string {
  if (!rawHtml) return ''
  return sanitizeRawHtmlTags(rawHtml)
}

/**
 * Converts a TipTap / ProseMirror JSON AST (or string representation) into semantic, accessible HTML.
 */
export function renderContentToHtml(
  content: unknown,
  options?: RenderHtmlOptions
): string {
  if (!content) return ''

  if (typeof content === 'string') {
    const trimmed = content.trim()
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (parsed && typeof parsed === 'object') {
          return renderNode(parsed as TipTapNode, options)
        }
      } catch {
        // Fall back to plain string
      }
    }
    // Return sanitized HTML string
    return sanitizeHtmlString(trimmed)
  }

  if (typeof content === 'object') {
    return renderNode(content as TipTapNode, options)
  }

  return ''
}
