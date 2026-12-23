import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const mockNavigate = vi.fn()
const mockSignUpEmail = vi.fn()
const mockRefreshSessionAfterLogin = vi.fn()
const mockResolveApiBasePath = vi.fn(() => '/api')

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mockNavigate,
}))

vi.mock('@/lib/auth-client', () => ({
  signUp: {
    email: (...args: unknown[]) => mockSignUpEmail(...args),
  },
  refreshSessionAfterLogin: (...args: unknown[]) => mockRefreshSessionAfterLogin(...args),
}))

vi.mock('@/lib/eden-client', () => ({
  resolveApiBasePath: () => mockResolveApiBasePath(),
}))

const mockToastError = vi.fn()

vi.mock('sonner', () => ({
  toast: {
    error: (...args: unknown[]) => mockToastError(...args),
    success: vi.fn(),
  },
}))

async function fillAndSubmit(
  user: ReturnType<typeof userEvent.setup>,
  email = 'john@example.com',
  firstName = 'John',
) {
  await user.type(screen.getByLabelText('First Name'), firstName)
  await user.type(screen.getByLabelText('Last Name'), 'Doe')
  await user.type(screen.getByLabelText('Email'), email)
  await user.type(screen.getByLabelText('Password'), 'Password1')
  await user.type(screen.getByLabelText('Confirm Password'), 'Password1')
  await user.click(screen.getByRole('button', { name: 'Create Account' }))
}

describe('SignUpForm', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockSignUpEmail.mockResolvedValue({ error: null })
    mockRefreshSessionAfterLogin.mockResolvedValue({ data: null, error: null })
    // Route by URL: the provision call first fetches a CSRF token.
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).includes('/csrf')) {
        return new Response(
          JSON.stringify({ success: true, data: { csrfToken: 'test-csrf-token' } }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      return new Response(JSON.stringify({ success: true, data: { slug: 'acme' } }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      })
    })
    localStorage.clear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('uses first and last name fields and submits full name', async () => {
    const user = userEvent.setup()
    const { SignUpForm } = await import(`./sign-up-form`)

    render(<SignUpForm />)

    await fillAndSubmit(user)

    await waitFor(() => {
      expect(mockSignUpEmail).toHaveBeenCalledWith({
        name: 'John Doe',
        email: 'john@example.com',
        password: 'Password1',
      })
    })
  })

  it('provisions a tenant during onboarding and stores active tenant slug', async () => {
    const user = userEvent.setup()
    const { SignUpForm } = await import(`./sign-up-form`)

    render(<SignUpForm onboarding />)

    await fillAndSubmit(user, 'jane@example.com', 'Jane')

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith('/api/bootstrap/provision-tenant', {
        method: 'POST',
        headers: { 'x-csrf-token': 'test-csrf-token' },
        credentials: 'include',
      })
    })

    expect(localStorage.getItem('edgecms:active-tenant')).toBe('acme')
  })

  it('sends the invite token as a header', async () => {
    const user = userEvent.setup()
    const { SignUpForm } = await import(`./sign-up-form`)

    render(<SignUpForm inviteToken='invite-123' />)
    await fillAndSubmit(user)

    await waitFor(() => {
      expect(mockSignUpEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          fetchOptions: { headers: { 'x-edgecms-invite-token': 'invite-123' } },
        })
      )
    })
  })

  it('asks the user to verify their email when no session was created', async () => {
    mockSignUpEmail.mockResolvedValue({ data: { token: null, user: {} }, error: null })
    const user = userEvent.setup()
    const { SignUpForm } = await import(`./sign-up-form`)

    render(<SignUpForm onboarding />)
    await fillAndSubmit(user, 'verify@example.com')

    expect(await screen.findByText('Check your inbox')).toBeTruthy()
    expect(screen.getByText('verify@example.com')).toBeTruthy()
    expect(mockRefreshSessionAfterLogin).not.toHaveBeenCalled()
    expect(globalThis.fetch).not.toHaveBeenCalled()
  })

  it('explains policy rejections', async () => {
    mockSignUpEmail.mockResolvedValue({
      error: { code: 'SIGNUP_DISABLED', message: 'Sign-up is disabled on this deployment' },
    })
    const user = userEvent.setup()
    const { SignUpForm } = await import(`./sign-up-form`)

    render(<SignUpForm />)
    await fillAndSubmit(user)

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith(
        'Sign-up is closed on this workspace. Ask an administrator for an account.'
      )
    })
  })
})
