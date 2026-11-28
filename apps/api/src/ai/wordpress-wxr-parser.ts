import type { CommandEnvelope } from '@edgecms/schemas/commands'

export type TipTapMark = {
  type: string
  attrs?: Record<string, unknown>
}

export type TipTapNode = {
  type: string
  attrs?: Record<string, unknown>
  content?: TipTapNode[]
  text?: string
  marks?: TipTapMark[]
}

export type TipTapDoc = {
  type: 'doc'
  content: TipTapNode[]
}

export type WordPressPostItem = {
  postId?: string
  title: string
  slug: string
  status: string
  postType: string
  pubDate?: string
  creator?: string
  categories: string[]
  tags: string[]
  rawContent: string
  tipTapDoc: TipTapDoc
}

export type StageWordPressOptions = {
  postType?: string
  defaultStatus?: 'draft' | 'published'
  locale?: string
  actorUserId?: string
}

export type StageWordPressResult = {
  commands: CommandEnvelope[]
  summary: {
    totalItems: number
    stagedCount: number
    skippedCount: number
    postTypes: Record<string, number>
  }
}

/**
 * Decodes standard HTML and XML entities.
 */
export function decodeXmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
}

function cleanSlug(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80)
  return slug || `wp-post-${Date.now()}`
}

/**
 * Maps a closing inline tag to the mark type it removes, or null when the tag carries no mark.
 */
function closingMarkType(tagName: string): string | null {
  if (tagName === 'strong' || tagName === 'b') return 'bold'
  if (tagName === 'em' || tagName === 'i') return 'italic'
  if (tagName === 'code') return 'code'
  if (tagName === 'a') return 'link'
  return null
}

/**
 * Pushes the mark carried by an opening inline tag onto the active mark stack.
 */
function applyOpeningMark(activeMarks: TipTapMark[], tagName: string, fullTag: string): void {
  if (tagName === 'strong' || tagName === 'b') {
    if (!activeMarks.some((m) => m.type === 'bold')) {
      activeMarks.push({ type: 'bold' })
    }
  } else if (tagName === 'em' || tagName === 'i') {
    if (!activeMarks.some((m) => m.type === 'italic')) {
      activeMarks.push({ type: 'italic' })
    }
  } else if (tagName === 'code') {
    if (!activeMarks.some((m) => m.type === 'code')) {
      activeMarks.push({ type: 'code' })
    }
  } else if (tagName === 'a') {
    const hrefMatch = /href=["']([^"']*)["']/i.exec(fullTag)
    if (hrefMatch?.[1]) {
      activeMarks.push({
        type: 'link',
        attrs: { href: decodeXmlEntities(hrefMatch[1]) },
      })
    }
  }
}

function pushInlineTextNode(nodes: TipTapNode[], rawText: string, activeMarks: TipTapMark[]): void {
  const decoded = decodeXmlEntities(rawText)
  if (!decoded) return
  nodes.push({
    type: 'text',
    text: decoded,
    ...(activeMarks.length > 0 ? { marks: [...activeMarks] } : {}),
  })
}

/**
 * Removes the mark carried by a closing inline tag from the active mark stack.
 */
function popClosingMark(activeMarks: TipTapMark[], tagName: string): void {
  const markType = closingMarkType(tagName)
  if (!markType) return
  const idx = activeMarks.findIndex((m) => m.type === markType)
  if (idx !== -1) activeMarks.splice(idx, 1)
}

/**
 * Parses inline HTML string into TipTap text nodes with marks (bold, italic, code, link).
 */
