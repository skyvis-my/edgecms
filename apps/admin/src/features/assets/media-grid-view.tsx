import { Download, FolderOpen, Image as ImageIcon } from 'lucide-react'
import { useEffect, useRef, useState, type RefObject } from 'react'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import type { Asset } from './api'
import type { AssetEntry, FolderEntry } from './media-manager-types'
import { formatBytes, splitAssetFilename } from './media-utils'

const VIRTUALIZE_MIN_ASSETS = 48
const GRID_GAP_PX = 12
const OVERSCAN_ROWS = 2

export interface GridWindow {
  virtualized: boolean
  totalRows: number
  startRow: number
  endRow: number
  startIndex: number
  endIndex: number
}

/**
 * Pure windowing math for the asset grid. Virtualization engages only with a
 * measured row pitch and more than VIRTUALIZE_MIN_ASSETS entries; otherwise
 * the window covers everything (the unmeasured/jsdom fallback).
 */
export function computeGridWindow(args: {
  count: number
  columns: number
  rowPitch: number
  viewportTop: number
  viewportHeight: number
}): GridWindow {
  const { count, columns, rowPitch, viewportTop, viewportHeight } = args
  const totalRows = Math.ceil(count / Math.max(1, columns))
  const virtualized = rowPitch > 0 && count > VIRTUALIZE_MIN_ASSETS
  if (!virtualized) {
    return { virtualized, totalRows, startRow: 0, endRow: totalRows, startIndex: 0, endIndex: count }
  }
  const startRow = Math.max(0, Math.floor(viewportTop / rowPitch) - OVERSCAN_ROWS)
  const endRow = Math.min(
    totalRows,
    Math.ceil((viewportTop + viewportHeight) / rowPitch) + OVERSCAN_ROWS
  )
  return {
    virtualized,
    totalRows,
    startRow,
    endRow,
    startIndex: startRow * columns,
    endIndex: Math.min(count, endRow * columns),
  }
}

const DRAG_ASSETS_DATA_TYPE = 'application/x-edgecms-assets'
const DRAG_FOLDER_DATA_TYPE = 'application/x-edgecms-folder'

export interface MediaGridViewProps {
  folderEntries: FolderEntry[]
  assetEntries: AssetEntry[]
  newFolderDraft: string | null
  newFolderInputRef: RefObject<HTMLInputElement | null>
  setNewFolderDraft: (name: string) => void
  commitCreatingFolder: () => void
  cancelCreatingFolder: () => void
  selectedFolderPath: string | null
  renamingFolderPath: string | null
  renameFolderInputRef: RefObject<HTMLInputElement | null>
  renamingFolderName: string
  setRenamingFolderName: (name: string) => void
  commitRenamingFolder: () => Promise<void> | void
  cancelRenamingFolder: () => void
  handleFolderClick: (path: string) => void
  onOpenFolder: (path: string) => void
  onContextMenuFolder: (event: React.MouseEvent, entry: FolderEntry) => void
  onFolderDrop: (targetPath: string, event: React.DragEvent) => Promise<void> | void
  selectedAssetIds: string[]
  selectedAssetIdSet: ReadonlySet<string>
  visibleIndexById: ReadonlyMap<string, number>
  handleAssetClick: (id: string, index: number, event: React.MouseEvent) => void
  openPreviewAt: (id: string) => void
  onContextMenuAsset: (event: React.MouseEvent, entry: AssetEntry, index: number) => void
  getAssetDownloadPath: (asset: Asset) => string
  getPreviewPath: (asset: Asset, variants?: string[]) => string | null
  scheduleHoverPreview: (
    asset: Asset,
    previewPath: string,
    basename: string,
    folder: string,
    x: number,
    y: number
  ) => void
  clearHoverPreview: () => void
  formatUpdatedDate: (asset: Asset) => string
}

