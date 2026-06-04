import '../../../test-utils/setup'
import { describe, expect, it, vi } from 'bun:test'
import { fireEvent, render } from '@testing-library/react'
import { MediaContextMenu } from './media-context-menu'
import type { Asset } from './api'

const asset: Asset = {
  id: 'asset-1',
  filename: 'docs/menu.pdf',
  mimeType: 'application/pdf',
  size: 10,
  variants: [],
}

describe('MediaContextMenu', () => {
  it('offers copy link for asset entries', () => {
    const onCopyAssetLink = vi.fn()
    const onClose = vi.fn()

    const { getByRole } = render(
      <MediaContextMenu
        contextMenu={{ open: true, x: 0, y: 0, entry: { type: 'asset', asset } }}
        selectedAssetIds={['asset-1']}
        getAssetDownloadPath={() => '/api/admin/assets/asset-1/download'}
        getAssetSizeLabel={() => 'File size: 10 B'}
        onOpenFolder={vi.fn()}
        onMoveSelectedToFolder={vi.fn()}
        onRenameFolder={vi.fn()}
        onOpenPreview={vi.fn()}
        onCopyAssetLink={onCopyAssetLink}
        onOpenContainingFolder={vi.fn()}
        onDeleteAsset={vi.fn()}
        onClose={onClose}
      />
    )

    fireEvent.click(getByRole('menuitem', { name: 'Copy Link' }))

    expect(onCopyAssetLink).toHaveBeenCalledWith(asset)
    expect(onClose).toHaveBeenCalled()
  })
})