export function parseInlineContent(html: string): TipTapNode[] {
  if (!html) return []

  // Strip XML/HTML comments so Gutenberg markers never leak into user-visible text
  const cleanHtml = html.replace(/<!--[\s\S]*?-->/g, '')
  if (!cleanHtml) return []

  const nodes: TipTapNode[] = []
  // Tokenize tags and text
  const tagRegex = /(<\/?([a-zA-Z0-9]+)(?:\s+[^>]*)?>)/g
  let lastIndex = 0
  const activeMarks: TipTapMark[] = []

  let match: RegExpExecArray | null
  while ((match = tagRegex.exec(cleanHtml)) !== null) {
    const textBefore = cleanHtml.slice(lastIndex, match.index)
    if (textBefore) pushInlineTextNode(nodes, textBefore, activeMarks)

    const fullTag = match[1] ?? ''
    const tagName = (match[2] ?? '').toLowerCase()

    if (fullTag.startsWith('</')) {
      popClosingMark(activeMarks, tagName)
    } else {
      // Opening tag
      applyOpeningMark(activeMarks, tagName, fullTag)
    }

    lastIndex = tagRegex.lastIndex
  }

  const trailingText = cleanHtml.slice(lastIndex)
  if (trailingText) pushInlineTextNode(nodes, trailingText, activeMarks)

  return nodes
}

/**
 * Returns nested Gutenberg or classic-HTML nodes for container/unknown blocks,
 * or null when the content matches neither pattern.
 */
function nestedOrClassicNodes(trimmedHtml: string): TipTapNode[] | null {
  if (/<!--\s*wp:/i.test(trimmedHtml)) {
    return gutenbergToTipTap(trimmedHtml).content
  }
  const classic = parseClassicHtml(trimmedHtml)
  return classic.length > 0 ? classic : null
}

/** Collects TipTap listItem nodes from the <li> elements in the given HTML. */
function collectListItems(html: string): TipTapNode[] {
  const listItems: TipTapNode[] = []
  const liRegex = /<li(?:\s+[^>]*)?>([\s\S]*?)<\/li>/gi
  let liMatch: RegExpExecArray | null
  while ((liMatch = liRegex.exec(html)) !== null) {
    const itemContent = parseInlineContent(liMatch[1] ?? '')
    listItems.push({
      type: 'listItem',
      content: [
        {
          type: 'paragraph',
          ...(itemContent.length > 0 ? { content: itemContent } : {}),
        },
      ],
    })
  }
  return listItems
}

function parseGroupBlock(trimmedHtml: string): TipTapNode | TipTapNode[] | null {
  const nested = nestedOrClassicNodes(trimmedHtml)
  if (nested) return nested
  const stripped = trimmedHtml.replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]+>/g, ' ').trim()
  if (!stripped) return null
  const content = parseInlineContent(trimmedHtml)
  return content.length > 0 ? { type: 'paragraph', content } : null
}

function parseParagraphBlock(trimmedHtml: string): TipTapNode {
  const pMatch = /<p(?:\s+[^>]*)?>([\s\S]*?)<\/p>/i.exec(trimmedHtml)
  const content = parseInlineContent(pMatch ? (pMatch[1] ?? '') : trimmedHtml)
  return {
    type: 'paragraph',
    ...(content.length > 0 ? { content } : {}),
  }
}

function parseHeadingBlock(
  attrs: Record<string, unknown>,
  trimmedHtml: string
): TipTapNode {
  let level = Number(attrs.level) || 2
  const hMatch = /<h([1-6])(?:\s+[^>]*)?>([\s\S]*?)<\/h\1>/i.exec(trimmedHtml)
  if (hMatch?.[1]) {
    level = Number(hMatch[1]) || level
  }
  const rawText = hMatch ? (hMatch[2] ?? '') : trimmedHtml
  const content = parseInlineContent(rawText)
  return {
    type: 'heading',
    attrs: { level },
    ...(content.length > 0 ? { content } : {}),
  }
}

function parseListBlock(
  attrs: Record<string, unknown>,
  trimmedHtml: string
): TipTapNode | null {
  const ordered = Boolean(attrs.ordered) || /<ol(?:\s+[^>]*)?>/i.test(trimmedHtml)
  const listItems = collectListItems(trimmedHtml)
  if (listItems.length === 0) return null
  return {
    type: ordered ? 'orderedList' : 'bulletList',
    content: listItems,
  }
}

