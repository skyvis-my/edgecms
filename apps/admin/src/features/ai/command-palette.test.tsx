import { beforeEach, describe, expect, it, vi } from 'bun:test'
import '../../../test-utils/setup'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { CommandPalette } from './components/command-palette'

let pathname = '/tenants/test-tenant/collections'
let role = 'superadmin'
const workspaces = [
  { id: 'a', slug: 'alpha', name: 'Alpha', status: 'active' },
  { id: 'b', slug: 'beta', name: 'Beta', status: 'suspended' },
  { id: 'c', slug: 'bad/path', name: 'Broken', status: 'active' },
]
const mockNavigate = vi.fn()
const mockAIMutate = vi.fn()
const mockAIMutateAsync = vi.fn()
const mockUseAICommand = {
  mutate: mockAIMutate,
  mutateAsync: mockAIMutateAsync,
  isPending: false,
}
const mockUseAiCommandImpl = vi.fn(() => mockUseAICommand)
const mockExecuteCommandMutateAsync = vi.fn()
const mockDryRunCommandMutateAsync = vi.fn()
vi.mock('@tanstack/react-router', () => {
  return {
    useNavigate: () => mockNavigate,
    useRouteContext: () => ({ user: { id: 'user1', role } }),
    useLocation: () => ({ pathname }),
  }
})

vi.mock('./api', () => ({
  useAiCommand: () => mockUseAiCommandImpl(),
}))

vi.mock('@/features/commands/use-execute-command', () => ({
  useExecuteCommand: () => ({
    mutateAsync: mockExecuteCommandMutateAsync,
  }),
  useDryRunCommand: () => ({
    mutateAsync: mockDryRunCommandMutateAsync,
  }),
}))

vi.mock('@/features/tenants/api', () => ({
  useTenants: () => ({ data: workspaces }),
  useTenantWorkspaces: () => ({ data: workspaces }),
  getCurrentTenantSlug: () => 'test-tenant',
}))

vi.mock('@/components/ui/command', () => ({
  CommandDialog: ({
    open,
    children,
  }: {
    open: boolean
    onOpenChange: (open: boolean) => void
    children: ReactNode
  }) => (open ? <div>{children}</div> : null),
  CommandInput: ({
    value,
    onValueChange,
    placeholder,
  }: {
    value: string
    onValueChange: (value: string) => void
    placeholder: string
  }) => (
    <input
      aria-label='command-input'
      placeholder={placeholder}
      value={value}
      onChange={(e) => onValueChange(e.target.value)}
    />
  ),
  CommandList: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  CommandGroup: ({ children }: { children: ReactNode; heading?: string }) => <div>{children}</div>,
  CommandItem: ({
    children,
    onSelect,
  }: {
    children: ReactNode
    value: string
    onSelect: () => void
  }) => (
    <button type='button' onClick={onSelect}>
      {children}
    </button>
  ),
  CommandEmpty: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}))

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  }
}

