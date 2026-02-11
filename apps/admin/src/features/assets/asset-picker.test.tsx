import '../../../test-utils/setup'
import { AssetPicker } from './asset-picker'
const { cleanup, fireEvent, render } = await import('@testing-library/react')

vi.mock('./api', () => ({
  useAssets: vi.fn(),
  useSemanticAssetSearch: vi.fn(),
}))

import { useAssets, useSemanticAssetSearch } from './api'

const mockedUseAssets = useAssets
const mockedUseSemanticAssetSearch = useSemanticAssetSearch

describe('AssetPicker', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockedUseSemanticAssetSearch.mockReturnValue({
      data: [],
      isLoading: false,
      error: null,
    } as never)
  })

  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
    vi.restoreAllMocks()
  })

  it('renders preview-first selected state with floating icon controls and no metadata labels', () => {
    mockedUseAssets.mockReturnValue({
      data: [
        {
          id: 'asset-1',
          filename: 'blog/covers/hero.jpg',
          mimeType: 'image/jpeg',
          size: 1024,
          variants: [{ id: 'v-1', variant: 'medium', format: 'webp', width: 1024, height: 576 }],
        },
      ],
      isLoading: false,
      error: null,
    } as never)

    const view = render(
      <AssetPicker value={{ assetId: 'asset-1', variant: 'medium' }} onChange={vi.fn()} />
    )

    expect(view.getByRole('img', { name: 'Selected asset preview' })).toBeInTheDocument()
    expect(view.getByRole('button', { name: 'Open asset browser' })).toBeInTheDocument()
    expect(view.getByRole('button', { name: 'Reselect current asset' })).toBeInTheDocument()
    expect(view.getByRole('button', { name: 'Clear selection' })).toBeInTheDocument()

    expect(view.queryByText(/^Variant$/i)).not.toBeInTheDocument()
    expect(view.queryByText(/Variant/i)).not.toBeInTheDocument()
    expect(view.queryByText(/root/i)).not.toBeInTheDocument()
    expect(view.queryByText(/image\/jpeg/i)).not.toBeInTheDocument()
    expect(view.queryByText(/hero.jpg/i)).not.toBeInTheDocument()
  })

  it('supports multiple selection with preview navigation controls', () => {
    mockedUseAssets.mockReturnValue({
      data: [
        {
          id: 'asset-1',
          filename: 'blog/covers/hero.jpg',
          mimeType: 'image/jpeg',
          size: 1024,
          variants: [{ id: 'v-1', variant: 'medium', format: 'webp', width: 1024, height: 576 }],
        },
        {
          id: 'asset-2',
          filename: 'products/gallery/item.png',
          mimeType: 'image/png',
          size: 2048,
          variants: [{ id: 'v-2', variant: 'small', format: 'webp', width: 480, height: 320 }],
        },
        {
          id: 'asset-3',
          filename: 'team/headshot.webp',
          mimeType: 'image/webp',
          size: 1536,
          variants: [{ id: 'v-3', variant: 'medium', format: 'webp', width: 640, height: 640 }],
        },
      ],
      isLoading: false,
      error: null,
    } as never)

    const onChange = vi.fn()
    const view = render(
      <AssetPicker
        value={[
          { assetId: 'asset-1', variant: 'medium' },
          { assetId: 'asset-2', variant: 'small' },
          { assetId: 'asset-3', variant: 'medium' },
        ]}
        onChange={onChange}
      />
    )

    expect(view.getByRole('button', { name: 'Previous selected asset' })).toBeInTheDocument()
    expect(view.getByRole('button', { name: 'Next selected asset' })).toBeInTheDocument()

    fireEvent.click(view.getByRole('button', { name: 'Next selected asset' }))
    expect(view.getByRole('img', { name: 'Selected asset 2 of 3' })).toBeInTheDocument()

    fireEvent.click(view.getByRole('button', { name: 'Previous selected asset' }))
    expect(view.getByRole('img', { name: 'Selected asset 1 of 3' })).toBeInTheDocument()

    fireEvent.click(view.getByRole('button', { name: 'Open asset browser' }))
    fireEvent.click(view.getByRole('button', { name: 'Toggle asset selection asset-2' }))

    expect(onChange).toHaveBeenCalledWith([
      { assetId: 'asset-1', variant: 'medium' },
      { assetId: 'asset-3', variant: 'medium' },
    ])
  })

  it('shows guidance and selection summary to improve discoverability', () => {
    mockedUseAssets.mockReturnValue({
      data: [
        {
          id: 'asset-1',
          filename: 'blog/covers/hero.jpg',
          mimeType: 'image/jpeg',
          size: 1024,
          variants: [{ id: 'v-1', variant: 'medium', format: 'webp', width: 1024, height: 576 }],
        },
        {
          id: 'asset-2',
          filename: 'products/gallery/item.png',
          mimeType: 'image/png',
          size: 2048,
          variants: [{ id: 'v-2', variant: 'small', format: 'webp', width: 480, height: 320 }],
        },
      ],
      isLoading: false,
      error: null,
    } as never)

    const onChange = vi.fn()
    const view = render(<AssetPicker value={null} onChange={onChange} />)

    expect(view.getByText('No asset selected')).toBeInTheDocument()
    expect(view.getByText('0 selected')).toBeInTheDocument()

    fireEvent.click(view.getByRole('button', { name: 'Open asset browser' }))
    expect(view.getByRole('dialog')).toBeInTheDocument()
    expect(view.getAllByText('Tap any thumbnail to add it to the preview queue.').length).toBe(2)
    expect(view.getByRole('button', { name: 'Close asset browser' })).toBeInTheDocument()

    fireEvent.click(view.getByRole('button', { name: 'Toggle asset selection asset-1' }))
    expect(onChange).toHaveBeenCalledWith({ assetId: 'asset-1', variant: 'medium' })
  })

  it('opens the modal when empty preview state is clicked', () => {
    mockedUseAssets.mockReturnValue({
      data: [],
      isLoading: false,
      error: null,
    } as never)

    const view = render(<AssetPicker value={null} onChange={vi.fn()} />)

    fireEvent.click(view.getByText('No asset selected'))
    expect(view.getByRole('dialog')).toBeInTheDocument()
  })

  it('shows filename and directory in search results and supports directory filtering', () => {
    mockedUseAssets.mockReturnValue({
      data: [
        {
          id: 'asset-1',
          filename: 'blog/covers/hero.jpg',
          mimeType: 'image/jpeg',
          size: 1024,
          variants: [{ id: 'v-1', variant: 'medium', format: 'webp', width: 1024, height: 576 }],
        },
        {
          id: 'asset-2',
          filename: 'team/avatar.png',
          mimeType: 'image/png',
          size: 512,
          variants: [{ id: 'v-2', variant: 'small', format: 'webp', width: 320, height: 320 }],
        },
      ],
      isLoading: false,
      error: null,
    } as never)

    const view = render(<AssetPicker value={null} onChange={vi.fn()} />)

    fireEvent.click(view.getByRole('button', { name: 'Open asset browser' }))

    expect(view.getByText('hero.jpg')).toBeInTheDocument()
    expect(view.getByText('Folder:')).toBeInTheDocument()
    expect(view.getByRole('button', { name: 'Filter folder blog' })).toBeInTheDocument()

    fireEvent.click(view.getByRole('button', { name: 'Filter folder team' }))

    expect(view.queryByText('hero.jpg')).not.toBeInTheDocument()
    expect(view.getByText('avatar.png')).toBeInTheDocument()
  })

  it('supports directory navigation and sorting controls in modal', () => {
    mockedUseAssets.mockReturnValue({
      data: [
        {
          id: 'asset-1',
          filename: 'blog/covers/zeta.jpg',
          mimeType: 'image/jpeg',
          size: 300,
          createdAt: '2026-02-01T00:00:00.000Z',
          variants: [{ id: 'v-1', variant: 'medium', format: 'webp', width: 800, height: 450 }],
        },
        {
          id: 'asset-2',
          filename: 'blog/covers/alpha.jpg',
          mimeType: 'image/jpeg',
          size: 100,
          createdAt: '2026-02-02T00:00:00.000Z',
          variants: [{ id: 'v-2', variant: 'medium', format: 'webp', width: 800, height: 450 }],
        },
        {
          id: 'asset-3',
          filename: 'team/avatar.png',
          mimeType: 'image/png',
          size: 200,
          createdAt: '2026-02-03T00:00:00.000Z',
          variants: [{ id: 'v-3', variant: 'small', format: 'webp', width: 320, height: 320 }],
        },
      ],
      isLoading: false,
      error: null,
    } as never)

    const view = render(<AssetPicker value={null} onChange={vi.fn()} />)
    fireEvent.click(view.getByRole('button', { name: 'Open asset browser' }))

    expect(view.getByRole('button', { name: 'Open directory blog' })).toBeInTheDocument()
    fireEvent.click(view.getByRole('button', { name: 'Open directory blog' }))
    expect(view.getByRole('button', { name: 'Navigate up directory' })).toBeInTheDocument()
    expect(view.getByRole('button', { name: 'Open directory blog/covers' })).toBeInTheDocument()

    fireEvent.click(view.getByRole('button', { name: 'Open directory blog/covers' }))
    fireEvent.change(view.getByLabelText('Sort assets'), { target: { value: 'name' } })
    fireEvent.click(view.getByRole('button', { name: 'Toggle sort direction' }))

    const ordered = view.getAllByRole('button', { name: /Toggle asset selection/ })
    expect(ordered[0]?.getAttribute('aria-label')).toBe('Toggle asset selection asset-2')
    expect(ordered[1]?.getAttribute('aria-label')).toBe('Toggle asset selection asset-1')
  })
})
