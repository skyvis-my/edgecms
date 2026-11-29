import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, renderHook, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'

const mockEdenGet = vi.fn()

vi.mock('@/lib/eden-client', () => ({
  edenGet: mockEdenGet,
}))

import { useUsers, usersKeys } from './api'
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

function createWrapper(queryClient: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  }
}

describe('users feature tenant scoping (backend-filtered)', () => {
  let queryClient: QueryClient

  beforeEach(() => {
    vi.clearAllMocks()
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    mockEdenGet.mockResolvedValue(backendUsers)
  })

  it('requests the explicit tenant scope from the backend', async () => {
    const { result } = renderHook(() => useUsers('acme'), {
      wrapper: createWrapper(queryClient),
    })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(mockEdenGet).toHaveBeenCalledWith('/admin/users?tenant=acme')
  })

  it('returns backend data verbatim without client-side filtering', async () => {
    const { result } = renderHook(() => useUsers('acme'), {
      wrapper: createWrapper(queryClient),
    })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    const users = result.current.data ?? []
    expect(users.map((u: User) => u.id)).toEqual(['u-1', 'u-2'])
    expect(users.map((u: User) => u.email)).toEqual(['ada@acme.test', 'grace@acme.test'])
    expect(users.map((u: User) => u.role)).toEqual(['admin', 'viewer'])
  })

  it('caches data under the tenant-scoped query key only', async () => {
    const { result } = renderHook(() => useUsers('acme'), {
      wrapper: createWrapper(queryClient),
    })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(queryClient.getQueryData(usersKeys.byTenant('acme'))).toBeDefined()
    expect(queryClient.getQueryData(usersKeys.byTenant('beta'))).toBeUndefined()
    expect(queryClient.getQueryData(usersKeys.byTenant(undefined))).toBeUndefined()
    expect(usersKeys.byTenant('acme')).not.toEqual(usersKeys.byTenant('beta'))
    expect(usersKeys.byTenant('acme')).not.toEqual(usersKeys.byTenant(undefined))
  })

  it('omits the tenant suffix for the global (super-admin) scope', async () => {
    const { result } = renderHook(() => useUsers(undefined), {
      wrapper: createWrapper(queryClient),
    })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(mockEdenGet).toHaveBeenCalledWith('/admin/users')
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
})