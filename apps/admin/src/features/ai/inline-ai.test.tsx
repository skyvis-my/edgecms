import { beforeEach, describe, expect, it, vi } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps, ReactNode } from 'react'
import type { FieldDefinition } from '@/features/collections/api/collections-api'
import { GenerateAll } from './components/generate-all'
import { InlineAiAssist } from './components/inline-ai-assist'

const mockedEdenPost = vi.fn()

vi.mock('@/lib/eden-client', () => ({
  edenPost: mockedEdenPost,
}))

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  }
}

function updateEntryResponse(data: Record<string, unknown>, explanation: string) {
  return { commands: [{ type: 'updateEntry', payload: { data } }], explanation }
}

const titleResponse = updateEntryResponse(
  { title: 'Suggested Title' },
  'Generated a title suggestion',
)

const fieldsResponse = updateEntryResponse(
  { title: 'Suggested Title', summary: 'Suggested Summary' },
  'Generated suggestions for all fields',
)

const titleField: FieldDefinition = {
  name: 'title',
  type: 'text',
  required: true,
  localizable: false,
}

const summaryField: FieldDefinition = {
  name: 'summary',
  type: 'text',
  required: false,
  localizable: false,
}

type User = ReturnType<typeof userEvent.setup>

function renderInlineAiAssist(overrides: Partial<ComponentProps<typeof InlineAiAssist>> = {}) {
  const user = userEvent.setup()
  const onAcceptSuggestion = vi.fn()
  render(
    <InlineAiAssist
      fieldName='title'
      fieldType='text'
      currentValue=''
      collectionSlug='articles'
      siblingValues={{}}
      onAcceptSuggestion={onAcceptSuggestion}
      {...overrides}
    />,
    { wrapper: createWrapper() },
  )
  return { user, onAcceptSuggestion }
}

function renderGenerateAll(overrides: Partial<ComponentProps<typeof GenerateAll>> = {}) {
  const user = userEvent.setup()
  const onApplySuggestions = vi.fn()
  render(
    <GenerateAll
      collectionSlug='articles'
      fields={[titleField, summaryField]}
      currentValues={{ title: '', summary: '' }}
      onApplySuggestions={onApplySuggestions}
      {...overrides}
    />,
    { wrapper: createWrapper() },
  )
  return { user, onApplySuggestions }
}

async function showInlineSuggestion(user: User) {
  await user.click(screen.getByTitle('AI Suggest'))
  await waitFor(() => {
    expect(screen.getByText('AI Suggestion')).toBeInTheDocument()
  })
}

async function showSuggestionsDialog(user: User) {
  await user.click(screen.getByText('AI Generate All'))
  await waitFor(() => {
    expect(screen.getByText('AI Field Suggestions')).toBeInTheDocument()
  })
}

describe('InlineAiAssist', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('renders AI assist button', () => {
    renderInlineAiAssist()

    expect(screen.getByTitle('AI Suggest')).toBeInTheDocument()
  })

  it('shows loading state when requesting suggestion', async () => {
    mockedEdenPost.mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => {
            resolve(titleResponse)
          }, 100)
        })
    )

    const { user } = renderInlineAiAssist()

    const button = screen.getByTitle('AI Suggest')
    await user.click(button)

    expect(button).toBeDisabled()
  })

  it('displays AI suggestion after successful request', async () => {
    mockedEdenPost.mockResolvedValue(titleResponse)

    const { user } = renderInlineAiAssist()

    await showInlineSuggestion(user)

    expect(screen.getByText('Suggested Title')).toBeInTheDocument()
  })

  it('calls onAcceptSuggestion when accept button clicked', async () => {
    mockedEdenPost.mockResolvedValue(titleResponse)

    const { user, onAcceptSuggestion } = renderInlineAiAssist()

    await showInlineSuggestion(user)

    await user.click(screen.getByTitle('Accept suggestion'))

    expect(onAcceptSuggestion).toHaveBeenCalledWith('Suggested Title')
    expect(screen.queryByText('AI Suggestion')).not.toBeInTheDocument()
  })

  it('dismisses suggestion when reject button clicked', async () => {
    mockedEdenPost.mockResolvedValue(titleResponse)

    const { user } = renderInlineAiAssist()

    await showInlineSuggestion(user)

    await user.click(screen.getByTitle('Reject suggestion'))

    expect(screen.queryByText('AI Suggestion')).not.toBeInTheDocument()
  })
})

describe('GenerateAll', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('renders Generate All button', () => {
    renderGenerateAll()

    expect(screen.getByText('AI Generate All')).toBeInTheDocument()
  })

  it('disables button when no empty fields', () => {
    renderGenerateAll({
      fields: [titleField],
      currentValues: { title: 'Existing Title' },
    })

    expect(screen.getByText('AI Generate All')).toBeDisabled()
  })

  it('opens dialog with suggestions on successful generation', async () => {
    mockedEdenPost.mockResolvedValue(fieldsResponse)

    const { user } = renderGenerateAll()

    await showSuggestionsDialog(user)

    expect(screen.getByText('Suggested Title')).toBeInTheDocument()
    expect(screen.getByText('Suggested Summary')).toBeInTheDocument()
  })

  it('applies selected suggestions when Accept button clicked', async () => {
    mockedEdenPost.mockResolvedValue(fieldsResponse)

    const { user, onApplySuggestions } = renderGenerateAll()

    await showSuggestionsDialog(user)

    await user.click(screen.getByText(/Accept Selected/))

    expect(onApplySuggestions).toHaveBeenCalledWith({
      title: 'Suggested Title',
      summary: 'Suggested Summary',
    })
  })

  it('allows toggling individual suggestions', async () => {
    mockedEdenPost.mockResolvedValue(fieldsResponse)

    const { user, onApplySuggestions } = renderGenerateAll()

    await showSuggestionsDialog(user)

    const summaryButton = screen.getByText('Suggested Summary').closest('button')
    if (summaryButton) {
      await user.click(summaryButton)
    }

    await user.click(screen.getByText(/Accept Selected/))

    expect(onApplySuggestions).toHaveBeenCalledWith({
      title: 'Suggested Title',
    })
  })
})
