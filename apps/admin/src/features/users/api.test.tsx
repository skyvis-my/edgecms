import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, renderHook, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'

const mockEdenGet = vi.fn()

vi.mock('@/lib/eden-client', () => ({
  edenGet: mockEdenGet,
}))

// The page header pulls in session/router-dependent chrome; this suite is
// about the list, pagination and error surfaces.
vi.mock('@/components/layout/auth-page-header', () => ({
  AuthPageHeader: () => null,
}))

import { ApiClientError } from '@/lib/api-error'
import { useUsers, usersKeys } from './api'
import { UsersPage } from './index'
import { UsersProvider } from './components/users-provider'
import { UsersTable } from './components/users-table'
import { roles } from './data/data'
import { userListSchema, type User } from './data/schema'

// Two members as returned by the tenant-scoped backend endpoint. The client
// must render them verbatim: tenant isolation is enforced server-side, so no
// client-side filtering compensation may drop or reorder rows.
const backendUsers = [
  {
    id: 'u-1',
    firstName: 'Ada',
    lastName: 'Lovelace',
    username: 'ada',
    email: 'ada@acme.test',
    phoneNumber: '',
    status: 'active',
    role: 'admin',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  },
  {
    id: 'u-2',
    firstName: 'Grace',
    lastName: 'Hopper',
    username: 'grace',
    email: 'grace@acme.test',
    phoneNumber: '',
    status: 'invited',
    role: 'viewer',
    createdAt: '2026-01-03T00:00:00.000Z',
    updatedAt: '2026-01-04T00:00:00.000Z',
  },
]

/**
 * Fixture restatement (justification, per lane rule 4):
 * `apps/api/src/users/users.controller.ts:111-115` returns an envelope with two
 * non-`success` keys, so `apps/admin/src/lib/eden-client.ts:217-226` unwraps it
 * to `{ data, pagination }` — never a bare array. The previous
 * `mockResolvedValue(backendUsers)` fixture did not match either caller site
 * (`features/users/api.ts:31` and the controller), which is exactly the
 * contract this suite now pins. Both caller sites were checked:
 * - producer: apps/api/src/users/users.controller.ts GET /
 * - consumer: apps/admin/src/features/users/api.ts useUsers queryFn
 */
function serverPage(
  data: unknown[] = backendUsers,
  pagination = { page: 1, perPage: 100, total: data.length, hasMore: false }
) {
  return { data, pagination }
}

function createWrapper(queryClient: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  }
}

function member(index: number) {
  return {
    id: `u-${index}`,
    firstName: `Member${index}`,
    lastName: 'X',
    username: `member${index}`,
    email: `member${index}@acme.test`,
    phoneNumber: '',
    status: 'active',
    role: 'viewer',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  }
}

