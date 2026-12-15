import '../../../../test-utils/setup'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'

// Keep the @edgecms/client mock shape identical to
// entry-form.preview-security.test.tsx: bun shares mocked module records across
// files in one process, and the preview bridge must be the real implementation.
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

const TENANT_ORIGIN = 'http://localhost:3000'
const TENANT_TARGET_URL = `${TENANT_ORIGIN}/preview`
const EVIL_ORIGIN = 'http://evil.example.com'
const FILE_TOKEN = `entry-form-preview-origin-${process.pid}-${Math.random().toString(36).slice(2)}`

let moduleSeq = 0
function freshEntryFormModule(): Promise<typeof import('./entry-form')> {
  moduleSeq += 1
  return import(`./entry-form?cb=${FILE_TOKEN}-${moduleSeq}`)
}

async function settle(pendingMs = 20, rounds = 3): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, pendingMs))
    })
  }
}

describe('EntryForm preview target is bound to the tenant and to its mint', () => {
  const originalFetch = globalThis.fetch
  let queryClient: QueryClient
  let tokenMintCalls: string[]

  beforeEach(() => {
    cleanup()
    tokenMintCalls = []
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/public/preview-token')) {
        tokenMintCalls.push(url)
        return {
          ok: true,
          status: 200,
          json: async () => ({ token: 'mock-token-1' }),
          // The mint goes through the shared eden client, which parses via text().
          text: async () => JSON.stringify({ token: 'mock-token-1' }),
        }
      }
      if (url.includes('/admin/tenants/')) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              success: true,
              data: { targetUrl: TENANT_TARGET_URL, corsOrigin: TENANT_ORIGIN },
            }),
        }
      }
      return {
        ok: true,
        status: 200,
        // Shared-client CSRF prefetch reads json(); other reads use text().
        json: async () => ({ success: true, data: { csrfToken: 'mock-csrf' } }),
        text: async () => JSON.stringify({ success: true, data: { csrfToken: 'mock-csrf' } }),
      }
    }) as unknown as typeof globalThis.fetch
  })

  afterEach(() => {
    cleanup()
    queryClient.clear()
  })

  afterAll(() => {
    globalThis.fetch = originalFetch
  })

  async function openPreview() {
    const { EntryForm } = await freshEntryFormModule()
    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <EntryForm collection={mockCollection} mode='create' />
      </QueryClientProvider>
    )
    const root = within(container)
    fireEvent.click(root.getByTestId('live-preview-toggle'))
    await waitFor(() => {
      expect(root.getByText('Token Signed')).toBeDefined()
    })
    // Let the tenant-origin query settle before the case starts editing target.
    await settle()
    const iframe = root.getByTestId('live-preview-iframe') as HTMLIFrameElement
    const postMessageMock = vi.fn()
    Object.defineProperty(iframe, 'contentWindow', {
      value: { postMessage: postMessageMock },
      writable: true,
    })
    await settle()
    postMessageMock.mockClear()
    const urlInput = container.querySelector('#preview-target-url') as HTMLInputElement
    return { root, iframe, postMessageMock, urlInput }
  }

  it('clears the minted token when the target origin is edited after the mint', async () => {
    const { root, urlInput, postMessageMock } = await openPreview()

    await act(async () => {
      fireEvent.change(urlInput, { target: { value: `${EVIL_ORIGIN}/preview` } })
    })
    await settle()

    // Token must be gone: the binding is stale for any other target.
    expect(root.queryByText('Token Signed')).toBeNull()
    for (const call of postMessageMock.mock.calls) {
      expect(call[1]).not.toBe(EVIL_ORIGIN)
    }
    expect(postMessageMock).not.toHaveBeenCalled()
  })

  it('never delivers draft updates to an origin that is not the tenant own', async () => {
    const { root, urlInput, iframe, postMessageMock } = await openPreview()

    await act(async () => {
      fireEvent.change(urlInput, { target: { value: `${EVIL_ORIGIN}/preview` } })
    })
    // Re-mint against the edited target, then try to stream.
    await act(async () => {
      fireEvent.click(root.getByText('Get Token'))
    })
    await settle()
    await act(async () => {
      fireEvent.load(iframe)
    })
    await settle()

    expect(postMessageMock.mock.calls.map((call) => call[1])).not.toContain(EVIL_ORIGIN)
    expect(iframe.getAttribute('src') ?? '').not.toContain(EVIL_ORIGIN)
  })

  it('refuses to mint a preview token for a foreign origin', async () => {
    const { root, urlInput } = await openPreview()
    tokenMintCalls.length = 0

    await act(async () => {
      fireEvent.change(urlInput, { target: { value: `${EVIL_ORIGIN}/preview` } })
    })
    await act(async () => {
      fireEvent.click(root.getByText('Get Token'))
    })
    await settle()

    expect(tokenMintCalls.length).toBe(0)
  })

  it('keeps streaming to the tenant own origin', async () => {
    const { iframe, postMessageMock, urlInput } = await openPreview()

    await act(async () => {
      fireEvent.change(urlInput, { target: { value: `${TENANT_ORIGIN}/other-path` } })
    })
    await settle()
    await act(async () => {
      fireEvent.load(iframe)
    })
    await settle()

    const origins = postMessageMock.mock.calls.map((call) => call[1])
    expect(origins).toContain(TENANT_ORIGIN)
    expect(origins).not.toContain(EVIL_ORIGIN)
  })
})
