import '../../../../../test-utils/setup'
import { describe, expect, it, vi, beforeEach } from 'bun:test'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const mockNavigate = vi.fn()
const mockSignInEmail = vi.fn()
const mockSocial = vi.fn()
const mockRefreshSessionAfterLogin = vi.fn()

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mockNavigate,
  Link: ({ to, children, ...rest }: { to: string; children?: React.ReactNode }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}))

vi.mock('@/lib/auth-client', () => ({
  signIn: {
    email: (...args: unknown[]) => mockSignInEmail(...args),
    social: (...args: unknown[]) => mockSocial(...args),
  },
  refreshSessionAfterLogin: (...args: unknown[]) => mockRefreshSessionAfterLogin(...args),
}))

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}))

async function loadForm() {
  return import(`./user-auth-form?bypass=${Date.now()}`)
}

async function fillAndSubmit(email = 'user@example.com', password = 'Password1') {
  const user = userEvent.setup()
  if (email) await user.type(screen.getByLabelText('Email'), email)
  if (password) await user.type(screen.getByLabelText('Password'), password)
  await user.click(screen.getByRole('button', { name: 'Sign in' }))
  return user
}

describe('getSafeRedirectPath', () => {
  let getSafeRedirectPath: (r?: string) => string
  beforeEach(async () => {
    ;({ getSafeRedirectPath } = await loadForm())
  })
  it('allows same-origin relative paths', () => {
    expect(getSafeRedirectPath('/')).toBe('/')
    expect(getSafeRedirectPath('/entries')).toBe('/entries')
    expect(getSafeRedirectPath('/entries?tab=history#top')).toBe('/entries?tab=history#top')
  })

  it('defaults to / when missing', () => {
    expect(getSafeRedirectPath(undefined)).toBe('/')
    expect(getSafeRedirectPath('')).toBe('/')
  })

  it('rejects absolute, protocol-relative, backslash and scheme-bearing URLs', () => {
    for (const evil of [
      'https://evil.com',
      'http://evil.com/path',
      '//evil.com',
      '/\\evil.com',
      'javascript:alert(1)',
      'data:text/html;base64,PHNjcmlwdD4=',
      'ftp://evil.com',
      'evil.com/path',
    ]) {
      expect(getSafeRedirectPath(evil)).toBe('/')
    }
  })

  it('rejects control characters and whitespace', () => {
    expect(getSafeRedirectPath('/a\nb')).toBe('/')
    expect(getSafeRedirectPath('/a\tb')).toBe('/')
    expect(getSafeRedirectPath('/a b')).toBe('/')
    expect(getSafeRedirectPath('/\u0000evil')).toBe('/')
  })
})

describe('UserAuthForm', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockSignInEmail.mockResolvedValue({ error: null })
    mockSocial.mockResolvedValue({})
    mockRefreshSessionAfterLogin.mockResolvedValue(undefined)
  })

  it('renders email/password fields and sign-in actions', async () => {
    const { UserAuthForm } = await loadForm()
    render(<UserAuthForm />)
    expect(screen.getByLabelText('Email')).toBeDefined()
    expect(screen.getByLabelText('Password')).toBeDefined()
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeDefined()
    expect(screen.getByRole('button', { name: 'Sign in with Microsoft' })).toBeDefined()
    expect(screen.getByRole('button', { name: 'Sign in with Google' })).toBeDefined()
  })

  it('shows validation errors and does not submit when empty', async () => {
    const { UserAuthForm } = await loadForm()
    render(<UserAuthForm />)
    await fillAndSubmit('', '')
    await waitFor(() => {
      expect(screen.getByText('Please enter your email')).toBeDefined()
      expect(screen.getByText('Please enter your password')).toBeDefined()
    })
    expect(mockSignInEmail).not.toHaveBeenCalled()
  })

  it('rejects invalid email and short password', async () => {
    const { UserAuthForm } = await loadForm()
    render(<UserAuthForm />)
    await fillAndSubmit('not-an-email', 'short')
    await waitFor(() => {
      expect(screen.getByText('Password must be at least 8 characters long')).toBeDefined()
    })
    expect(mockSignInEmail).not.toHaveBeenCalled()
  })

  it('submits credentials and navigates to / by default', async () => {
    const { UserAuthForm } = await loadForm()
    render(<UserAuthForm />)
    await fillAndSubmit()
    await waitFor(() => {
      expect(mockSignInEmail).toHaveBeenCalledWith({
        email: 'user@example.com',
        password: 'Password1',
      })
      expect(mockNavigate).toHaveBeenCalledWith({ to: '/', replace: true })
    })
    expect(mockRefreshSessionAfterLogin).toHaveBeenCalled()
  })

  it('honors a safe relative redirectTo', async () => {
    const { UserAuthForm } = await loadForm()
    render(<UserAuthForm redirectTo='/entries?tab=history' />)
    await fillAndSubmit()
    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith({ to: '/entries?tab=history', replace: true })
    })
  })

  it('falls back to / for absolute redirectTo (open redirect)', async () => {
    const { UserAuthForm } = await loadForm()
    render(<UserAuthForm redirectTo='https://evil.com/steal' />)
    await fillAndSubmit()
    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith({ to: '/', replace: true })
    })
  })

  it('falls back to / for protocol-relative redirectTo', async () => {
    const { UserAuthForm } = await loadForm()
    render(<UserAuthForm redirectTo='//evil.com' />)
    await fillAndSubmit()
    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith({ to: '/', replace: true })
    })
  })

  it('pins OAuth callbackURL to a same-origin path even with hostile redirectTo', async () => {
    const { UserAuthForm } = await loadForm()
    const user = userEvent.setup()
    render(<UserAuthForm redirectTo='https://evil.com/callback' />)
    await user.click(screen.getByRole('button', { name: 'Sign in with Google' }))
    await waitFor(() => {
      expect(mockSocial).toHaveBeenCalledWith({ provider: 'google', callbackURL: '/' })
    })
    await user.click(screen.getByRole('button', { name: 'Sign in with Microsoft' }))
    await waitFor(() => {
      expect(mockSocial).toHaveBeenCalledWith({ provider: 'microsoft', callbackURL: '/' })
    })
  })

  it('shows an error toast and does not navigate on failed sign-in', async () => {
    const { UserAuthForm } = await loadForm()
    mockSignInEmail.mockResolvedValue({ error: { message: 'Invalid credentials' } })
    render(<UserAuthForm />)
    await fillAndSubmit()
    const { toast } = await import('sonner')
    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('Invalid credentials')
    })
    expect(mockNavigate).not.toHaveBeenCalled()
    expect(mockRefreshSessionAfterLogin).not.toHaveBeenCalled()
  })
})