function parseQuoteBlock(trimmedHtml: string): TipTapNode {
  const pRegex = /<p(?:\s+[^>]*)?>([\s\S]*?)<\/p>/gi
  const quoteParagraphs: TipTapNode[] = []
  let pMatch: RegExpExecArray | null
  while ((pMatch = pRegex.exec(trimmedHtml)) !== null) {
    const content = parseInlineContent(pMatch[1] ?? '')
    quoteParagraphs.push({
      type: 'paragraph',
      ...(content.length > 0 ? { content } : {}),
    })
  }
  if (quoteParagraphs.length === 0) {
    const content = parseInlineContent(trimmedHtml.replace(/<[^>]+>/g, ' ').trim())
    quoteParagraphs.push({
      type: 'paragraph',
      ...(content.length > 0 ? { content } : {}),
    })
  }
  return {
    type: 'blockquote',
    content: quoteParagraphs,
  }
}

function parseCodeBlock(attrs: Record<string, unknown>, trimmedHtml: string): TipTapNode {
  const codeMatch = /<code(?:\s+[^>]*)?>([\s\S]*?)<\/code>/i.exec(trimmedHtml)
  const rawCode = codeMatch ? (codeMatch[1] ?? '') : trimmedHtml.replace(/<\/?pre[^>]*>/gi, '')
  const codeText = decodeXmlEntities(rawCode.trim())
  return {
    type: 'codeBlock',
    ...(attrs.language ? { attrs: { language: String(attrs.language) } } : {}),
    content: [{ type: 'text', text: codeText }],
  }
}

function parseImageBlock(
  attrs: Record<string, unknown>,
  trimmedHtml: string
): TipTapNode | null {
  const imgMatch =
    /<img(?:\s+[^>]*)src=["']([^"']*)["'](?:\s+[^>]*)alt=["']([^"']*)["']?/i.exec(
      trimmedHtml
    ) || /<img(?:\s+[^>]*)src=["']([^"']*)["']/i.exec(trimmedHtml)
  const src = imgMatch?.[1] ? decodeXmlEntities(imgMatch[1]) : String(attrs.url || '')
  const alt = imgMatch?.[2] ? decodeXmlEntities(imgMatch[2]) : String(attrs.alt || '')
  if (!src) return null
  return {
    type: 'image',
    attrs: {
      src,
      alt,
      ...(attrs.title ? { title: String(attrs.title) } : {}),
    },
  }
}

function parseUnknownBlock(trimmedHtml: string): TipTapNode | TipTapNode[] | null {
  const nested = nestedOrClassicNodes(trimmedHtml)
  if (nested) return nested
  const stripped = trimmedHtml.replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]+>/g, ' ').trim()
  if (!stripped) return null
  const content = parseInlineContent(trimmedHtml)
  return {
    type: 'paragraph',
    ...(content.length > 0 ? { content } : {}),
  }
}

type GutenbergBlockHandler = (
  attrs: Record<string, unknown>,
  trimmedHtml: string
) => TipTapNode | TipTapNode[] | null

const GROUP_BLOCK_HANDLER: GutenbergBlockHandler = (_attrs, html) => parseGroupBlock(html)
const PARAGRAPH_BLOCK_HANDLER: GutenbergBlockHandler = (_attrs, html) => parseParagraphBlock(html)
const QUOTE_BLOCK_HANDLER: GutenbergBlockHandler = (_attrs, html) => parseQuoteBlock(html)
const SEPARATOR_BLOCK_HANDLER: GutenbergBlockHandler = () => ({ type: 'horizontalRule' })

