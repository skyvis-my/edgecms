import '../../../test-utils/setup'
import { fireEvent, render, screen } from '@testing-library/react'
import { AssetPicker } from './asset-picker'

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

    render(<AssetPicker value={{ assetId: 'asset-1', variant: 'medium' }} onChange={vi.fn()} />)

    expect(screen.getByRole('img', { name: 'Selected asset preview' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Open asset browser' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reselect current asset' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Clear selection' })).toBeInTheDocument()

    expect(screen.queryByText(/^Variant$/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/Variant/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/root/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/image\/jpeg/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/hero.jpg/i)).not.toBeInTheDocument()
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
    render(
      <AssetPicker
        value={[
          { assetId: 'asset-1', variant: 'medium' },
          { assetId: 'asset-2', variant: 'small' },
          { assetId: 'asset-3', variant: 'medium' },
        ]}
        onChange={onChange}
      />
    )

    expect(screen.getByRole('button', { name: 'Previous selected asset' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Next selected asset' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Next selected asset' }))
    expect(screen.getByRole('img', { name: 'Selected asset 2 of 3' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Previous selected asset' }))
    expect(screen.getByRole('img', { name: 'Selected asset 1 of 3' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Open asset browser' }))
    fireEvent.click(screen.getByRole('button', { name: 'Toggle asset selection asset-2' }))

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
    render(<AssetPicker value={null} onChange={onChange} />)

    expect(screen.getByText('No asset selected')).toBeInTheDocument()
    expect(screen.getByText('0 selected')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Open asset browser' }))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(screen.getAllByText('Tap any thumbnail to add it to the preview queue.').length).toBe(2)
    expect(screen.getByRole('button', { name: 'Close asset browser' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Toggle asset selection asset-1' }))
    expect(onChange).toHaveBeenCalledWith({ assetId: 'asset-1', variant: 'medium' })
  })

  it('opens the modal when empty preview state is clicked', () => {
    mockedUseAssets.mockReturnValue({
      data: [],
      isLoading: false,
      error: null,
    } as never)

    render(<AssetPicker value={null} onChange={vi.fn()} />)

    fireEvent.click(screen.getByText('No asset selected'))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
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

    render(<AssetPicker value={null} onChange={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: 'Open asset browser' }))

    expect(screen.getByText('hero.jpg')).toBeInTheDocument()
    expect(screen.getByText('Folder:')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Filter folder blog' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Filter folder team' }))

    expect(screen.queryByText('hero.jpg')).not.toBeInTheDocument()
    expect(screen.getByText('avatar.png')).toBeInTheDocument()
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

    render(<AssetPicker value={null} onChange={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Open asset browser' }))

    expect(screen.getByRole('button', { name: 'Open directory blog' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Open directory blog' }))
    expect(screen.getByRole('button', { name: 'Navigate up directory' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Open directory blog/covers' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Open directory blog/covers' }))
    fireEvent.change(screen.getByLabelText('Sort assets'), { target: { value: 'name' } })
    fireEvent.click(screen.getByRole('button', { name: 'Toggle sort direction' }))

    const ordered = screen.getAllByRole('button', { name: /Toggle asset selection/ })
    expect(ordered[0]?.getAttribute('aria-label')).toBe('Toggle asset selection asset-2')
    expect(ordered[1]?.getAttribute('aria-label')).toBe('Toggle asset selection asset-1')
  })
})
