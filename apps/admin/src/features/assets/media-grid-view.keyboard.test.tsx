/**
 * Keyboard operability for asset cards in the default grid view.
 *
 * Cards were pointer-only divs (click/double-click/context-menu): the
 * only tabbable element was the opacity-0 download link, so keyboard and
 * screen-reader users could not select, preview, or open anything.
 * Cards must be focusable and respond to Space (select, mirroring click
 * including modifier range/toggle semantics) and Enter (preview,
 * mirroring double-click).
 */
import '../../../test-utils/setup'
import { afterEach, describe, expect, it, vi } from 'bun:test'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MediaGridView, type MediaGridViewProps } from './media-grid-view'
import type { Asset } from './api'

const asset: Asset = {
  id: 'asset-1',
  filename: 'photo.jpg',
  mimeType: 'image/jpeg',
  size: 2048,
  variants: [],
}

function buildProps(overrides: Partial<MediaGridViewProps> = {}): MediaGridViewProps {
  return {
    folderEntries: [],
    assetEntries: [{ type: 'asset', asset }],
    newFolderDraft: null,
    newFolderInputRef: { current: null },
    setNewFolderDraft: vi.fn(),
    commitCreatingFolder: vi.fn(),
    cancelCreatingFolder: vi.fn(),
    selectedFolderPath: null,
    renamingFolderPath: null,
    renameFolderInputRef: { current: null },
    renamingFolderName: '',
    setRenamingFolderName: vi.fn(),
    commitRenamingFolder: vi.fn(),
    cancelRenamingFolder: vi.fn(),
    handleFolderClick: vi.fn(),
    onOpenFolder: vi.fn(),
    onContextMenuFolder: vi.fn(),
    onFolderDrop: vi.fn(),
    selectedAssetIds: [],
    selectedAssetIdSet: new Set<string>(),
    visibleIndexById: new Map([['asset-1', 0]]),
    handleAssetClick: vi.fn(),
    openPreviewAt: vi.fn(),
    onContextMenuAsset: vi.fn(),
    getAssetDownloadPath: vi.fn(() => '/api/assets/asset-1/original'),
    getPreviewPath: vi.fn(() => null),
    scheduleHoverPreview: vi.fn(),
    clearHoverPreview: vi.fn(),
    formatUpdatedDate: vi.fn(() => 'Jan 1, 2026'),
    ...overrides,
  }
}

describe('MediaGridView keyboard access', () => {
  afterEach(() => cleanup())

  it('makes asset cards focusable buttons', () => {
    render(<MediaGridView {...buildProps()} />)
    const card = screen.getByRole('button', { name: /photo\.jpg/ })
    expect(card.getAttribute('tabindex')).toBe('0')
  })

  it('selects on Space with click modifier semantics', () => {
    const props = buildProps()
    render(<MediaGridView {...props} />)
    const card = screen.getByRole('button', { name: /photo\.jpg/ })
    fireEvent.keyDown(card, { key: ' ', ctrlKey: true })
    expect(props.handleAssetClick).toHaveBeenCalledTimes(1)
    const [id, index, event] = (props.handleAssetClick as ReturnType<typeof vi.fn>).mock
      .calls[0] as [string, number, { ctrlKey?: boolean }]
    expect(id).toBe('asset-1')
    expect(index).toBe(0)
    expect(event.ctrlKey).toBe(true)
  })

  it('opens preview on Enter', () => {
    const props = buildProps()
    render(<MediaGridView {...props} />)
    const card = screen.getByRole('button', { name: /photo\.jpg/ })
    fireEvent.keyDown(card, { key: 'Enter' })
    expect(props.openPreviewAt).toHaveBeenCalledWith('asset-1')
  })
})
