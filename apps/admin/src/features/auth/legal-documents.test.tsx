import { expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { LegalDocuments } from './legal-documents'

test('documents open separately without losing form input', () => {
  const html = renderToStaticMarkup(
    <LegalDocuments termsUrl='https://example.org/terms' privacyUrl='https://example.org/privacy' />
  )
  expect(html).toContain('href="https://example.org/terms"')
  expect(html).toContain('href="https://example.org/privacy"')
  expect(html.match(/target="_blank"/g)).toHaveLength(2)
  expect(html).not.toContain('administrator')
})

test('unavailable or unsafe destinations have a readable fallback and no broken link', () => {
  for (const url of ['', '/terms', 'javascript:alert(1)', 'https://user@host.org/terms']) {
    const html = renderToStaticMarkup(<LegalDocuments termsUrl={url} privacyUrl='' />)
    expect(html).not.toContain('href=')
    expect(html).toContain('administrator')
  }
})
