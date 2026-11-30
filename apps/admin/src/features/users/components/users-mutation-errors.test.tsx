import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { toast } from 'sonner'

const mockUpdateMutateAsync = vi.fn()
const mockRemoveMutateAsync = vi.fn()

vi.mock('@/features/tenants/api', () => ({
  useUpdateTenantUserRole: () => ({ mutateAsync: mockUpdateMutateAsync, isPending: false }),
  useRemoveTenantUser: () => ({ mutateAsync: mockRemoveMutateAsync, isPending: false }),
}))

vi.mock('@/components/select-dropdown', () => ({
  SelectDropdown: ({
    value,
    defaultValue,
    onValueChange,
  }: {
    value?: string
    defaultValue?: string
    onValueChange?: (val: string) => void
  }) => (
    <select
      data-testid='select-role'
      value={value ?? defaultValue ?? ''}
      onChange={(e) => onValueChange?.(e.target.value)}
    >
      <option value=''>Select a role</option>
      <option value='admin'>Admin</option>
    </select>
  ),
}))

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), promise: vi.fn() },
}))

import { ApiClientError } from '@/lib/api-error'
import { UsersActionDialog } from './users-action-dialog'
import { UsersDeleteDialog } from './users-delete-dialog'

const row = {
  id: 'u-1',
  username: 'ada',
  name: 'Ada',
  email: 'ada@example.com',
  role: 'admin',
  status: 'active',
  createdAt: new Date('2026-01-15T10:00:00.000Z'),
} as never

describe('users mutation failures are surfaced', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('tells the user when a role update fails and keeps the dialog open', async () => {
    const onOpenChange = vi.fn()
    const serverReason = 'You are not allowed to change this member role.'
    mockUpdateMutateAsync.mockRejectedValue(new ApiClientError({ status: 403, message: serverReason }))

    render(
      <UsersActionDialog open onOpenChange={onOpenChange} currentRow={row} tenantSlug='acme' />
    )

    fireEvent.submit(document.querySelector('form')!)

    await waitFor(() => expect(mockUpdateMutateAsync).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalled()
    // Failure must not look like success: no success toast, dialog stays open.
    expect(toast.success).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalledWith(false)
  })

  it('tells the user when a removal fails instead of closing silently', async () => {
    const onOpenChange = vi.fn()
    mockRemoveMutateAsync.mockRejectedValue(new Error('network down'))

    render(<UsersDeleteDialog open onOpenChange={onOpenChange} currentRow={row} tenantSlug='acme' />)

    fireEvent.change(screen.getByPlaceholderText('Enter username to confirm deletion.'), {
      target: { value: 'ada' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))

    await waitFor(() => expect(mockRemoveMutateAsync).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalledWith(false)
  })
})
