import '../../../../../test-utils/setup'
import { describe, expect, it, vi, beforeEach } from 'bun:test'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}))

// jsdom lacks elementFromPoint, which input-otp calls on focus/selection.
if (typeof document.elementFromPoint !== 'function') {
  document.elementFromPoint = () => null
}

describe('OtpForm', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('renders the OTP input and a disabled Verify button', async () => {
    const { OtpForm } = await import(`./otp-form?bypass=${Date.now()}`)
    render(<OtpForm />)
    expect(screen.getByLabelText('One-Time Password')).toBeDefined()
    expect(screen.getByRole('button', { name: 'Verify' })).toBeDisabled()
  })

  it('shows a validation error when submitted with an incomplete code', async () => {
    const { OtpForm } = await import(`./otp-form?bypass=${Date.now()}`)
    const { toast } = await import('sonner')
    const { container } = render(<OtpForm />)
    const form = container.querySelector('form')
    expect(form).not.toBeNull()
    fireEvent.submit(form!)
    await waitFor(() => {
      expect(screen.getByText('Please enter the 6-digit code.')).toBeDefined()
    })
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('enables Verify only after 6 digits and reports verification is not configured', async () => {
    const { OtpForm } = await import(`./otp-form?bypass=${Date.now()}`)
    const { toast } = await import('sonner')
    const user = userEvent.setup()
    render(<OtpForm />)
    const input = screen.getByLabelText('One-Time Password')
    await user.type(input, '123456')

    const verify = screen.getByRole('button', { name: 'Verify' })
    await waitFor(() => {
      expect(verify).not.toBeDisabled()
    })
    await user.click(verify)

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith(
        'Code verification is not configured. Use the link from your email instead.'
      )
    })
  })
})