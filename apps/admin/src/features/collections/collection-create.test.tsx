import '../../../test-utils/setup'
import { cleanup, render } from '@testing-library/react'
import {
  createWrapper,
  mockLayoutChrome,
  mockRouter,
} from '../../../test-utils/component-test-helpers'
import { CollectionCreate } from './collection-create'

mockRouter({ tenantSlug: 'test-tenant' })
mockLayoutChrome()

vi.mock('./components/collection-form', () => ({
  CollectionForm: ({ mode, createSingleton }: { mode: string; createSingleton?: boolean }) => (
    <div
      data-testid='collection-form'
      data-mode={mode}
      data-create-singleton={createSingleton ? 'true' : 'false'}
    >
      Collection Form ({mode})
    </div>
  ),
}))

describe('CollectionCreate', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
    vi.restoreAllMocks()
  })

  it('renders heading and description', () => {
    const view = render(<CollectionCreate kind='collection' />, { wrapper: createWrapper() })

    expect(view.getByText('Create Collection')).toBeInTheDocument()
    expect(view.getByText('Define a new content type for your CMS')).toBeInTheDocument()
  })

  it('renders CollectionForm in create mode', () => {
    const view = render(<CollectionCreate kind='collection' />, { wrapper: createWrapper() })

    const form = view.getByTestId('collection-form')
    expect(form).toBeInTheDocument()
    expect(form).toHaveAttribute('data-mode', 'create')
    expect(form).toHaveAttribute('data-create-singleton', 'false')
  })

  it('renders back button to collections', () => {
    const view = render(<CollectionCreate kind='collection' />, { wrapper: createWrapper() })

    expect(view.getByText('Back to collections')).toBeInTheDocument()
  })

  it('renders singleton create page content', () => {
    const view = render(<CollectionCreate kind='singleton' />, { wrapper: createWrapper() })

    expect(view.getByText('Create Singleton')).toBeInTheDocument()
    expect(view.getByText('Define a single-entry content type for your CMS')).toBeInTheDocument()
    expect(view.getByTestId('collection-form')).toHaveAttribute('data-create-singleton', 'true')
  })
})