describe('CommandPalette', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockUseAICommand.isPending = false
    mockUseAiCommandImpl.mockImplementation(() => mockUseAICommand)
    mockExecuteCommandMutateAsync.mockResolvedValue({})
    mockAIMutateAsync.mockResolvedValue({ commands: [], explanation: '', results: [] })
    mockDryRunCommandMutateAsync.mockResolvedValue([{ field: 'title' }])
    Element.prototype.scrollIntoView = vi.fn()
    Object.defineProperty(window, 'confirm', {
      writable: true,
      value: vi.fn(() => true),
    })
  })

  it('does not trigger a render loop when mutation hook identity changes', () => {
    mockUseAiCommandImpl.mockImplementation(() => ({
      mutate: mockAIMutate,
      mutateAsync: mockAIMutateAsync,
      isPending: false,
    }))

    expect(() => render(<CommandPalette />, { wrapper: createWrapper() })).not.toThrow()
  })

  it('uses global commands and valid workspaces on Home despite stale local storage', async () => {
    pathname = '/'
    try {
      const user = userEvent.setup()
      render(<CommandPalette open />, { wrapper: createWrapper() })
      expect(screen.queryByText('Go to Collections')).toBeNull()
      expect(screen.queryByText('Create Collection')).toBeNull()
      expect(screen.getByText('Go to Tenants')).toBeDefined()
      expect(screen.queryByText(/Beta|Broken/)).toBeNull()
      await user.type(screen.getByPlaceholderText('Type a command or search...'), 'alpha')
      await user.click(screen.getByText('Open Alpha'))
      expect(mockNavigate).toHaveBeenCalledWith({ to: '/tenants/$tenantSlug/collections', params: { tenantSlug: 'alpha' } })
      expect(mockAIMutate).not.toHaveBeenCalled()
    } finally {
      pathname = '/tenants/test-tenant/collections'
    }
  })

  it('hides global administration for an ordinary account', () => {
    pathname = '/'
    role = 'viewer'
    try {
      render(<CommandPalette open />, { wrapper: createWrapper() })
      expect(screen.getByText('Go to Dashboard')).toBeDefined()
      expect(screen.queryByText(/Go to Users|Go to Tenants/)).toBeNull()
    } finally {
      pathname = '/tenants/test-tenant/collections'
      role = 'superadmin'
    }
  })

  it('opens palette when Cmd+K is pressed', async () => {
    const user = userEvent.setup()
    render(<CommandPalette />, { wrapper: createWrapper() })

    expect(screen.queryByPlaceholderText('Type a command or search...')).not.toBeInTheDocument()

    await user.keyboard('{Meta>}k{/Meta}')

    await waitFor(() => {
      expect(screen.getByPlaceholderText('Type a command or search...')).toBeInTheDocument()
    })
  })

  it('toggles palette closed when shortcut is pressed again', async () => {
    const user = userEvent.setup()
    render(<CommandPalette />, { wrapper: createWrapper() })

    await user.keyboard('{Meta>}k{/Meta}')

    await waitFor(() => {
      expect(screen.getByPlaceholderText('Type a command or search...')).toBeInTheDocument()
    })

    await user.keyboard('{Meta>}k{/Meta}')

    await waitFor(() => {
      expect(screen.queryByPlaceholderText('Type a command or search...')).not.toBeInTheDocument()
    })
  })

  it('shows static commands by default', async () => {
    const user = userEvent.setup()
    render(<CommandPalette />, { wrapper: createWrapper() })

    await user.keyboard('{Meta>}k{/Meta}')

    await waitFor(() => {
      expect(screen.getByText('Go to Collections')).toBeInTheDocument()
      expect(screen.queryByText('Go to Entries')).toBeNull()
      expect(screen.getByText('Go to Webhooks')).toBeInTheDocument()
      expect(screen.getByText('Create Collection')).toBeInTheDocument()
    })
  })

  it('filters static commands on input', async () => {
    const user = userEvent.setup()
    render(<CommandPalette />, { wrapper: createWrapper() })

    await user.keyboard('{Meta>}k{/Meta}')

    const input = await screen.findByPlaceholderText('Type a command or search...')

    await user.type(input, 'collection')

    await waitFor(() => {
      expect(screen.getByText('Go to Collections')).toBeInTheDocument()
      expect(screen.getByText('Create Collection')).toBeInTheDocument()
      expect(screen.queryByText('Go to Entries')).not.toBeInTheDocument()
    })
  })

  it('executes static command on selection', async () => {
    const user = userEvent.setup()
    render(<CommandPalette />, { wrapper: createWrapper() })

    await user.keyboard('{Meta>}k{/Meta}')

    const collectionsCommand = await screen.findByText('Go to Collections')

    await user.click(collectionsCommand)

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith({ to: '/tenants/test-tenant/collections' })
      expect(screen.queryByPlaceholderText('Type a command or search...')).not.toBeInTheDocument()
    })
  })

  it('executes command when selected', async () => {
    const user = userEvent.setup()
    render(<CommandPalette />, { wrapper: createWrapper() })

    await user.keyboard('{Meta>}k{/Meta}')

    await waitFor(() => {
      expect(screen.getByPlaceholderText('Type a command or search...')).toBeInTheDocument()
    })

    await user.type(screen.getByPlaceholderText('Type a command or search...'), 'entries')
    const entriesCommand = await screen.findByText('Go to Collections')
    await user.click(entriesCommand)

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith({ to: '/tenants/test-tenant/collections' })
    })
  })

  it('navigates to collection creation route', async () => {
    const user = userEvent.setup()
    render(<CommandPalette />, { wrapper: createWrapper() })

    await user.keyboard('{Meta>}k{/Meta}')

    const createCollectionCommand = await screen.findByText('Create Collection')
    await user.click(createCollectionCommand)

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith({ to: '/tenants/$tenantSlug/collections/create', params: { tenantSlug: 'test-tenant' } })
    })
  })

  it('executes AI command suggestions through the reviewed receipt path', async () => {
    const user = userEvent.setup()
    mockAIMutate.mockImplementation(
      (
        _input: { prompt: string; dryRun: boolean },
        options: {
          onSuccess?: (result: {
            commands: Array<{ type: string; payload: Record<string, unknown>; actor: { userId: string; source: 'ai' }; timestamp: string }>
            explanation: string
          }) => void
        }
      ) => {
        options.onSuccess?.({
          commands: [
            {
              type: 'updateEntry',
              payload: { entryId: 'e1', data: { title: 'Updated' } },
              actor: { userId: 'ai', source: 'ai' },
              timestamp: new Date().toISOString(),
              previewReceipt: 'rcpt_123',
            },
          ],
          explanation: 'Update entry title',
          previewReceipt: 'rcpt_123',
        })
      }
    )

    render(<CommandPalette />, { wrapper: createWrapper() })
    await user.keyboard('{Meta>}k{/Meta}')
    const input = await screen.findByPlaceholderText('Type a command or search...')
    await user.type(input, 'update title with ai')

    const aiSuggestion = await screen.findByText('Update entry title')
    await user.click(aiSuggestion)

    await waitFor(() => {
      expect(mockDryRunCommandMutateAsync).toHaveBeenCalledTimes(1)
      expect(mockAIMutateAsync).toHaveBeenCalledWith({ previewReceipt: 'rcpt_123', dryRun: false })
      expect(mockExecuteCommandMutateAsync).not.toHaveBeenCalled()
    })
  })
})