/** Maps Gutenberg block names (including legacy non-prefixed aliases) to their TipTap builders. */
const GUTENBERG_BLOCK_HANDLERS = new Map<string, GutenbergBlockHandler>([
  ['core/group', GROUP_BLOCK_HANDLER],
  ['group', GROUP_BLOCK_HANDLER],
  ['core/columns', GROUP_BLOCK_HANDLER],
  ['columns', GROUP_BLOCK_HANDLER],
  ['core/column', GROUP_BLOCK_HANDLER],
  ['column', GROUP_BLOCK_HANDLER],
  ['core/cover', GROUP_BLOCK_HANDLER],
  ['cover', GROUP_BLOCK_HANDLER],
  ['core/paragraph', PARAGRAPH_BLOCK_HANDLER],
  ['paragraph', PARAGRAPH_BLOCK_HANDLER],
  ['core/heading', parseHeadingBlock],
  ['heading', parseHeadingBlock],
  ['core/list', parseListBlock],
  ['list', parseListBlock],
  ['core/quote', QUOTE_BLOCK_HANDLER],
  ['quote', QUOTE_BLOCK_HANDLER],
  ['core/code', parseCodeBlock],
  ['code', parseCodeBlock],
  ['core/image', parseImageBlock],
  ['image', parseImageBlock],
  ['core/separator', SEPARATOR_BLOCK_HANDLER],
  ['separator', SEPARATOR_BLOCK_HANDLER],
])

/**
 * Parses a single Gutenberg block by block name, attributes JSON, and raw inner HTML.
 */
function parseGutenbergBlock(
  blockName: string,
  attrsJson: string | undefined,
  innerHtml: string
): TipTapNode | TipTapNode[] | null {
  let attrs: Record<string, unknown> = {}
  if (attrsJson) {
    try {
      attrs = JSON.parse(attrsJson)
    } catch {
      attrs = {}
    }
  }

  const trimmedHtml = innerHtml.trim()
  const handler = GUTENBERG_BLOCK_HANDLERS.get(blockName)
  if (!handler) return parseUnknownBlock(trimmedHtml)
  return handler(attrs, trimmedHtml)
}

/**
 * Builds the TipTap block nodes (0 or 1) contributed by a single classic-HTML tag.
 */
function classicTextBlockNodes(rawTag: string, inner: string): TipTapNode[] {
  const levelMatch = /^h([1-6])$/.exec(rawTag)
  const content = parseInlineContent(inner)
  if (content.length === 0) return []
  if (levelMatch?.[1]) {
    return [{ type: 'heading', attrs: { level: parseInt(levelMatch[1], 10) }, content }]
  }
  return [{ type: 'paragraph', content }]
}

function classicLiteralBlockNodes(rawTag: string, inner: string): TipTapNode[] {
  if (rawTag === 'blockquote') {
    const content = parseInlineContent(inner.replace(/<[^>]+>/g, ' ').trim())
    return [{ type: 'blockquote', content: [{ type: 'paragraph', content }] }]
  }
  const codeMatch = /<code(?:\s+[^>]*)?>([\s\S]*?)<\/code>/i.exec(inner)
  const codeText = decodeXmlEntities((codeMatch ? codeMatch[1] : inner) ?? '').trim()
  return [{ type: 'codeBlock', content: [{ type: 'text', text: codeText }] }]
}

function classicListBlockNodes(rawTag: string, inner: string): TipTapNode[] {
  const listItems = collectListItems(inner)
  if (listItems.length === 0) return []
  return [{ type: rawTag === 'ol' ? 'orderedList' : 'bulletList', content: listItems }]
}

function classicImageBlockNodes(fullTag: string): TipTapNode[] {
  const srcMatch = /src=["']([^"']*)["']/i.exec(fullTag)
  const altMatch = /alt=["']([^"']*)["']/i.exec(fullTag)
  if (!srcMatch?.[1]) return []
  return [
    {
      type: 'image',
      attrs: {
        src: decodeXmlEntities(srcMatch[1]),
        alt: altMatch?.[1] ? decodeXmlEntities(altMatch[1]) : '',
      },
    },
  ]
}

function classicBlockNodes(rawTag: string, inner: string, fullTag: string): TipTapNode[] {
  if (rawTag === 'p' || /^h[1-6]$/.test(rawTag)) return classicTextBlockNodes(rawTag, inner)
  if (rawTag === 'blockquote' || rawTag === 'pre') return classicLiteralBlockNodes(rawTag, inner)
  if (rawTag === 'ul' || rawTag === 'ol') return classicListBlockNodes(rawTag, inner)
  if (rawTag === 'hr') return [{ type: 'horizontalRule' }]
  if (rawTag === 'img') return classicImageBlockNodes(fullTag)
  return []
}