export function MediaGridView({
  folderEntries,
  assetEntries,
  newFolderDraft,
  newFolderInputRef,
  setNewFolderDraft,
  commitCreatingFolder,
  cancelCreatingFolder,
  selectedFolderPath,
  renamingFolderPath,
  renameFolderInputRef,
  renamingFolderName,
  setRenamingFolderName,
  commitRenamingFolder,
  cancelRenamingFolder,
  handleFolderClick,
  onOpenFolder,
  onContextMenuFolder,
  onFolderDrop,
  selectedAssetIds,
  selectedAssetIdSet,
  visibleIndexById,
  handleAssetClick,
  openPreviewAt,
  onContextMenuAsset,
  getAssetDownloadPath,
  getPreviewPath,
  scheduleHoverPreview,
  clearHoverPreview,
  formatUpdatedDate,
}: MediaGridViewProps) {
  // Windowed rendering: past VIRTUALIZE_MIN_ASSETS the grid renders only the
  // rows intersecting the viewport (plus overscan), with spacer divs keeping
  // the scroll height honest. Unmeasured environments (jsdom, width 0) fall
  // back to rendering everything.
  const gridWrapRef = useRef<HTMLDivElement>(null)
  const [rowPitch, setRowPitch] = useState(0)
  const [viewportTop, setViewportTop] = useState(0)
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth : 0
  )
  const [focusedAssetId, setFocusedAssetId] = useState<string | null>(null)

  const scrollRafRef = useRef<number | null>(null)

  useEffect(() => {
    const wrap = gridWrapRef.current
    if (!wrap) return
    const measurePitch = () => {
      const firstCard = wrap.querySelector('[data-asset-card]')
      if (firstCard) {
        const height = firstCard.getBoundingClientRect().height
        if (height > 0) {
          setRowPitch((prev) => {
            const next = height + GRID_GAP_PX
            return prev === next ? prev : next
          })
        }
      }
    }
    const updateViewportTop = () => {
      scrollRafRef.current = null
      const next = -wrap.getBoundingClientRect().top
      setViewportTop((prev) => (Math.abs(prev - next) < 1 ? prev : next))
    }
    // rAF-throttle: coalesce a burst of scroll events into one layout read +
    // state update per frame instead of one per event (W4-05R F4).
    const onScroll = () => {
      if (scrollRafRef.current !== null) return
      if (typeof window.requestAnimationFrame === 'function') {
        scrollRafRef.current = window.requestAnimationFrame(updateViewportTop)
      } else {
        updateViewportTop()
      }
    }
    const onResize = () => {
      setViewportWidth(window.innerWidth)
      measurePitch()
      onScroll()
    }
    measurePitch()
    updateViewportTop()
    window.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', onResize)
      if (scrollRafRef.current !== null) window.cancelAnimationFrame(scrollRafRef.current)
    }
  }, [])

  // Re-measure once cards exist: the mount pass runs against the loading
  // skeleton (no [data-asset-card] yet), which left rowPitch at 0 and the
  // virtualization permanently disengaged until a window resize (W4-05R F4).
  const assetCount = assetEntries.length
  useEffect(() => {
    if (assetCount === 0) return
    const wrap = gridWrapRef.current
    const firstCard = wrap?.querySelector('[data-asset-card]')
    if (firstCard) {
      const height = firstCard.getBoundingClientRect().height
      if (height > 0) {
        setRowPitch((prev) => {
          const next = height + GRID_GAP_PX
          return prev === next ? prev : next
        })
      }
    }
  }, [assetCount])

  const columns = viewportWidth >= 1024 ? 4 : viewportWidth >= 640 ? 2 : 1
  const viewportHeight = typeof window !== 'undefined' ? window.innerHeight : 768
  const gridWindow = computeGridWindow({
    count: assetEntries.length,
    columns,
    rowPitch,
    viewportTop,
    viewportHeight,
  })
  const { virtualized, totalRows, startRow, endRow, startIndex, endIndex } = gridWindow
  const visibleEntries = virtualized
    ? assetEntries.slice(startIndex, endIndex)
    : assetEntries

  // Focus retention across virtualization: when the focused card scrolls
  // out of the rendered window it unmounts and focus falls to <body>.
  // Move focus to the first rendered card instead of dropping it, but
  // only when focus was actually lost (never steal an active focus).
  useEffect(() => {
    if (!focusedAssetId || !virtualized) return
    if (visibleEntries.some((entry) => entry.asset.id === focusedAssetId)) return
    if (typeof document !== 'undefined' && document.activeElement && document.activeElement !== document.body) {
      return
    }
    gridWrapRef.current?.querySelector<HTMLElement>('[data-asset-card]')?.focus()
  }, [focusedAssetId, virtualized, visibleEntries])

  return (
    <div className='space-y-3'>
      {(newFolderDraft !== null || folderEntries.length > 0) && (
        <div className='grid gap-3 sm:grid-cols-2 lg:grid-cols-4'>
          {newFolderDraft !== null && (
            <div className='h-[92px] rounded-lg border border-primary/60 bg-card p-3'>
              <div className='flex items-center gap-2'>
                <FolderOpen className='h-5 w-5 text-amber-500' />
                <Input
                  ref={newFolderInputRef}
                  value={newFolderDraft}
                  onChange={(event) => setNewFolderDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      commitCreatingFolder()
                    }
                    if (event.key === 'Escape') {
                      event.preventDefault()
                      cancelCreatingFolder()
                    }
                  }}
                  onBlur={commitCreatingFolder}
                  className='h-7'
                  aria-label='New folder name'
                />
              </div>
            </div>
          )}
          {folderEntries.map((entry) => (
            <button
              key={`folder:${entry.path}`}
              type='button'
              className={cn(
                'relative h-[92px] rounded-lg border bg-card p-3 text-left hover:bg-muted/50',
                'border-border'
              )}
              onClick={() => handleFolderClick(entry.path)}
              onDoubleClick={() => onOpenFolder(entry.path)}
              onContextMenu={(event) => onContextMenuFolder(event, entry)}
              draggable={renamingFolderPath !== entry.path}
              onDragStart={(event) => {
                event.dataTransfer.setData(DRAG_FOLDER_DATA_TYPE, entry.path)
              }}
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => void onFolderDrop(entry.path, event)}
            >
              {selectedFolderPath === entry.path && (
                <span className='pointer-events-none absolute left-1.5 top-1/2 h-1.5 w-1.5 -translate-y-1/2 rounded-full bg-primary/80' />
              )}
              <div className='flex items-center gap-2'>
                <FolderOpen className='h-5 w-5 text-amber-500' />
                {renamingFolderPath === entry.path ? (
                  <Input
                    ref={renameFolderInputRef}
                    value={renamingFolderName}
                    onChange={(event) => setRenamingFolderName(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        void commitRenamingFolder()
                      }
                      if (event.key === 'Escape') {
                        event.preventDefault()
                        cancelRenamingFolder()
                      }
                    }}
                    onBlur={() => void commitRenamingFolder()}
                    className='h-7'
                    aria-label='Rename folder'
                  />
                ) : (
                  <span className='truncate font-medium'>{entry.name}</span>
                )}
              </div>
            </button>
          ))}
        </div>
      )}

      <div ref={gridWrapRef}>
        {virtualized && <div style={{ height: startRow * rowPitch }} />}
        <div className='grid gap-3 sm:grid-cols-2 lg:grid-cols-4'>
        {visibleEntries.map((entry, localIdx) => {
          const idx = startIndex + localIdx
          const asset = entry.asset
          const previewPath = getPreviewPath(asset, ['thumbnail', 'small'])
          const isSelected = selectedAssetIdSet.has(asset.id)
          const assetIndex = visibleIndexById.get(asset.id) ?? idx
          const dragIds = isSelected ? selectedAssetIds : [asset.id]
          const { basename, folder } = splitAssetFilename(asset.filename)

          return (
            <div
              key={`asset:${asset.id}`}
              data-asset-card='true'
              data-asset-id={asset.id}
              tabIndex={0}
              role='button'
              aria-label={isSelected ? `${basename}, selected` : basename}
              aria-pressed={isSelected}
              className={cn(
                'group relative flex h-full cursor-pointer flex-col rounded-lg border bg-card',
                'border-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2'
              )}
              onClick={(event) =>
                handleAssetClick(asset.id, assetIndex >= 0 ? assetIndex : idx, event)
              }
              onDoubleClick={() => openPreviewAt(asset.id)}
              onContextMenu={(event) =>
                onContextMenuAsset(event, entry, assetIndex >= 0 ? assetIndex : idx)
              }
              onFocus={() => setFocusedAssetId(asset.id)}
              onBlur={() => setFocusedAssetId(null)}
              onKeyDown={(event) => {
                const index = assetIndex >= 0 ? assetIndex : idx
                if (event.key === ' ' || event.key === 'Spacebar') {
                  event.preventDefault()
                  handleAssetClick(asset.id, index, event as unknown as React.MouseEvent)
                } else if (event.key === 'Enter') {
                  // stopPropagation keeps the manager's global Enter
                  // shortcut from previewing a stale selection instead.
                  event.preventDefault()
                  event.stopPropagation()
                  handleAssetClick(asset.id, index, event as unknown as React.MouseEvent)
                  openPreviewAt(asset.id)
                }
              }}
            >
              {isSelected && (
                <span className='pointer-events-none absolute left-1.5 top-1/2 z-20 h-1.5 w-1.5 -translate-y-1/2 rounded-full bg-primary/80' />
              )}
              <a
                className='absolute right-2 top-2 z-20 rounded-md bg-background/90 p-1.5 text-muted-foreground opacity-0 shadow-sm transition-opacity hover:text-foreground focus:opacity-100 group-hover:opacity-100'
                href={getAssetDownloadPath(asset)}
                download={basename}
                aria-label={`Download original file ${basename}`}
                title='Download original'
                onClick={(event) => event.stopPropagation()}
                onDoubleClick={(event) => event.stopPropagation()}
              >
                <Download className='h-4 w-4' />
              </a>
              <div
                className='relative block h-40 w-full overflow-hidden bg-muted'
                draggable
                onMouseEnter={(event) => {
                  if (previewPath) {
                    scheduleHoverPreview(
                      asset,
                      previewPath,
                      basename,
                      folder,
                      event.clientX,
                      event.clientY
                    )
                  }
                }}
                onMouseLeave={clearHoverPreview}
                onDragStart={(event) => {
                  event.dataTransfer.setData(
                    DRAG_ASSETS_DATA_TYPE,
                    JSON.stringify(dragIds)
                  )
                }}
              >
                {previewPath ? (
                  <img
                    src={previewPath}
                    alt={asset.filename}
                    className='h-full w-full object-cover'
                    loading='lazy'
                    decoding='async'
                  />
                ) : (
                  <div className='flex h-full items-center justify-center text-muted-foreground'>
                    <ImageIcon className='h-8 w-8' />
                  </div>
                )}
              </div>
              <div className='p-3 text-sm'>
                <p className='truncate font-medium'>{basename}</p>
                <div className='mt-0.5 flex items-center justify-between gap-2 text-xs text-muted-foreground'>
                  <span className='truncate'>{formatBytes(asset.size)}</span>
                  <span className='shrink-0'>{formatUpdatedDate(asset)}</span>
                </div>
              </div>
            </div>
          )
        })}
        </div>
        {virtualized && <div style={{ height: (totalRows - endRow) * rowPitch }} />}
      </div>
    </div>
  )
}
