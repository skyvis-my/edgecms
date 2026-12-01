/**
 * `schedulerSyncRequired` survives the trip to the client, and the entries hooks
 * must hand it to the UI instead of collapsing it into `Entry`.
 *
 * Transport reality (verified, not assumed):
 * - POST /api/admin/commands answers `{ success: true, data: CommandResult }` with
 *   NO Elysia `response:` schema on the route, and the handler data is spread with
 *   the flag (apps/api/src/commands/handlers/publishing-handlers.ts:94,178;
 *   entry-handlers.ts:200; entries.controller.ts:243-244,279-280). So the key IS in
 *   the JSON body.
 * - But packages/schemas/src/commands.ts:216 types that payload as
 *   `Type.Record(Type.String(), Type.Unknown())`, so through the typed client the
 *   flag is an untyped `data.schedulerSyncRequired`, invisible to autocomplete.
 *
 * These tests therefore exercise the real deserialization path
 * (CommandResult.data -> hook return value) rather than a hand-written shape.
 */
import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'

const mutateAsync = vi.fn()

vi.mock('@/lib/eden-client', () => ({
  edenGet: vi.fn(),
  edenPost: vi.fn(),
  edenPut: vi.fn(),
  edenDelete: vi.fn(),
  edenPostForTenant: vi.fn(),
  edenPostMultipart: vi.fn(),
}))

vi.mock('@/features/commands/use-execute-command', () => ({
  useExecuteCommand: () => ({ mutateAsync }),
  useDryRunCommand: () => ({ mutateAsync: vi.fn() }),
}))

const importEntriesApi = () => import('./entries-api?schedulerFlag=1')

function createWrapper() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  return { wrapper, queryClient }
}

const draftRow = {
  id: 'e1',
  collectionId: 'c1',
  slug: 'article',
  status: 'draft',
  version: 1,
  data: {},
  createdAt: '2026-01-10T00:00:00.000Z',
  updatedAt: '2026-01-10T00:00:00.000Z',
}

describe('entries api surfaces schedulerSyncRequired', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('reports an unconfirmed unpublish cancellation as a degraded result', async () => {
    const { useUnpublishEntry } = await importEntriesApi()
    mutateAsync.mockResolvedValueOnce({
      status: 'success',
      data: { ...draftRow, schedulerSyncRequired: true },
    })

    const { wrapper } = createWrapper()
    const hook = renderHook(() => useUnpublishEntry(), { wrapper })
    const result = await hook.result.current.mutateAsync('e1')

    expect(result.schedulerSyncRequired).toBe(true)
    expect(result.entry).toMatchObject({ id: 'e1', status: 'draft' })
    // The degradation marker is a control signal, not entry content: it must not
    // be written into the cached entry.
    expect(result.entry).not.toHaveProperty('schedulerSyncRequired')
  })

  it('reports an unconfirmed publish cancellation as a degraded result', async () => {
    const { usePublishEntry } = await importEntriesApi()
    mutateAsync.mockResolvedValueOnce({
      status: 'success',
      data: { ...draftRow, status: 'published', schedulerSyncRequired: true },
    })

    const { wrapper } = createWrapper()
    const hook = renderHook(() => usePublishEntry(), { wrapper })
    const result = await hook.result.current.mutateAsync('e1')

    expect(result.schedulerSyncRequired).toBe(true)
    expect(result.entry).toMatchObject({ id: 'e1', status: 'published' })
  })

  it('reports a confirmed cancellation as a plain success', async () => {
    const { useUnpublishEntry } = await importEntriesApi()
    mutateAsync.mockResolvedValueOnce({ status: 'success', data: { ...draftRow } })

    const { wrapper } = createWrapper()
    const hook = renderHook(() => useUnpublishEntry(), { wrapper })
    const result = await hook.result.current.mutateAsync('e1')

    expect(result.schedulerSyncRequired).toBe(false)
    expect(result.entry).toMatchObject({ id: 'e1' })
  })

  it('tolerates a missing or non-object command payload without inventing a success', async () => {
    const { useUnpublishEntry } = await importEntriesApi()
    mutateAsync.mockResolvedValueOnce({ status: 'success' })

    const { wrapper } = createWrapper()
    const hook = renderHook(() => useUnpublishEntry(), { wrapper })
    const result = await hook.result.current.mutateAsync('e1')

    expect(result).toEqual({ entry: undefined, schedulerSyncRequired: false })
  })

  it('still invalidates the entry detail on a degraded (flagged) unpublish', async () => {
    const { entriesKeys, useUnpublishEntry } = await importEntriesApi()
    mutateAsync.mockResolvedValueOnce({
      status: 'success',
      data: { ...draftRow, schedulerSyncRequired: true },
    })
    const { wrapper, queryClient } = createWrapper()
    const detailKey = entriesKeys.detail('e1')
    queryClient.setQueryData(detailKey, draftRow)

    const hook = renderHook(() => useUnpublishEntry(), { wrapper })
    await hook.result.current.mutateAsync('e1')

    await waitFor(() => expect(queryClient.getQueryState(detailKey)?.isInvalidated).toBe(true))
  })
})