/**
 * Parses raw HTML into TipTap nodes when content does not use Gutenberg block comments.
 */
function parseClassicHtml(html: string): TipTapNode[] {
  const nodes: TipTapNode[] = []
  const blockRegex =
    /<(p|h[1-6]|blockquote|pre|ul|ol|hr|figure|img)(?:\s+[^>]*)?>([\s\S]*?)<\/\1>|<(hr|img)(?:\s+[^>]*)?\/?>/gi

  let match: RegExpExecArray | null

  while ((match = blockRegex.exec(html)) !== null) {
    const rawTag = (match[1] || match[3] || '').toLowerCase()
    const inner = match[2] ?? ''
    nodes.push(...classicBlockNodes(rawTag, inner, match[0]))
  }

  // If no HTML blocks found, split raw text by double newlines
  if (nodes.length === 0) {
    const paragraphs = html.split(/\n\s*\n/)
    for (const p of paragraphs) {
      const trimmed = p.trim()
      if (trimmed) {
        const content = parseInlineContent(trimmed)
        if (content.length > 0) nodes.push({ type: 'paragraph', content })
      }
    }
  }

  return nodes
}

/**
 * Converts WordPress content (Gutenberg blocks or classic HTML) into a TipTap ProseMirror JSON AST.
 */
export function gutenbergToTipTap(contentHtml: string): TipTapDoc {
  if (!contentHtml || !contentHtml.trim()) {
    return { type: 'doc', content: [] }
  }

  const raw = contentHtml.trim()
  const hasGutenbergComments = /<!--\s*wp:/i.test(raw)

  if (!hasGutenbergComments) {
    const content = parseClassicHtml(raw)
    return { type: 'doc', content }
  }

  const nodes: TipTapNode[] = []
  // Matches block start: <!-- wp:name {json}? --> or self-closing <!-- wp:name {json}? /-->
  const blockRegex =
    /<!--\s*wp:([\w/-]+)(?:\s+({[\s\S]*?}))?\s*(\/-->|-->)([\s\S]*?)(?:<!--\s*\/wp:\1\s*-->|$)/gi

  let match: RegExpExecArray | null
  while ((match = blockRegex.exec(raw)) !== null) {
    const blockName = match[1] ?? ''
    const attrsJson = match[2]
    const isSelfClosing = match[3] === '/-->'
    const innerContent = isSelfClosing ? '' : (match[4] ?? '')

    const node = parseGutenbergBlock(blockName, attrsJson, innerContent)
    if (node) {
      if (Array.isArray(node)) {
        nodes.push(...node)
      } else {
        nodes.push(node)
      }
    }
  }

  return { type: 'doc', content: nodes }
}

/**
 * Extracts inner content of an XML tag, handling CDATA blocks.
 */
function extractXmlTagContent(xml: string, tagName: string): string {
  const regex = new RegExp(`<(?:[a-zA-Z0-9]+:)?${tagName}(?:\\s+[^>]*)?>([\\s\\S]*?)<\\/(?:[a-zA-Z0-9]+:)?${tagName}>`, 'i')
  const match = regex.exec(xml)
  if (!match?.[1]) return ''

  let content = match[1].trim()
  const cdataMatch = /<!\[CDATA\[([\s\S]*?)\]\]>/i.exec(content)
  if (cdataMatch?.[1]) {
    return cdataMatch[1].trim()
  }
  return decodeXmlEntities(content)
}

/**
 * Extracts all matching category/tag terms from an item XML chunk.
 */
