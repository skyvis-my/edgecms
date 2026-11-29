import '../../../../test-utils/setup'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it, vi, beforeEach } from 'bun:test'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

// Mirror of @edgecms/client's preview bridge contract (the real bridge is
// covered by packages/client/src/__tests__/preview.test.ts). The serializer is
// loaded from source so this test does not depend on a fresh dist build.
// Keep the mock shape identical to entry-preview-panel.security.test.tsx because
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

vi.mock('@tanstack/react-router', () => ({
  useNavigate: vi.fn().mockReturnValue(vi.fn()),
}))

vi.mock('@/stores/tenant-store', () => ({
  useTenantStore: vi.fn().mockImplementation((selector) =>
    selector ? selector({ tenantSlug: 'acme-test' }) : { tenantSlug: 'acme-test' }
  ),
}))

vi.mock('../api/entries-api', () => ({
  entriesKeys: {
    all: ['entries'],
    lists: () => ['entries', 'list'],
    details: () => ['entries', 'detail'],
    detail: (id: string) => ['entries', 'detail', id],
  },
  useCreateEntry: vi.fn().mockReturnValue({ mutateAsync: vi.fn(), isPending: false }),
  useUpdateEntry: vi.fn().mockReturnValue({ mutateAsync: vi.fn(), isPending: false }),
  usePublishEntry: vi.fn().mockReturnValue({ mutateAsync: vi.fn(), isPending: false }),
  useUnpublishEntry: vi.fn().mockReturnValue({ mutateAsync: vi.fn(), isPending: false }),
  useSchedulePublish: vi.fn().mockReturnValue({ mutateAsync: vi.fn(), isPending: false }),
  useScheduleUnpublish: vi.fn().mockReturnValue({ mutateAsync: vi.fn(), isPending: false }),
  useCancelSchedule: vi.fn().mockReturnValue({ mutateAsync: vi.fn(), isPending: false }),
}))

vi.mock('./field-renderer', () => ({
  FieldRenderer: ({ field }: { field: { name: string } }) => (
    <input data-testid={`field-${field.name}`} readOnly value='' />
  ),
}))

vi.mock('./locale-switcher', () => ({
  LocaleSwitcher: () => <div data-testid='locale-switcher' />,
}))

const mockCollection = {
  id: 'col-1',
  name: 'Articles',
  slug: 'articles',
  singleton: false,
  defaultLocale: 'en',
  supportedLocales: ['en'],
  fields: [{ name: 'title', type: 'text', required: true, localizable: false }],
}

const PREVIEW_ORIGIN = 'http://localhost:3000'
const EDGECMS_PREVIEW_READY_TYPE = 'EDGECMS_PREVIEW_READY'

function dispatchReady(options: { origin: string; source: unknown }) {
  const event = new MessageEvent('message', {
    data: { type: EDGECMS_PREVIEW_READY_TYPE },
    origin: options.origin,
  })
  Object.defineProperty(event, 'source', { value: options.source })
  window.dispatchEvent(event)
}

