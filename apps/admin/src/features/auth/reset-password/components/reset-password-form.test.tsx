import '../../../../../test-utils/setup'
import { describe, expect, it, vi, beforeEach } from 'bun:test'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const mockNavigate = vi.fn()
const mockAuthClient: Record<string, unknown> = {}

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mockNavigate,
  Link: ({ to, children, ...rest }: { to: string; children?: React.ReactNode }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}))

vi.mock('@/lib/auth-client', () => ({
  authClient: mockAuthClient,
}))

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}))

async function loadForm() {
  return import(`./reset-password-form`)
}

describe('ResetPasswordForm', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    delete mockAuthClient.resetPassword
  })

  it('shows a recovery affordance when the token is missing', async () => {
    const { ResetPasswordForm } = await loadForm()
    render(<ResetPasswordForm />)
    expect(screen.getByText(/missing its token/i)).toBeDefined()
    expect(screen.getByRole('link', { name: 'Request a new reset link' })).toBeDefined()
  })

  it('resets the password with the link token and navigates to sign-in', async () => {
    const { ResetPasswordForm } = await loadForm()
    const { toast } = await import('sonner')
    const mockReset = vi.fn().mockResolvedValue({ error: null })
    mockAuthClient.resetPassword = mockReset
    render(<ResetPasswordForm token='tok-123' />)

    const user = userEvent.setup()
    await user.type(screen.getByLabelText('New Password'), 'new-secret-1')
    await user.type(screen.getByLabelText('Confirm New Password'), 'new-secret-1')
    await user.click(screen.getByRole('button', { name: 'Reset Password' }))

    await waitFor(() => {
      expect(mockReset).toHaveBeenCalledWith({ newPassword: 'new-secret-1', token: 'tok-123' })
      expect(toast.success).toHaveBeenCalled()
      expect(mockNavigate).toHaveBeenCalledWith({ to: '/sign-in' })
    })
  })

  it('rejects mismatched confirmation without calling the client', async () => {
    const { ResetPasswordForm } = await loadForm()
    const mockReset = vi.fn()
    mockAuthClient.resetPassword = mockReset
    render(<ResetPasswordForm token='tok-123' />)

    const user = userEvent.setup()
    await user.type(screen.getByLabelText('New Password'), 'new-secret-1')
    await user.type(screen.getByLabelText('Confirm New Password'), 'different-1')
    await user.click(screen.getByRole('button', { name: 'Reset Password' }))

    await waitFor(() => {
      expect(screen.getByText('Passwords do not match.')).toBeDefined()
    })
    expect(mockReset).not.toHaveBeenCalled()
  })

  it('surfaces server errors and does not navigate', async () => {
    const { ResetPasswordForm } = await loadForm()
    const { toast } = await import('sonner')
    mockAuthClient.resetPassword = vi
      .fn()
      .mockResolvedValue({ error: { message: 'Token expired' } })
    render(<ResetPasswordForm token='tok-123' />)

    const user = userEvent.setup()
    await user.type(screen.getByLabelText('New Password'), 'new-secret-1')
    await user.type(screen.getByLabelText('Confirm New Password'), 'new-secret-1')
    await user.click(screen.getByRole('button', { name: 'Reset Password' }))

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('Token expired')
    })
    expect(mockNavigate).not.toHaveBeenCalled()
  })
})