function extractCategoriesAndTags(itemXml: string): { categories: string[]; tags: string[] } {
  const categories: string[] = []
  const tags: string[] = []

  const catRegex = /<category(?:\s+[^>]*)domain=["']([^"']*)["'](?:\s+[^>]*)?>([\s\S]*?)<\/category>/gi
  let match: RegExpExecArray | null

  while ((match = catRegex.exec(itemXml)) !== null) {
    const domain = (match[1] ?? '').toLowerCase()
    let val = (match[2] ?? '').trim()
    const cdataMatch = /<!\[CDATA\[([\s\S]*?)\]\]>/i.exec(val)
    if (cdataMatch?.[1]) val = cdataMatch[1].trim()
    val = decodeXmlEntities(val)

    if (val) {
      if (domain === 'category') {
        categories.push(val)
      } else if (domain === 'post_tag' || domain === 'tag') {
        tags.push(val)
      }
    }
  }

  return { categories, tags }
}

/**
 * Parses WordPress WXR XML export into structured post items with TipTap AST docs.
 */
export function parseWordPressWxr(wxrXml: string): WordPressPostItem[] {
  if (!wxrXml || !wxrXml.trim()) return []

  const items: WordPressPostItem[] = []
  const itemRegex = /<item>([\s\S]*?)<\/item>/gi

  let match: RegExpExecArray | null
  while ((match = itemRegex.exec(wxrXml)) !== null) {
    const itemXml = match[1] ?? ''

    const title = extractXmlTagContent(itemXml, 'title')
    const rawSlug = extractXmlTagContent(itemXml, 'post_name')
    const status = extractXmlTagContent(itemXml, 'status') || 'publish'
    const postType = extractXmlTagContent(itemXml, 'post_type') || 'post'
    const postId = extractXmlTagContent(itemXml, 'post_id')
    const pubDate = extractXmlTagContent(itemXml, 'pubDate') || extractXmlTagContent(itemXml, 'post_date')
    const creator = extractXmlTagContent(itemXml, 'creator')
    const rawContent = extractXmlTagContent(itemXml, 'encoded')

    const { categories, tags } = extractCategoriesAndTags(itemXml)
    const tipTapDoc = gutenbergToTipTap(rawContent)

    items.push({
      postId: postId || undefined,
      title: title || 'Untitled Post',
      slug: cleanSlug(rawSlug || title),
      status,
      postType,
      pubDate: pubDate || undefined,
      creator: creator || undefined,
      categories,
      tags,
      rawContent,
      tipTapDoc,
    })
  }

  return items
}

/**
 * Converts a WordPress WXR XML export into staged EdgeCMS createEntry CommandEnvelopes.
 */
export function stageWordPressImportCommands(
  wxrXml: string,
  collectionId: string,
  options: StageWordPressOptions = {}
): StageWordPressResult {
  const items = parseWordPressWxr(wxrXml)
  const targetPostType = options.postType ?? 'post'

  const postTypes: Record<string, number> = {}
  for (const item of items) {
    postTypes[item.postType] = (postTypes[item.postType] ?? 0) + 1
  }

  const commands: CommandEnvelope[] = []
  let skippedCount = 0

  for (const item of items) {
    if (item.postType !== targetPostType) {
      skippedCount++
      continue
    }

    const entryStatus: 'draft' | 'published' =
      options.defaultStatus ?? (item.status === 'publish' ? 'published' : 'draft')

    const envelope: CommandEnvelope = {
      type: 'createEntry',
      payload: {
        collectionId,
        slug: item.slug,
        status: entryStatus,
        data: {
          title: item.title,
          slug: item.slug,
          content: item.tipTapDoc,
          categories: item.categories,
          tags: item.tags,
          ...(item.creator ? { author: item.creator } : {}),
          ...(item.pubDate ? { publishedAt: item.pubDate } : {}),
        },
      },
      actor: {
        userId: options.actorUserId ?? 'system',
        source: 'ai',
      },
      dryRun: true,
      timestamp: new Date().toISOString(),
    }

    commands.push(envelope)
  }

  return {
    commands,
    summary: {
      totalItems: items.length,
      stagedCount: commands.length,
      skippedCount,
      postTypes,
    },
  }
}