describe('EntryForm preview postMessage security', () => {
  let queryClient: QueryClient

  beforeEach(() => {
    cleanup()
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ token: 'mock-token' }),
    }) as unknown as typeof globalThis.fetch
  })

  async function renderForm() {
    const { EntryForm } = await import(`./entry-form?bypass=${Date.now()}`)
    return render(
      <QueryClientProvider client={queryClient}>
        <EntryForm collection={mockCollection} mode='create' />
      </QueryClientProvider>
    )
  }

  async function openPreviewWithMockedWindow() {
    await renderForm()
    fireEvent.click(screen.getByTestId('live-preview-toggle'))
    await waitFor(() => {
      expect(screen.getByText('Token Signed')).toBeDefined()
    })
    const iframe = screen.getByTestId('live-preview-iframe') as HTMLIFrameElement
    const postMessageMock = vi.fn()
    Object.defineProperty(iframe, 'contentWindow', {
      value: { postMessage: postMessageMock },
      writable: true,
    })
    return { iframe, postMessageMock }
  }

  it('pins postMessage targetOrigin to the preview URL origin (never *)', async () => {
    const { iframe, postMessageMock } = await openPreviewWithMockedWindow()
    await act(async () => {
      fireEvent.load(iframe)
    })
    await waitFor(() => {
      expect(postMessageMock).toHaveBeenCalled()
    })
    for (const call of postMessageMock.mock.calls) {
      expect(call[1]).toBe(PREVIEW_ORIGIN)
      expect(call[1]).not.toBe('*')
    }
  })

  it('rejects EDGECMS_PREVIEW_READY from a wrong origin', async () => {
    const { iframe, postMessageMock } = await openPreviewWithMockedWindow()
    postMessageMock.mockClear()

    await act(async () => {
      dispatchReady({ origin: 'http://evil.com', source: iframe.contentWindow })
    })

    expect(postMessageMock).not.toHaveBeenCalled()
    expect(screen.queryByText('Streaming Real-Time')).toBeNull()
    expect(screen.getByText('Bridge Active')).toBeDefined()
  })

  it('rejects EDGECMS_PREVIEW_READY with matching origin but wrong/missing source window', async () => {
    const { postMessageMock } = await openPreviewWithMockedWindow()
    postMessageMock.mockClear()

    await act(async () => {
      dispatchReady({ origin: PREVIEW_ORIGIN, source: null })
      dispatchReady({ origin: PREVIEW_ORIGIN, source: { postMessage: vi.fn() } })
    })

    expect(postMessageMock).not.toHaveBeenCalled()
    expect(screen.queryByText('Streaming Real-Time')).toBeNull()
  })

  it('accepts EDGECMS_PREVIEW_READY only from pinned origin AND the embedded iframe window', async () => {
    const { iframe, postMessageMock } = await openPreviewWithMockedWindow()
    postMessageMock.mockClear()

    await act(async () => {
      dispatchReady({ origin: PREVIEW_ORIGIN, source: iframe.contentWindow })
    })

    await waitFor(() => {
      expect(postMessageMock).toHaveBeenCalled()
      expect(screen.getByText('Streaming Real-Time')).toBeDefined()
    })
    expect(postMessageMock.mock.calls[0]![1]).toBe(PREVIEW_ORIGIN)
  })

  it('does not stream or load the iframe for non-http(s) preview target URLs', async () => {
    const { iframe, postMessageMock } = await openPreviewWithMockedWindow()
    postMessageMock.mockClear()

    const urlInput = document.getElementById('preview-target-url') as HTMLInputElement
    await act(async () => {
      fireEvent.change(urlInput, { target: { value: 'javascript:alert(1)' } })
    })

    // React omits the attribute for an empty src; either way no URL is loaded.
    expect(iframe.getAttribute('src') ?? '').toBe('')

    await act(async () => {
      fireEvent.load(iframe)
      dispatchReady({ origin: PREVIEW_ORIGIN, source: iframe.contentWindow })
    })

    expect(postMessageMock).not.toHaveBeenCalled()
  })

  it('getPreviewTargetOrigin validates http(s) only', async () => {
    const { getPreviewTargetOrigin } = await import(`./entry-form?bypass=${Date.now()}`)
    expect(getPreviewTargetOrigin('http://localhost:3000/preview')).toBe(PREVIEW_ORIGIN)
    expect(getPreviewTargetOrigin('https://preview.example.com/x')).toBe('https://preview.example.com')
    expect(getPreviewTargetOrigin('javascript:alert(1)')).toBeNull()
    expect(getPreviewTargetOrigin('data:text/html,hi')).toBeNull()
    expect(getPreviewTargetOrigin('ftp://example.com')).toBeNull()
    expect(getPreviewTargetOrigin('')).toBeNull()
  })
})