describe('users feature tenant scoping (backend-filtered)', () => {
  let queryClient: QueryClient

  beforeEach(() => {
    vi.clearAllMocks()
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    mockEdenGet.mockResolvedValue(serverPage())
  })

  it('requests the explicit tenant scope from the backend', async () => {
    const { result } = renderHook(() => useUsers('acme'), {
      wrapper: createWrapper(queryClient),
    })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(mockEdenGet).toHaveBeenCalledWith('/admin/users?tenant=acme&page=1&perPage=100', expect.objectContaining({ signal: expect.any(AbortSignal) }))
  })

  it('parses the real server envelope instead of discarding it', async () => {
    const { result } = renderHook(() => useUsers('acme'), {
      wrapper: createWrapper(queryClient),
    })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.error).toBeNull()
    expect(result.current.data?.users.map((u: User) => u.id)).toEqual(['u-1', 'u-2'])
  })

  it('requests the page window it is asked for', async () => {
    mockEdenGet.mockResolvedValue(
      serverPage(backendUsers, { page: 3, perPage: 10, total: 137, hasMore: true })
    )
    const { result } = renderHook(() => useUsers('acme', { page: 3, perPage: 10 }), {
      wrapper: createWrapper(queryClient),
    })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(mockEdenGet).toHaveBeenCalledWith('/admin/users?tenant=acme&page=3&perPage=10', expect.objectContaining({ signal: expect.any(AbortSignal) }))
    expect(result.current.data?.pagination).toEqual({
      page: 3,
      perPage: 10,
      total: 137,
      hasMore: true,
    })
  })

  it('returns backend data verbatim without client-side filtering', async () => {
    const { result } = renderHook(() => useUsers('acme'), {
      wrapper: createWrapper(queryClient),
    })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    const users = result.current.data?.users ?? []
    expect(users.map((u: User) => u.id)).toEqual(['u-1', 'u-2'])
    expect(users.map((u: User) => u.email)).toEqual(['ada@acme.test', 'grace@acme.test'])
    expect(users.map((u: User) => u.role)).toEqual(['admin', 'viewer'])
  })

  it('caches each page under the tenant-scoped key only', async () => {
    const { result } = renderHook(() => useUsers('acme'), {
      wrapper: createWrapper(queryClient),
    })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(queryClient.getQueryData(usersKeys.page('acme', 1, 100))).toBeDefined()
    expect(queryClient.getQueryData(usersKeys.page('beta', 1, 100))).toBeUndefined()
    expect(queryClient.getQueryData(usersKeys.page(undefined, 1, 100))).toBeUndefined()
    expect(usersKeys.byTenant('acme')).not.toEqual(usersKeys.byTenant('beta'))
    expect(usersKeys.byTenant('acme')).not.toEqual(usersKeys.byTenant(undefined))
    // features/tenants/api.ts:411 invalidates by the byTenant prefix, so every
    // page key must stay under it.
    expect(usersKeys.page('acme', 2, 10).slice(0, 3)).toEqual(usersKeys.byTenant('acme'))
  })

  it('omits the tenant suffix for the global (super-admin) scope', async () => {
    const { result } = renderHook(() => useUsers(undefined), {
      wrapper: createWrapper(queryClient),
    })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(mockEdenGet).toHaveBeenCalledWith('/admin/users?page=1&perPage=100', expect.objectContaining({ signal: expect.any(AbortSignal) }))
  })

  it('renders every backend-returned user row without filtering', async () => {
    const users = userListSchema.parse(backendUsers)
    render(
      <UsersProvider>
        <UsersTable
          data={users}
          search={{}}
          navigate={vi.fn()}
          roleOptions={roles}
          isLoading={false}
        />
      </UsersProvider>
    )

    expect(await screen.findByText('ada@acme.test')).toBeTruthy()
    expect(await screen.findByText('grace@acme.test')).toBeTruthy()
  })

  it('drives pagination from the server window instead of slicing the fetched page', async () => {
    // Page 2 of a 137-member tenant: the server returned these 10 rows, so the
    // table must show them. Client-side slicing of a 10-row array at
    // pageIndex=1/pageSize=10 renders an empty body (the original defect).
    const pageTwo = Array.from({ length: 10 }, (_, i) => member(i + 11))
    render(
      <UsersProvider>
        <UsersTable
          data={userListSchema.parse(pageTwo)}
          search={{ page: 2, pageSize: 10 }}
          navigate={vi.fn()}
          roleOptions={roles}
          isLoading={false}
          manualPagination
          pageCount={14}
        />
      </UsersProvider>
    )

    expect(await screen.findByText('member11@acme.test')).toBeTruthy()
    expect(await screen.findByText('member20@acme.test')).toBeTruthy()
    expect(screen.queryByText('No users found.')).toBeNull()
    // The pager renders the label twice (container-query responsive variants).
    const labels = await screen.findAllByText(/Page 2 of 14/)
    expect(labels.length).toBeGreaterThan(0)
  })

  it('surfaces a failed users query instead of an empty list', async () => {
    mockEdenGet.mockRejectedValue(
      new ApiClientError({ status: 403, code: 'FORBIDDEN', message: 'Tenant context is required' })
    )

    render(
      <QueryClientProvider client={queryClient}>
        <UsersPage search={{}} navigate={vi.fn()} tenantSlug='acme' />
      </QueryClientProvider>
    )

    expect(await screen.findByText(/could not load users/i)).toBeTruthy()
    expect(screen.queryByText('No users found.')).toBeNull()
  })

  it('renders the empty state only when the server really has no members', async () => {
    mockEdenGet.mockResolvedValue(serverPage([], { page: 1, perPage: 100, total: 0, hasMore: false }))

    render(
      <QueryClientProvider client={queryClient}>
        <UsersPage search={{}} navigate={vi.fn()} tenantSlug='acme' />
      </QueryClientProvider>
    )

    expect(await screen.findByText('No users found.')).toBeTruthy()
    expect(screen.queryByText(/could not load users/i)).toBeNull()
  })
})
