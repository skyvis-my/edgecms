import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { toast } from 'sonner'

const mockMutateAsync = vi.fn()
let mockIsPending = false

vi.mock('@/features/tenants/api', () => ({
  // R33 P2 (#13): dialog now calls the real /admin/invites endpoint hook.
  useCreateSignupInvite: () => ({
    mutateAsync: mockMutateAsync,
    isPending: mockIsPending,
  }),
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
      <option value='editor'>Editor</option>
    </select>
  ),
}))

vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}))

import { UsersInviteDialog } from './users-invite-dialog'

describe('UsersInviteDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockIsPending = false
    // R35 P2-9: happy-dom clipboard.writeText rejects — stub success here;
    // the dedicated failure test overrides it with a rejection.
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    })
  })

  it('renders dialog elements when open is true', () => {
    render(
      <UsersInviteDialog
        open={true}
        onOpenChange={() => {}}
        tenantSlug='demo-tenant'
      />
    )

    expect(screen.getByText('Invite User')).toBeDefined()
    expect(screen.getByPlaceholderText('eg: john.doe@gmail.com')).toBeDefined()
    expect(screen.getByText('Cancel')).toBeDefined()
    expect(screen.getByRole('button', { name: /Invite/i })).toBeDefined()
  })

  it('displays error if submitted without tenant slug', async () => {
    render(
      <UsersInviteDialog
        open={true}
        onOpenChange={() => {}}
      />
    )

    const emailInput = screen.getByPlaceholderText('eg: john.doe@gmail.com')
    fireEvent.change(emailInput, { target: { value: 'user@example.com' } })

    const roleSelect = screen.getByTestId('select-role')
    fireEvent.change(roleSelect, { target: { value: 'admin' } })

    const form = document.querySelector('form')!
    fireEvent.submit(form)

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('Invites are only available in tenant context')
    })
    expect(mockMutateAsync).not.toHaveBeenCalled()
  })

  it('submits form successfully and closes dialog', async () => {
    mockMutateAsync.mockResolvedValue({})
    const onOpenChange = vi.fn()

    render(
      <UsersInviteDialog
        open={true}
        onOpenChange={onOpenChange}
        tenantSlug='acme'
        roleOptions={[{ label: 'Admin', value: 'admin' }]}
      />
    )

    const emailInput = screen.getByPlaceholderText('eg: john.doe@gmail.com')
    fireEvent.change(emailInput, { target: { value: 'test@example.com' } })

    const roleSelect = screen.getByTestId('select-role')
    fireEvent.change(roleSelect, { target: { value: 'admin' } })

    const descInput = screen.getByPlaceholderText(/Add a personal note/i)
    fireEvent.change(descInput, { target: { value: 'Welcome to team' } })

    const form = document.querySelector('form')!
    fireEvent.submit(form)

    await waitFor(() => {
      expect(mockMutateAsync).toHaveBeenCalledWith({
        email: 'test@example.com',
        tenantSlug: 'acme',
        tenantRole: 'admin',
      })
      // mockResolvedValue({}) has no `emailed` flag → created-copy toast.
      expect(toast.success).toHaveBeenCalledWith(
        'Invite created for test@example.com — sign-up path copied'
      )
      expect(onOpenChange).toHaveBeenCalledWith(false)
    })
  })

  it('keeps dialog open and shows the sign-up path when clipboard copy fails', async () => {
    mockMutateAsync.mockResolvedValue({ emailed: false, signUpPath: '/sign-up?invite=tok9' })
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
    })
    const onOpenChange = vi.fn()
    render(
      <UsersInviteDialog
        open={true}
        onOpenChange={onOpenChange}
        tenantSlug='acme'
        roleOptions={[{ label: 'Admin', value: 'admin' }]}
      />
    )
    fireEvent.change(screen.getByPlaceholderText('eg: john.doe@gmail.com'), {
      target: { value: 'test@example.com' },
    })
    fireEvent.change(screen.getByTestId('select-role'), { target: { value: 'admin' } })
    fireEvent.submit(document.querySelector('form')!)
    await waitFor(() => {
      expect(screen.getByText('/sign-up?invite=tok9')).toBeDefined()
    })
    expect(onOpenChange).not.toHaveBeenCalledWith(false)
  })

  it('handles submission error gracefully and displays error toast', async () => {
    mockMutateAsync.mockRejectedValue(new Error('Network error'))
    const onOpenChange = vi.fn()

    render(
      <UsersInviteDialog
        open={true}
        onOpenChange={onOpenChange}
        tenantSlug='acme'
      />
    )

    const emailInput = screen.getByPlaceholderText('eg: john.doe@gmail.com')
    fireEvent.change(emailInput, { target: { value: 'err@example.com' } })

    const roleSelect = screen.getByTestId('select-role')
    fireEvent.change(roleSelect, { target: { value: 'editor' } })

    const form = document.querySelector('form')!
    fireEvent.submit(form)

    await waitFor(() => {
      // R33 P2 (#13): server refusal message surfaced verbatim.
      expect(toast.error).toHaveBeenCalledWith('Network error')
    })
  })

  it('calls onOpenChange when cancel button is clicked', () => {
    const onOpenChange = vi.fn()
    render(
      <UsersInviteDialog
        open={true}
        onOpenChange={onOpenChange}
        tenantSlug='acme'
      />
    )

    const cancelBtn = screen.getByText('Cancel')
    fireEvent.click(cancelBtn)
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})
