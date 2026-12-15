import '../../../../test-utils/setup'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'

// The preview bridge is re-exported from source, not reimplemented: a hand-copied
// body would guard a mirror while the shipped `preview.ts` regressed. The serializer
// is loaded from source so this test does not depend on a fresh dist build.
// Keep the mock shape identical to entry-preview-panel.security.test.tsx because
// bun:test shares mocked module records across files in one process.
vi.mock('@edgecms/client', async () => {
  const serializer = await import('../../../../../../packages/client/src/serializer')
  const preview = await import('../../../../../../packages/client/src/preview')
  return {
    renderContentToHtml: serializer.renderContentToHtml,
    EDGECMS_PREVIEW_READY_TYPE: preview.EDGECMS_PREVIEW_READY_TYPE,
    EDGECMS_PREVIEW_MESSAGE_TYPE: preview.EDGECMS_PREVIEW_MESSAGE_TYPE,
    sendDraftPreviewUpdate: preview.sendDraftPreviewUpdate,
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

// Per-file unique + monotonic cache-bust token: `${Date.now()}` alone can repeat
// inside one millisecond and hand back the *previous* module instance, so a case
// would silently exercise another case's module state.
const FILE_TOKEN = `entry-form-preview-security-${process.pid}-${Math.random().toString(36).slice(2)}`
let bypassSeq = 0

function freshEntryFormModule(): Promise<typeof import('./entry-form')> {
  bypassSeq += 1
  return import(`./entry-form?cb=${FILE_TOKEN}-${bypassSeq}`)
}

function dispatchReady(options: { origin: string; source: unknown }) {
  const event = new MessageEvent('message', {
    data: { type: EDGECMS_PREVIEW_READY_TYPE },
    origin: options.origin,
  })
  Object.defineProperty(event, 'source', { value: options.source })
  window.dispatchEvent(event)
}

/**
 * Flush timers/microtasks for a bounded window. A negative security assertion must
 * not be evaluated synchronously after a dispatch: a *late* postMessage would make
 * `not.toHaveBeenCalled()` pass vacuously (i.e. a false green on the very thing
 * this file exists to guard).
 */
async function settle(
  pendingMs = 20,
  rounds = 3
): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, pendingMs))
    })
  }
}

/**
 * Assert nothing was posted, but only after the settling window, so a late
 * (still-incorrect) delivery fails the case. `postMessageMock` is the vi.fn()
 * installed as the mocked iframe contentWindow's postMessage.
 */
async function expectNoPostMessage(postMessageMock: unknown): Promise<void> {
  await settle()
  expect(postMessageMock).not.toHaveBeenCalled()
}

