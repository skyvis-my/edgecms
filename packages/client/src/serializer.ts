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

/**
 * Sanitizes arbitrary raw HTML strings. Defense-in-depth only: callers rendering
 * untrusted HTML must still isolate it (e.g. a sandboxed iframe without
 * allow-same-origin). Strips script/iframe/form tags, event handlers, dangerous
 * attributes (style, srcset, formaction, srcdoc, xlink:href, ...) and neutralizes
 * non-allowlisted URL schemes, including entity-encoded variants.
 */
export function sanitizeHtmlString(rawHtml: string): string {
  if (!rawHtml) return ''
  return rawHtml
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, '')
    .replace(/<iframe\b[^<]*(?:(?!<\/iframe>)<[^<]*)*<\/iframe>/gi, '')
    .replace(/<object\b[^<]*(?:(?!<\/object>)<[^<]*)*<\/object>/gi, '')
    .replace(/<embed\b[^>]*>/gi, '')
    .replace(
      /<\/?(?:script|style|iframe|object|embed|svg|math|link|meta|base|form|input|button|textarea|select|option|frame|frameset|applet)\b[^>]*>/gi,
      ''
    )
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(
      /\s+(?:style|srcset|srcdoc|formaction|xlink:href|ping|background)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi,
      ''
    )
    .replace(
      /(\s(?:href|src)\s*=\s*)("[^"]*"|'[^']*'|[^\s>]+)/gi,
      (_match, prefix: string, value: string) => {
        const unquoted =
          value.startsWith('"') || value.startsWith("'") ? value.slice(1, -1) : value
        if (!isSafeRawUrl(unquoted)) return `${prefix}"#"`
        return `${prefix}"${unquoted.replace(/"/g, '&quot;')}"`
      }
    )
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
