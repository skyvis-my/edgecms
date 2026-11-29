import '../../../../test-utils/setup'
import { describe, expect, it, vi } from 'bun:test'
import { render, screen } from '@testing-library/react'
import type { CollectionDefinition } from '@/features/collections/api/collections-api'

// Self-contained mock of the preview bridge contract (the real bridge is
// covered by packages/client/src/__tests__/preview.test.ts). The serializer is
// loaded from source so this test does not depend on a fresh dist build.
// Keep the mock shape identical to entry-form.preview-security.test.tsx because
// bun:test shares mocked module records across files in one process.
vi.mock('@edgecms/client', async () => {
  const serializer = await import('../../../../../../packages/client/src/serializer')
  return {
    renderContentToHtml: serializer.renderContentToHtml,
    EDGECMS_PREVIEW_READY_TYPE: 'EDGECMS_PREVIEW_READY',
    EDGECMS_PREVIEW_MESSAGE_TYPE: 'EDGECMS_PREVIEW_UPDATE',
    sendDraftPreviewUpdate: (
      targetWindow: { postMessage: (message: unknown, origin: string) => void },
      payload: unknown,
      options?: { targetOrigin?: string; token?: string }
    ) => {
      targetWindow.postMessage(
        { type: 'EDGECMS_PREVIEW_UPDATE', token: options?.token, payload },
        options?.targetOrigin || '*'
      )
    },
  }
})

const collection = {
  id: 'col-1',
  name: 'Articles',
  slug: 'articles',
  defaultLocale: 'en',
  supportedLocales: ['en'],
  fields: [{ name: 'body', type: 'richtext', required: false, localizable: false }],
} as unknown as CollectionDefinition

async function renderInspector(entryData: Record<string, unknown>) {
  const { EntryPreviewPanel } = await import(`./entry-preview-panel?bypass=${Date.now()}`)
  return render(
    <EntryPreviewPanel
      iframeReady={false}
      previewView='inspector'
      setPreviewView={vi.fn()}
      previewDevice='desktop'
      setPreviewDevice={vi.fn()}
      computedPreviewUrl=''
      iframeRef={{ current: null }}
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
      entryData={entryData}
    />
  )
}

describe('EntryPreviewPanel richtext inspector XSS isolation', () => {
  it('renders richtext draft HTML inside a sandboxed iframe without allow-same-origin', async () => {
    await renderInspector({
      body: '<p>Hello draft</p><script>alert(1)</script><a href="&#106;avascript:alert(1)">x</a>',
    })

    const iframe = screen.getByTestId('richtext-preview-iframe-body') as HTMLIFrameElement
    expect(iframe).toBeDefined()
    expect(iframe.tagName).toBe('IFRAME')

    const sandbox = iframe.getAttribute('sandbox')
    expect(sandbox).not.toBeNull()
    expect(sandbox).not.toContain('allow-same-origin')
    expect(sandbox).not.toContain('allow-scripts')

    const srcDoc = iframe.getAttribute('srcdoc') ?? ''
    expect(srcDoc).toContain('<p>Hello draft</p>')
    expect(srcDoc).not.toContain('<script>')
    expect(srcDoc).toContain('href="#"')
  })

  it('does not inject draft HTML into the admin DOM via dangerouslySetInnerHTML', async () => {
    const { container } = await renderInspector({
      body: '<img src=x onerror="window.__pwned=1"><p>safe</p>',
    })

    expect(container.querySelector('.prose')).toBeNull()
    expect(container.querySelector('img[src="x"]')).toBeNull()
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined()
    expect(screen.getByTestId('richtext-preview-iframe-body')).toBeDefined()
  })

  it('still renders the live preview iframe in iframe mode', async () => {
    const { EntryPreviewPanel } = await import(`./entry-preview-panel?bypass=${Date.now()}`)
    render(
      <EntryPreviewPanel
        iframeReady={false}
        previewView='iframe'
        setPreviewView={vi.fn()}
        previewDevice='desktop'
        setPreviewDevice={vi.fn()}
        computedPreviewUrl='http://localhost:3000/preview'
        iframeRef={{ current: null }}
        onClosePreview={vi.fn()}
        previewTargetUrl='http://localhost:3000/preview'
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
    const live = screen.getByTestId('live-preview-iframe') as HTMLIFrameElement
    expect(live.getAttribute('src')).toContain('http://localhost:3000/preview')
  })
})