describe('EntryForm preview postMessage security', () => {
  let queryClient: QueryClient
  // Captured before the first beforeEach replaces fetch; restored in afterAll so
  // this file cannot leak a mock fetch into later cases or files.
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    cleanup()
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    // The mint now goes through the shared eden client, which reads
    // response.text() (payload parse) and fetches a CSRF envelope first.
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ token: 'mock-token' }),
      text: async () => JSON.stringify({ token: 'mock-token' }),
    }) as unknown as typeof globalThis.fetch
  })

  afterEach(() => {
    // Unmount here, not only in the next beforeEach: sibling files render the same
    // `live-preview-iframe` testid into the shared jsdom document, so leftovers turn
    // test ordering into "multiple elements" failures, and the component keeps its
    // window message listener attached until it unmounts.
    cleanup()
    queryClient.clear()
  })

  afterAll(() => {
    globalThis.fetch = originalFetch
  })

  async function renderForm() {
    const { EntryForm } = await freshEntryFormModule()
    return render(
      <QueryClientProvider client={queryClient}>
        <EntryForm collection={mockCollection} mode='create' />
      </QueryClientProvider>
    )
  }

  async function openPreviewWithMockedWindow() {
    const { container } = await renderForm()
    // Scope every query to this render: a leaked sibling tree must not be able to
    // satisfy (or "multiple elements"-break) an assertion, and must not be the
    // element we drive events against.
    const root = within(container)
    fireEvent.click(root.getByTestId('live-preview-toggle'))
    await waitFor(() => {
      expect(root.getByText('Token Signed')).toBeDefined()
    })
    const iframe = root.getByTestId('live-preview-iframe') as HTMLIFrameElement
    const postMessageMock = vi.fn()
    Object.defineProperty(iframe, 'contentWindow', {
      value: { postMessage: postMessageMock },
      writable: true,
    })
    // Drain first, then reset: signing the token legitimately streams the draft to
    // the still-valid preview origin, and that post races with mockClear() when a
    // case starts observing immediately. Settling here means a negative assertion
    // only ever observes deliveries caused by the events the case dispatches.
    // The drain must outlast the stream's 150ms trailing debounce
    // (PreviewStreamEffect): a shorter window lets that legitimate trailing
    // post land inside the case's own settle window under parallel load.
    await settle(60, 4)
    postMessageMock.mockClear()
    expect(postMessageMock).not.toHaveBeenCalled()
    return { container, root, iframe, postMessageMock }
  }

  it('pins postMessage targetOrigin to the preview URL origin (never *)', async () => {
    const { iframe, postMessageMock } = await openPreviewWithMockedWindow()
    await act(async () => {
      fireEvent.load(iframe)
    })
    await waitFor(() => {
      expect(postMessageMock).toHaveBeenCalled()
    })
    expect(postMessageMock.mock.calls.length).toBeGreaterThan(0)
    for (const call of postMessageMock.mock.calls) {
      expect(call[1]).toBe(PREVIEW_ORIGIN)
      expect(call[1]).not.toBe('*')
    }
  })

  it('rejects EDGECMS_PREVIEW_READY from a wrong origin', async () => {
    const { iframe, postMessageMock, root } = await openPreviewWithMockedWindow()
    postMessageMock.mockClear()

    await act(async () => {
      dispatchReady({ origin: 'http://evil.com', source: iframe.contentWindow })
    })

    await expectNoPostMessage(postMessageMock)
    expect(root.queryByText('Streaming Real-Time')).toBeNull()
    expect(root.getByText('Bridge Active')).toBeDefined()
  })

  it('rejects EDGECMS_PREVIEW_READY with matching origin but wrong/missing source window', async () => {
    const { postMessageMock, root } = await openPreviewWithMockedWindow()
    postMessageMock.mockClear()

    await act(async () => {
      dispatchReady({ origin: PREVIEW_ORIGIN, source: null })
      dispatchReady({ origin: PREVIEW_ORIGIN, source: { postMessage: vi.fn() } })
    })

    await expectNoPostMessage(postMessageMock)
    expect(root.queryByText('Streaming Real-Time')).toBeNull()
  })

  it('accepts EDGECMS_PREVIEW_READY only from pinned origin AND the embedded iframe window', async () => {
    const { iframe, postMessageMock, root } = await openPreviewWithMockedWindow()
    postMessageMock.mockClear()

    await act(async () => {
      dispatchReady({ origin: PREVIEW_ORIGIN, source: iframe.contentWindow })
    })

    await waitFor(() => {
      expect(postMessageMock).toHaveBeenCalled()
      expect(root.getByText('Streaming Real-Time')).toBeDefined()
    })
    expect(postMessageMock.mock.calls[0]![1]).toBe(PREVIEW_ORIGIN)
  })

  it('does not stream or load the iframe for non-http(s) preview target URLs', async () => {
    const { iframe, postMessageMock, container } = await openPreviewWithMockedWindow()
    postMessageMock.mockClear()

    const urlInput = container.querySelector('#preview-target-url') as HTMLInputElement
    expect(urlInput).not.toBeNull()
    await act(async () => {
      fireEvent.change(urlInput, { target: { value: 'javascript:alert(1)' } })
    })

    // React omits the attribute for an empty src; either way no URL is loaded.
    expect(iframe.getAttribute('src') ?? '').toBe('')

    await act(async () => {
      fireEvent.load(iframe)
      dispatchReady({ origin: PREVIEW_ORIGIN, source: iframe.contentWindow })
    })

    await expectNoPostMessage(postMessageMock)
  })

  it('getPreviewTargetOrigin validates http(s) only', async () => {
    const { getPreviewTargetOrigin } = await freshEntryFormModule()
    expect(getPreviewTargetOrigin('http://localhost:3000/preview')).toBe(PREVIEW_ORIGIN)
    expect(getPreviewTargetOrigin('https://preview.example.com/x')).toBe('https://preview.example.com')
    expect(getPreviewTargetOrigin('javascript:alert(1)')).toBeNull()
    expect(getPreviewTargetOrigin('data:text/html,hi')).toBeNull()
    expect(getPreviewTargetOrigin('ftp://example.com')).toBeNull()
    expect(getPreviewTargetOrigin('')).toBeNull()
  })
})
