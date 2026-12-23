import '../../../../test-utils/setup'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Table } from '@tanstack/react-table'
import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { Entry } from '../api/entries-api'
import { EntriesBulkActions } from './entries-bulk-actions'

const toastSuccess = vi.fn()
const toastError = vi.fn()
const publishMutateAsync = vi.fn(async () => undefined)
const unpublishMutateAsync = vi.fn(async () => undefined)

vi.mock('@/components/data-table', () => ({
  DataTableBulkActions: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

vi.mock('../api/entries-api', () => ({
  usePublishEntry: vi.fn().mockImplementation(() => ({
    mutateAsync: publishMutateAsync,
    isPending: false,
  })),
  useUnpublishEntry: vi.fn().mockImplementation(() => ({
    mutateAsync: unpublishMutateAsync,
    isPending: false,
  })),
}))

vi.mock('sonner', () => ({
  toast: {
    loading: vi.fn(() => 'toast-id'),
    success: toastSuccess,
    error: toastError,
    warning: vi.fn(),
  },
}))

function entry(id: string, status: Entry['status']): Entry {
  return {
    id,
    collectionId: 'col-1',
    slug: id,
    status,
    version: 1,
    data: {},
    createdAt: '',
    updatedAt: '',
  } as Entry
}

function fakeTable(entries: Entry[]) {
  return {
    getFilteredSelectedRowModel: () => ({ rows: entries.map((original) => ({ original })) }),
    resetRowSelection: vi.fn(),
  } as unknown as Table<Entry>
}

function renderActions(entries: Entry[]) {
  const table = fakeTable(entries)
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={queryClient}>
      <EntriesBulkActions table={table} />
    </QueryClientProvider>
  )
  return table
}

// R40 PE-42: one invalid transition (archived -> published) must not abort
// the batch; eligible entries are attempted and failures reported by slug.
describe('EntriesBulkActions bulk publish (R40 PE-42)', () => {
  beforeEach(() => {
    cleanup()
    publishMutateAsync.mockClear()
    unpublishMutateAsync.mockClear()
    toastSuccess.mockClear()
    toastError.mockClear()
  })

  it('publishes draft/scheduled entries and reports the archived one as failed', async () => {
    const table = renderActions([
      entry('a-post', 'draft'),
      entry('old-post', 'archived'),
      entry('next-post', 'scheduled'),
    ])

    fireEvent.click(screen.getByRole('button', { name: /Publish/ }))

    await waitFor(() => expect(publishMutateAsync).toHaveBeenCalledTimes(2))
    const publishedIds = publishMutateAsync.mock.calls.map((c) => (c[0] as { id: string }).id)
    expect(publishedIds).toEqual(['a-post', 'next-post'])
    expect(toastError).toHaveBeenCalledWith(
      expect.stringContaining('old-post'),
      expect.anything()
    )
    expect(table.resetRowSelection).not.toHaveBeenCalled()
  })

  it('clears selection when every entry publishes', async () => {
    const table = renderActions([entry('a-post', 'draft'), entry('b-post', 'scheduled')])

    fireEvent.click(screen.getByRole('button', { name: /Publish/ }))

    await waitFor(() => expect(publishMutateAsync).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(table.resetRowSelection).toHaveBeenCalled())
    expect(toastSuccess).toHaveBeenCalledWith(
      expect.stringContaining('Published 2 entries'),
      expect.anything()
    )
  })

  it('continues past a per-entry server failure', async () => {
    publishMutateAsync.mockRejectedValueOnce(new Error('conflict'))
    const table = renderActions([entry('a-post', 'draft'), entry('b-post', 'draft')])

    fireEvent.click(screen.getByRole('button', { name: /Publish/ }))

    await waitFor(() => expect(publishMutateAsync).toHaveBeenCalledTimes(2))
    expect(toastError).toHaveBeenCalledWith(
      expect.stringContaining('a-post'),
      expect.anything()
    )
    expect(table.resetRowSelection).not.toHaveBeenCalled()
  })
})
