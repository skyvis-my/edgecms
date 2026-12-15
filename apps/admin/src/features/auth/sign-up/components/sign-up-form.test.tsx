import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const mockNavigate = vi.fn()
const mockSignUpEmail = vi.fn()
const mockRefreshSessionAfterLogin = vi.fn()

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mockNavigate,
}))

vi.mock('@/lib/auth-client', () => ({
  signUp: {
    email: (...args: unknown[]) => mockSignUpEmail(...args),
  },
  refreshSessionAfterLogin: (...args: unknown[]) => mockRefreshSessionAfterLogin(...args),
}))

vi.mock('sonner', () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
  },
}))

describe('SignUpForm', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockSignUpEmail.mockResolvedValue({ error: null })
    mockRefreshSessionAfterLogin.mockResolvedValue({ data: null, error: null })
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: unknown) => {
      const href = String(url)
      const payload = href.includes('/csrf')
        ? { success: true, data: { csrfToken: 'test-csrf-token' } }
        : { success: true, data: { slug: 'acme' } }
      return new Response(JSON.stringify(payload), {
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

    await user.type(screen.getByLabelText('First Name'), 'John')
    await user.type(screen.getByLabelText('Last Name'), 'Doe')
    await user.type(screen.getByLabelText('Email'), 'john@example.com')
    await user.type(screen.getByLabelText('Password'), 'Password1')
    await user.type(screen.getByLabelText('Confirm Password'), 'Password1')

    await user.click(screen.getByRole('button', { name: 'Create Account' }))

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

    await user.type(screen.getByLabelText('First Name'), 'Jane')
    await user.type(screen.getByLabelText('Last Name'), 'Doe')
    await user.type(screen.getByLabelText('Email'), 'jane@example.com')
    await user.type(screen.getByLabelText('Password'), 'Password1')
    await user.type(screen.getByLabelText('Confirm Password'), 'Password1')

    await user.click(screen.getByRole('button', { name: 'Create Account' }))

    await waitFor(() => {
      expect(localStorage.getItem('edgecms:active-tenant')).toBe('acme')
    })

    const provisionCall = (
      globalThis.fetch as unknown as {
        mock: { calls: Array<[string, RequestInit]> }
      }
    ).mock.calls.find(
      ([url, init]) =>
        String(url).includes('/bootstrap/provision-tenant') && init?.method === 'POST'
    )
    expect(provisionCall?.[0]).toContain('/bootstrap/provision-tenant')
    expect(provisionCall?.[1]?.credentials).toBe('include')
    expect(provisionCall?.[1]?.headers).toMatchObject({ 'x-csrf-token': 'test-csrf-token' })
  })

  // Item 4 (lane tau): the raw localStorage write bypassed setCurrentTenantSlug,
  // so it skipped slug validation AND the edgecms:tenant-switch event that
  // eden-client listens for to refresh its cached scope / clear the previous
  // scope's tokens and query cache. Going through the setter must produce both.
  it('routes the provisioned slug through setCurrentTenantSlug (switch event fires)', async () => {
    const user = userEvent.setup()
    const switchEvents: unknown[] = []
    const listener = (event: Event) => {
      switchEvents.push((event as CustomEvent<unknown>).detail)
    }
    window.addEventListener('edgecms:tenant-switch', listener)

    try {
      const { SignUpForm } = await import(`./sign-up-form`)
      render(<SignUpForm onboarding />)

      await user.type(screen.getByLabelText('First Name'), 'Jane')
      await user.type(screen.getByLabelText('Last Name'), 'Doe')
      await user.type(screen.getByLabelText('Email'), 'jane@example.com')
      await user.type(screen.getByLabelText('Password'), 'Password1')
      await user.type(screen.getByLabelText('Confirm Password'), 'Password1')
      await user.click(screen.getByRole('button', { name: 'Create Account' }))

      await waitFor(() => {
        expect(localStorage.getItem('edgecms:active-tenant')).toBe('acme')
      })

      const lastEvent = switchEvents.at(-1) as { slug?: unknown } | undefined
      expect(lastEvent).toBeDefined()
      expect(lastEvent?.slug).toBe('acme')
    } finally {
      window.removeEventListener('edgecms:tenant-switch', listener)
    }
  })

  it('rejects a malformed provisioned slug instead of persisting it raw', async () => {
    const user = userEvent.setup()
    const fetchSpy = globalThis.fetch as unknown as {
      mockResolvedValueOnce: (value: Response) => void
    }
    // The shared client fetches a CSRF token before the provision POST,
    // so queue that response first, then the malformed-slug provision.
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, data: { csrfToken: 'test-csrf-token' } }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      })
    )
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, data: { slug: '../evil%00' } }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      })
    )

    const { SignUpForm } = await import(`./sign-up-form`)
    render(<SignUpForm onboarding />)

    await user.type(screen.getByLabelText('First Name'), 'Mallory')
    await user.type(screen.getByLabelText('Last Name'), 'Doe')
    await user.type(screen.getByLabelText('Email'), 'mallory@example.com')
    await user.type(screen.getByLabelText('Password'), 'Password1')
    await user.type(screen.getByLabelText('Confirm Password'), 'Password1')
    await user.click(screen.getByRole('button', { name: 'Create Account' }))

    await waitFor(() => {
      expect(mockRefreshSessionAfterLogin).toHaveBeenCalled()
    })

    // setCurrentTenantSlug clears (never persists) out-of-grammar slugs.
    expect(localStorage.getItem('edgecms:active-tenant')).toBeNull()
  })
})
