import '../../../../../test-utils/setup'
import { describe, expect, it, vi, beforeEach } from 'bun:test'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const mockNavigate = vi.fn()
const mockAuthClient: Record<string, unknown> = {}

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mockNavigate,
}))

vi.mock('@/lib/auth-client', () => ({
  authClient: mockAuthClient,
}))

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}))

async function loadForm() {
  return import(`./forgot-password-form?bypass=${Date.now()}`)
}

async function submitEmail(email: string) {
  const user = userEvent.setup()
  if (email) await user.type(screen.getByLabelText('Email'), email)
  await user.click(screen.getByRole('button', { name: 'Continue' }))
}

describe('ForgotPasswordForm', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    delete mockAuthClient.forgetPassword
    delete mockAuthClient.forgotPassword
  })

  it('renders email field and Continue button', async () => {
    const { ForgotPasswordForm } = await loadForm()
    render(<ForgotPasswordForm />)
    expect(screen.getByLabelText('Email')).toBeDefined()
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDefined()
  })

  it('shows validation errors for empty and invalid email without calling the client', async () => {
    const { ForgotPasswordForm } = await loadForm()
    const { toast } = await import('sonner')
    const mockForget = vi.fn()
    mockAuthClient.forgetPassword = mockForget
    render(<ForgotPasswordForm />)

    await submitEmail('')
    await waitFor(() => {
      expect(screen.getByText('Please enter your email')).toBeDefined()
    })

    await submitEmail('not-an-email')
    await waitFor(() => {
      expect(screen.getByText('Invalid email address')).toBeDefined()
    })
    expect(mockForget).not.toHaveBeenCalled()
  })

  it('requests a reset link with same-origin callback and navigates to sign-in', async () => {
    const { ForgotPasswordForm } = await loadForm()
    const { toast } = await import('sonner')
    const mockForget = vi.fn().mockResolvedValue({ error: null })
    mockAuthClient.forgetPassword = mockForget
    render(<ForgotPasswordForm />)

    await submitEmail('user@example.com')

    await waitFor(() => {
      expect(mockForget).toHaveBeenCalledWith({
        email: 'user@example.com',
        redirectTo: `${window.location.origin}/otp`,
        callbackURL: `${window.location.origin}/otp`,
      })
      expect(toast.success).toHaveBeenCalledWith(
        'If an account exists for that email, a reset link has been sent.'
      )
      expect(mockNavigate).toHaveBeenCalledWith({ to: '/sign-in' })
    })
  })

  it('supports the forgotPassword spelling fallback', async () => {
    const { ForgotPasswordForm } = await loadForm()
    const { toast } = await import('sonner')
    const mockForgot = vi.fn().mockResolvedValue({ error: null })
    mockAuthClient.forgotPassword = mockForgot
    render(<ForgotPasswordForm />)

    await submitEmail('user@example.com')

    await waitFor(() => {
      expect(mockForgot).toHaveBeenCalled()
    })
  })

  it('surfaces client errors and does not navigate', async () => {
    const { ForgotPasswordForm } = await loadForm()
    const { toast } = await import('sonner')
    mockAuthClient.forgetPassword = vi
      .fn()
      .mockResolvedValue({ error: { message: 'Too many requests' } })
    render(<ForgotPasswordForm />)

    await submitEmail('user@example.com')

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('Too many requests')
    })
    expect(mockNavigate).not.toHaveBeenCalled()
  })

  it('reports when password reset is not configured', async () => {
    const { ForgotPasswordForm } = await loadForm()
    const { toast } = await import('sonner')
    render(<ForgotPasswordForm />)
    await submitEmail('user@example.com')
    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith(
        'Password reset is not configured. Contact your administrator.'
      )
    })
    expect(mockNavigate).not.toHaveBeenCalled()
  })
})