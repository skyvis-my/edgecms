/**
 * Literal-output regressions for sanitizeHtmlString's markup-declaration and
 * raw-text paths.
 *
 * Expectations here are HARDCODED strings, deliberately not derived from the
 * tokenizer oracle in serializer.bypass.test.ts: that oracle reimplemented the same
 * `indexOf('-->')`-only comment rule as the sanitizer, so both agreed while browsers
 * executed the payload (`<!----!>` closes a comment per the comment-end-bang state).
 *
 * Spec: https://html.spec.whatwg.org/multipage/parsing.html#tokenization
 */
import { describe, expect, it } from 'bun:test'
import { renderContentToHtml, sanitizeHtmlString } from '../serializer'

describe('sanitizeHtmlString: comment end states', () => {
  it('terminates a comment at --!> (comment end bang state)', () => {
    // The payload that used to fall through to `stop = n` and copy the whole document.
    // The comment itself is kept (browsers render it as nothing); the script is gone.
    expect(sanitizeHtmlString('<!----!><script>alert(1)</script>')).toBe('<!----!>')
    expect(sanitizeHtmlString('<!--x--!><script>alert(1)</script>')).toBe('<!--x--!>')
    expect(sanitizeHtmlString('<!--x--!><img src="y" onerror="alert(1)">')).toBe('<!--x--!><img src="y">')
  })

  it('honours the abrupt closes <!--> and <!--->', () => {
    expect(sanitizeHtmlString('<!--> <script>alert(1)</script>')).toBe('<!--> ')
    expect(sanitizeHtmlString('<!---><img src="x" onerror="alert(1)">')).toBe('<!---><img src="x">')
    // <!----> is `<!--` + `-->`, i.e. one comment, not `<!---` + `>`.
    expect(sanitizeHtmlString('<!----><img src="x" onerror="alert(1)">')).toBe('<!----><img src="x">')
  })

  it('does not treat !> or a lone -> as a comment terminator', () => {
    // <!--!> stays open (comment start dash on `!` reconsumes in comment state), and a
    // comment that never sees -->/--!> runs to EOF, so nothing after it is emitted.
    expect(sanitizeHtmlString('<!--!><img src="x" onerror="alert(1)">')).toBe('')
    expect(sanitizeHtmlString('<!--a--><img src="x" onerror="alert(1)">')).toBe('<!--a--><img src="x">')
  })

  it('drops the tail of an unterminated comment instead of copying it verbatim', () => {
    expect(sanitizeHtmlString('<!-- unterminated <script>alert(1)</script>')).toBe('')
    expect(sanitizeHtmlString('text<!-- <img src="x" onerror="alert(1)">')).toBe('text')
    expect(sanitizeHtmlString('a<!-x--!><script>alert(1)</script>')).toBe('a<!-x--!>')
  })

  it('stays byte-identical for terminated comments that contain markup', () => {
    const safe = '<!-- comment with <script>x</script> inside stays a comment -->'
    expect(sanitizeHtmlString(safe)).toBe(safe)
    expect(sanitizeHtmlString('<p>a</p><!-- b --><p>c</p>')).toBe('<p>a</p><!-- b --><p>c</p>')
  })

  it('is reached through the live renderContentToHtml sink', () => {
    expect(renderContentToHtml('<!----!><script>alert(1)</script>')).toBe('<!----!>')
    expect(renderContentToHtml('<!---><img src="x" onerror="alert(1)">')).toBe('<!---><img src="x">')
  })
})

describe('sanitizeHtmlString: bogus declarations', () => {
  it('closes <! and <? declarations at the first >', () => {
    expect(sanitizeHtmlString('<!doctype html><script>alert(1)</script>')).toBe('<!doctype html>')
    expect(sanitizeHtmlString('<?xml version="1.0"?><img src="x" onerror="alert(1)">'))
      .toBe('<?xml version="1.0"?><img src="x">')
  })

  it('never copies the remainder of an unterminated declaration', () => {
    // No `>` exists after the marker: browsers keep the bogus comment open to EOF.
    expect(sanitizeHtmlString('<!x <img src="y" onerror=alert(1)')).toBe('')
    expect(sanitizeHtmlString('keep <?php echo "<b" hi')).toBe('keep ')
  })

  it('may over-drop but never under-drop relative to the browser (<!> edge)', () => {
    // A browser keeps the bogus comment open past `<!>`; closing it at the first `>`
    // only loses text, it cannot release markup the browser would honour.
    expect(sanitizeHtmlString('<!><script>alert(1)</script>')).toBe('<!>')
  })
})

