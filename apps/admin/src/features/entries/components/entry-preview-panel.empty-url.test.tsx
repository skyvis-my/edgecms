import '../../../../test-utils/setup'
import { describe, expect, it, vi } from 'bun:test'
import { fireEvent, render, screen } from '@testing-library/react'
import type { RefObject } from 'react'
import type { CollectionDefinition } from '@/features/collections/api/collections-api'
import { EntryPreviewPanel } from './entry-preview-panel'

const collection = {
  id: 'col-1',
  name: 'Articles',
  slug: 'articles',
  singleton: false,
  defaultLocale: 'en',
  supportedLocales: ['en'],
  fields: [{ name: 'title', type: 'text', required: false, localizable: false }],
} as unknown as CollectionDefinition

function renderPanel(computedPreviewUrl: string, iframeRef: RefObject<HTMLIFrameElement | null>) {
  return render(
    <EntryPreviewPanel
      iframeReady={false}
      previewView='iframe'
      setPreviewView={vi.fn()}
      previewDevice='desktop'
      setPreviewDevice={vi.fn()}
      computedPreviewUrl={computedPreviewUrl}
      iframeRef={iframeRef}
      onClosePreview={vi.fn()}
      previewTargetUrl=''
      setPreviewTargetUrl={vi.fn()}
      previewToken={null}
      onFetchPreviewToken={vi.fn()}
      onIframeLoad={vi.fn()}
      slug='hello'
      status='draft'
      activeLocale='en'
      collection={collection}
    />
  )
}

/**
 * An empty `src` attribute resolves to the hosting document, so clearing the
 * target URL made the panel fire an authenticated request that nested the admin
 * app inside itself. The attribute must be absent, not empty.
 */
describe('EntryPreviewPanel with no preview URL', () => {
  it('omits the src attribute instead of pointing the iframe at the admin document', () => {
    const iframeRef: RefObject<HTMLIFrameElement | null> = { current: null }
    renderPanel('', iframeRef)

    const live = screen.getByTestId('live-preview-iframe') as HTMLIFrameElement
    expect(live.hasAttribute('src')).toBe(false)
    expect(live.getAttribute('src')).toBeNull()
  })

  it('does not write an empty src when the reload button is pressed', () => {
    const iframeRef: RefObject<HTMLIFrameElement | null> = { current: null }
    const { container } = renderPanel('', iframeRef)
    const live = container.querySelector('[data-testid="live-preview-iframe"]') as HTMLIFrameElement
    iframeRef.current = live

    fireEvent.click(screen.getByTitle('Reload Preview Iframe'))

    expect(live.hasAttribute('src')).toBe(false)
  })

  it('still sets src for a real preview URL', () => {
    const iframeRef: RefObject<HTMLIFrameElement | null> = { current: null }
    renderPanel('http://localhost:3000/preview', iframeRef)

    const live = screen.getByTestId('live-preview-iframe') as HTMLIFrameElement
    expect(live.getAttribute('src')).toContain('http://localhost:3000/preview')
  })

  it('reloads the iframe when a URL is present', () => {
    const iframeRef: RefObject<HTMLIFrameElement | null> = { current: null }
    const { container } = renderPanel('http://localhost:3000/preview?a=1', iframeRef)
    const live = container.querySelector('[data-testid="live-preview-iframe"]') as HTMLIFrameElement
    iframeRef.current = live

    fireEvent.click(screen.getByTitle('Reload Preview Iframe'))

    expect(live.getAttribute('src')).toContain('http://localhost:3000/preview')
  })
})