describe('sanitizeHtmlString: blocked raw-text element bodies', () => {
  it('swallows an unclosed raw-text element body instead of leaking it as text', () => {
    expect(sanitizeHtmlString('<style>*{background:url("javascript:alert(1)")}' + 'x</p>')).toBe('')
    expect(sanitizeHtmlString('<script>alert(1)')).toBe('')
    expect(sanitizeHtmlString('<textarea>unclosed <img src="x">')).toBe('')
    expect(sanitizeHtmlString('<style>x</style')).toBe('')
    expect(sanitizeHtmlString('<p>a</p><style>b{color:red}')).toBe('<p>a</p>')
  })

  it('still removes closed blocked elements whole', () => {
    expect(sanitizeHtmlString('<style>body{color:red}</style><p>x</p>')).toBe('<p>x</p>')
    expect(sanitizeHtmlString('<script>alert(1)</script><p>ok</p>')).toBe('<p>ok</p>')
  })

  it('keeps non-rawtext blocked elements scanning their body (browser fallback content)', () => {
    // <iframe> and <template> content is parsed as markup by browsers, so the body must
    // still be sanitized rather than dropped wholesale.
    expect(sanitizeHtmlString('<iframe src="//evil.com">fallback <img src="x" onerror="alert(1)">'))
      .toBe('fallback <img src="x">')
  })
})

describe('sanitizeHtmlString: raw-text container blocklist', () => {
  it('blocks xmp, noembed, noframes and template', () => {
    expect(sanitizeHtmlString('<template><img src="x" onerror="alert(1)"></template>')).toBe('')
    expect(sanitizeHtmlString('<noembed><img src="x" onerror="alert(1)"></noembed>')).toBe('')
    expect(sanitizeHtmlString('<xmp><style></xmp><img src="x" onerror="alert(1)"></xmp>'))
      .toBe('<img src="x">')
    expect(sanitizeHtmlString('<noframes><img src="x" onerror="alert(1)"></noframes>'))
      .toBe('<img src="x">')
  })

  it('handles unclosed xmp and template per their content model', () => {    expect(sanitizeHtmlString('<xmp>unclosed <img src="x" onerror="alert(1)">')).toBe('')
    expect(sanitizeHtmlString('<template>unclosed <img src="x" onerror="alert(1)">'))
      .toBe('unclosed <img src="x">')
  })
})

describe('sanitizeHtmlString: URL scheme sinks beyond href/src', () => {
  it('neutralizes javascript: in poster, action, data and srcset sinks', () => {
    expect(sanitizeHtmlString('<video poster="javascript:alert(1)"></video>')).toBe('<video poster="#"></video>')
    expect(sanitizeHtmlString('<video poster=JaVaScRiPt:alert(1)></video>')).toBe('<video poster="#"></video>')
    expect(sanitizeHtmlString('<video poster="//evil.com/x"></video>')).toBe('<video poster="#"></video>')
    expect(sanitizeHtmlString('<a href="https://ok.com" action="javascript:alert(1)">c</a>'))
      .toBe('<a href="https://ok.com" action="#">c</a>')
    expect(sanitizeHtmlString('<div data="javascript:alert(1)">x</div>')).toBe('<div data="#">x</div>')
  })

  it('leaves safe values in those sinks untouched', () => {
    expect(sanitizeHtmlString('<video poster="https://cdn/x.jpg" src="https://cdn/x.mp4"></video>'))
      .toBe('<video poster="https://cdn/x.jpg" src="https://cdn/x.mp4"></video>')
    expect(sanitizeHtmlString('<div data="note" data-id="7">x</div>')).toBe('<div data="note" data-id="7">x</div>')
  })

  it('keeps the duplicate-attribute rewrite working', () => {
    // Browsers honour the first occurrence, so the later one must be neutralized and the
    // tag must be rebuilt (not copied verbatim).
    expect(sanitizeHtmlString('<a href="x"href="javascript:alert(1)">c</a>')).toBe('<a href="x" href="#">c</a>')
    expect(sanitizeHtmlString('<a href="javascript:alert(1)" href="x">c</a>')).toBe('<a href="#" href="x">c</a>')
    expect(sanitizeHtmlString('<video poster="a"poster="javascript:alert(1)"></video>'))
      .toBe('<video poster="a" poster="#"></video>')
  })
})
