import { useLiveQuery } from 'dexie-react-hooks'
import {
  FolderOpen,
  Image as ImageIcon,
  RefreshCw,
  Trash2,
  Upload,
  WifiOff,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { ConfigDrawer } from '@/components/config-drawer'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { Search } from '@/components/search'
import { ThemeSwitch } from '@/components/theme-switch'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { db } from '@/features/sync/local-db'
import { toBrowserDateTime, toRelativeTime } from '@/lib/date-time'
import { cn } from '@/lib/utils'
import { type Asset, useAssets, useDeleteAssets, useUpdateAssetFilename, useUploadAsset } from './api'
import { optimizeImageForUpload } from './media-optimizer'
import { buildAssetFilename, splitAssetFilename } from './media-utils'
import {
  enqueueMediaDelete,
  enqueueMediaMove,
  enqueueMediaUpload,
  processMediaQueue,
} from './offline-media-queue'

type FolderEntry = { type: 'folder'; path: string; name: string }
type AssetEntry = { type: 'asset'; asset: Asset }
type FileManagerEntry = FolderEntry | AssetEntry

type ContextMenuState =
  | { open: false; x: number; y: number }
  | { open: true; x: number; y: number; entry: FileManagerEntry }

export function MediaManager() {
  const [searchTerm, setSearchTerm] = useState('')
  const [currentPath, setCurrentPath] = useState('')
  const [targetFolder, setTargetFolder] = useState('')
  const [quality, setQuality] = useState(82)
  const [maxDimension, setMaxDimension] = useState(2048)
  const [selectedAssetIds, setSelectedAssetIds] = useState<string[]>([])
  const [anchorIndex, setAnchorIndex] = useState<number | null>(null)
  const [isDraggingFiles, setIsDraggingFiles] = useState(false)
  const [contextMenu, setContextMenu] = useState<ContextMenuState>({ open: false, x: 0, y: 0 })
  const fileInputRef = useRef<HTMLInputElement>(null)

  const assetsQuery = useAssets()
  const uploadMutation = useUploadAsset()
  const updateFilenameMutation = useUpdateAssetFilename()
  const deleteAssetsMutation = useDeleteAssets()
  const pendingMediaCount = useLiveQuery(
    async () => db.mediaQueue.where('status').equals('pending').count(),
    [],
    0
  )

  const pathSegments = currentPath.split('/').filter(Boolean)
  const breadcrumbPaths = pathSegments.map((_, idx) => pathSegments.slice(0, idx + 1).join('/'))

  const assets = assetsQuery.data ?? []
  const filteredAssets = useMemo(() => {
    const q = searchTerm.trim().toLowerCase()
    return q ? assets.filter((asset) => asset.filename.toLowerCase().includes(q)) : assets
  }, [assets, searchTerm])

  const entries = useMemo<FileManagerEntry[]>(() => {
    const subfolders = new Set<string>()
    const directAssets: Asset[] = []

    for (const asset of filteredAssets) {
      const { folder } = splitAssetFilename(asset.filename)
      const folderParts = folder.split('/').filter(Boolean)
      const currentParts = currentPath.split('/').filter(Boolean)

      let isUnderCurrent = true
      for (let i = 0; i < currentParts.length; i++) {
        if (folderParts[i] !== currentParts[i]) {
          isUnderCurrent = false
          break
        }
      }
      if (!isUnderCurrent) continue

      if (folderParts.length === currentParts.length) {
        directAssets.push(asset)
        continue
      }

      const nextSegment = folderParts[currentParts.length]
      if (!nextSegment) continue
      const path = [...currentParts, nextSegment].join('/')
      subfolders.add(path)
    }

    const folderEntries: FolderEntry[] = [...subfolders]
      .sort((a, b) => a.localeCompare(b))
      .map((path) => ({ type: 'folder', path, name: path.split('/').at(-1) ?? path }))

    const assetEntries: AssetEntry[] = directAssets
      .sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''))
      .map((asset) => ({ type: 'asset', asset }))

    return [...folderEntries, ...assetEntries]
  }, [filteredAssets, currentPath])

  const visibleAssetIds = entries
    .filter((entry): entry is AssetEntry => entry.type === 'asset')
    .map((entry) => entry.asset.id)

  const closeContextMenu = () => setContextMenu({ open: false, x: 0, y: 0 })

  useEffect(() => {
    const onClick = () => closeContextMenu()
    window.addEventListener('click', onClick)
    return () => window.removeEventListener('click', onClick)
  }, [])

  const replayQueuedMedia = async () => {
    if (!navigator.onLine) return
    try {
      await processMediaQueue({
        upload: async (payload) => {
          await uploadMutation.mutateAsync(payload)
        },
        move: async ({ assetId, filename }) => {
          await updateFilenameMutation.mutateAsync({ id: assetId, filename })
        },
        deleteAssets: async ({ ids }) => {
          await deleteAssetsMutation.mutateAsync(ids)
        },
      })
      await assetsQuery.refetch()
    } catch {
      toast.error('Some offline media tasks remain queued')
    }
  }

  useEffect(() => {
    replayQueuedMedia()
    const onOnline = () => {
      replayQueuedMedia()
    }
    window.addEventListener('online', onOnline)
    return () => window.removeEventListener('online', onOnline)
  }, [])

  const queueAwareUpload = async (files: File[]) => {
    for (const file of files) {
      if (!file.type.startsWith('image/')) continue
      const optimized = await optimizeImageForUpload({
        file,
        folderPath: currentPath,
        quality: quality / 100,
        maxDimension,
      })
      if (!navigator.onLine) {
        await enqueueMediaUpload(optimized)
        continue
      }
      try {
        await uploadMutation.mutateAsync(optimized)
      } catch {
        await enqueueMediaUpload(optimized)
      }
    }
    await assetsQuery.refetch()
  }

  const moveAssetsToFolder = async (assetIds: string[], folderPath: string) => {
    const targets = assets.filter((asset) => assetIds.includes(asset.id))
    for (const asset of targets) {
      const { basename } = splitAssetFilename(asset.filename)
      const filename = buildAssetFilename(folderPath, basename)
      if (!navigator.onLine) {
        await enqueueMediaMove({ assetId: asset.id, filename })
        continue
      }
      try {
        await updateFilenameMutation.mutateAsync({ id: asset.id, filename })
      } catch {
        await enqueueMediaMove({ assetId: asset.id, filename })
      }
    }
    await assetsQuery.refetch()
  }

  const deleteAssetsByIds = async (ids: string[]) => {
    if (ids.length === 0) return
    if (!navigator.onLine) {
      await enqueueMediaDelete({ ids })
      setSelectedAssetIds((prev) => prev.filter((id) => !ids.includes(id)))
      toast.success('Delete queued for offline sync')
      return
    }
    try {
      await deleteAssetsMutation.mutateAsync(ids)
    } catch {
      await enqueueMediaDelete({ ids })
    }
    setSelectedAssetIds((prev) => prev.filter((id) => !ids.includes(id)))
    await assetsQuery.refetch()
  }

  const handleAssetClick = (assetId: string, index: number, event: React.MouseEvent) => {
    if (event.shiftKey && anchorIndex !== null) {
      const start = Math.min(anchorIndex, index)
      const end = Math.max(anchorIndex, index)
      const range = visibleAssetIds.slice(start, end + 1)
      setSelectedAssetIds((prev) => [...new Set([...prev, ...range])])
      return
    }

    if (event.metaKey || event.ctrlKey) {
      setSelectedAssetIds((prev) =>
        prev.includes(assetId) ? prev.filter((id) => id !== assetId) : [...prev, assetId]
      )
      setAnchorIndex(index)
      return
    }

    setSelectedAssetIds([assetId])
    setAnchorIndex(index)
  }

  const onGalleryDrop: React.DragEventHandler<HTMLDivElement> = async (event) => {
    event.preventDefault()
    setIsDraggingFiles(false)
    const files = Array.from(event.dataTransfer.files ?? [])
    if (files.length > 0) {
      await queueAwareUpload(files)
      return
    }
  }

  const onFolderDrop = async (folderPath: string, event: React.DragEvent) => {
    event.preventDefault()
    const raw = event.dataTransfer.getData('application/x-edgecms-assets')
    if (!raw) return
    const draggedIds = JSON.parse(raw) as string[]
    await moveAssetsToFolder(draggedIds, folderPath)
  }

  const formatUploadedDate = (value?: string) => (value ? toRelativeTime(value) : '—')

  return (
    <>
      <Header fixed>
        <Search />
        <div className='ms-auto flex items-center space-x-4'>
          <ThemeSwitch />
          <ConfigDrawer />
          <ProfileDropdown />
        </div>
      </Header>

      <Main
        className='flex flex-1 flex-col gap-4 sm:gap-6'
        onDragOver={(event) => {
          event.preventDefault()
          if (event.dataTransfer.types.includes('Files')) setIsDraggingFiles(true)
        }}
        onDragLeave={() => setIsDraggingFiles(false)}
        onDrop={onGalleryDrop}
      >
        <div className='flex flex-wrap items-end justify-between gap-3'>
          <div>
            <h2 className='text-2xl font-bold tracking-tight'>Media File Manager</h2>
            <p className='text-muted-foreground'>
              Full-page drag and drop upload, shift multiselect, right-click actions, offline sync.
            </p>
          </div>
          <div className='flex items-center gap-2'>
            {!navigator.onLine && (
              <Badge variant='destructive' className='gap-1'>
                <WifiOff className='h-3.5 w-3.5' />
                Offline
              </Badge>
            )}
            <Badge variant='secondary'>{pendingMediaCount} queued</Badge>
            <Button
              variant='destructive'
              onClick={() => deleteAssetsByIds(selectedAssetIds)}
              disabled={selectedAssetIds.length === 0}
            >
              <Trash2 className='mr-2 h-4 w-4' />
              Delete Selected
            </Button>
            <Button variant='outline' onClick={replayQueuedMedia} disabled={!navigator.onLine}>
              <RefreshCw className='mr-2 h-4 w-4' />
              Sync
            </Button>
          </div>
        </div>

        <Card>
          <CardContent className='space-y-4 p-4'>
            <div className='flex flex-wrap items-center gap-2 text-sm'>
              <Button size='sm' variant={currentPath === '' ? 'default' : 'outline'} onClick={() => setCurrentPath('')}>
                root
              </Button>
              {breadcrumbPaths.map((path) => (
                <Button key={path} size='sm' variant={path === currentPath ? 'default' : 'outline'} onClick={() => setCurrentPath(path)}>
                  {path.split('/').at(-1)}
                </Button>
              ))}
            </div>

            <div className='grid gap-2 md:grid-cols-[1fr_240px_220px_160px]'>
              <Input
                value={searchTerm}
                onChange={(event) => setSearchTerm(event.target.value)}
                placeholder='Search files or folders'
              />
              <Input
                value={targetFolder}
                onChange={(event) => setTargetFolder(event.target.value)}
                placeholder='target/folder'
              />
              <Input
                type='range'
                min={40}
                max={95}
                step={1}
                value={quality}
                onChange={(event) => setQuality(Number(event.target.value))}
                title={`Quality ${quality}%`}
              />
              <Button type='button' onClick={() => fileInputRef.current?.click()}>
                <Upload className='mr-2 h-4 w-4' />
                Select files
              </Button>
            </div>
            <input
              ref={fileInputRef}
              type='file'
              accept='image/*'
              multiple
              className='hidden'
              onChange={(event) => {
                queueAwareUpload(Array.from(event.target.files ?? []))
                event.currentTarget.value = ''
              }}
            />

            <div
              className='rounded-md border border-dashed p-3 text-sm text-muted-foreground'
              onDragOver={(event) => event.preventDefault()}
              onDrop={async (event) => {
                event.preventDefault()
                const raw = event.dataTransfer.getData('application/x-edgecms-assets')
                if (!raw || !targetFolder.trim()) return
                const ids = JSON.parse(raw) as string[]
                await moveAssetsToFolder(ids, targetFolder)
              }}
            >
              Drag selected files here to move into: <span className='font-medium'>{targetFolder || '(set target folder)'}</span>
            </div>

            <div className='grid gap-3 sm:grid-cols-2 lg:grid-cols-4'>
              {entries.map((entry, idx) => {
                if (entry.type === 'folder') {
                  return (
                    <button
                      key={`folder:${entry.path}`}
                      type='button'
                      className='rounded-lg border bg-card p-3 text-left hover:bg-muted/50'
                      onClick={() => setCurrentPath(entry.path)}
                      onContextMenu={(event) => {
                        event.preventDefault()
                        setContextMenu({ open: true, x: event.clientX, y: event.clientY, entry })
                      }}
                      onDragOver={(event) => event.preventDefault()}
                      onDrop={(event) => onFolderDrop(entry.path, event)}
                    >
                      <div className='mb-2 flex items-center gap-2'>
                        <FolderOpen className='h-5 w-5 text-amber-500' />
                        <span className='truncate font-medium'>{entry.name}</span>
                      </div>
                      <p className='text-xs text-muted-foreground'>{entry.path}</p>
                    </button>
                  )
                }

                const asset = entry.asset
                const variant = asset.variants.find((v) => v.variant === 'medium') ?? asset.variants[0]
                const previewPath = variant
                  ? `/api/public/assets/${asset.id}/${variant.variant}.${variant.format}`
                  : ''
                const isSelected = selectedAssetIds.includes(asset.id)
                const assetIndex = visibleAssetIds.indexOf(asset.id)
                const dragIds = isSelected ? selectedAssetIds : [asset.id]

                return (
                  <div
                    key={`asset:${asset.id}`}
                    className={cn(
                      'overflow-hidden rounded-lg border bg-card',
                      isSelected ? 'border-primary shadow-sm' : 'border-border'
                    )}
                    draggable
                    onDragStart={(event) => {
                      event.dataTransfer.setData('application/x-edgecms-assets', JSON.stringify(dragIds))
                    }}
                    onContextMenu={(event) => {
                      event.preventDefault()
                      setContextMenu({ open: true, x: event.clientX, y: event.clientY, entry })
                    }}
                  >
                    <button
                      type='button'
                      className='block h-36 w-full bg-muted'
                      onClick={(event) => handleAssetClick(asset.id, assetIndex >= 0 ? assetIndex : idx, event)}
                    >
                      {previewPath ? (
                        <img
                          src={previewPath}
                          alt={asset.filename}
                          className='h-full w-full object-cover'
                          loading='lazy'
                        />
                      ) : (
                        <div className='flex h-full items-center justify-center text-muted-foreground'>
                          <ImageIcon className='h-8 w-8' />
                        </div>
                      )}
                    </button>
                    <div className='space-y-1 p-3 text-sm'>
                      <p className='truncate font-medium'>{splitAssetFilename(asset.filename).basename}</p>
                      <p className='truncate text-xs text-muted-foreground'>
                        {splitAssetFilename(asset.filename).folder || '/'}
                      </p>
                      <p
                        className='text-xs text-muted-foreground'
                        title={asset.createdAt ? (toBrowserDateTime(asset.createdAt) ?? undefined) : undefined}
                      >
                        Uploaded: {formatUploadedDate(asset.createdAt)}
                      </p>
                    </div>
                  </div>
                )
              })}
            </div>
          </CardContent>
        </Card>

        {isDraggingFiles && (
          <div className='pointer-events-none fixed inset-0 z-40 flex items-center justify-center bg-background/70 backdrop-blur-sm'>
            <div className='rounded-lg border border-dashed border-primary bg-card px-6 py-4 text-sm font-medium'>
              Drop images anywhere to upload into <span className='font-bold'>{currentPath || 'root'}</span>
            </div>
          </div>
        )}

        {contextMenu.open && (
          <div
            className='fixed z-50 min-w-48 rounded-md border bg-popover p-1 text-sm shadow-md'
            style={{ left: contextMenu.x, top: contextMenu.y }}
          >
            {contextMenu.entry.type === 'folder' ? (
              <>
                <button
                  type='button'
                  className='w-full rounded px-2 py-1 text-left hover:bg-muted'
                  onClick={() => setCurrentPath(contextMenu.entry.path)}
                >
                  Open Folder
                </button>
                <button
                  type='button'
                  className='w-full rounded px-2 py-1 text-left hover:bg-muted'
                  onClick={async () => {
                    if (selectedAssetIds.length === 0) return
                    await moveAssetsToFolder(selectedAssetIds, contextMenu.entry.path)
                    closeContextMenu()
                  }}
                >
                  Move Selected Here
                </button>
              </>
            ) : (
              <>
                <button
                  type='button'
                  className='w-full rounded px-2 py-1 text-left hover:bg-muted'
                  onClick={() => {
                    const variant =
                      contextMenu.entry.asset.variants.find((v) => v.variant === 'large') ??
                      contextMenu.entry.asset.variants[0]
                    if (!variant) return
                    window.open(
                      `/api/public/assets/${contextMenu.entry.asset.id}/${variant.variant}.${variant.format}`,
                      '_blank'
                    )
                    closeContextMenu()
                  }}
                >
                  Open Preview
                </button>
                <button
                  type='button'
                  className='w-full rounded px-2 py-1 text-left hover:bg-muted'
                  onClick={() => {
                    setCurrentPath(splitAssetFilename(contextMenu.entry.asset.filename).folder)
                    closeContextMenu()
                  }}
                >
                  Open Containing Folder
                </button>
                <button
                  type='button'
                  className='w-full rounded px-2 py-1 text-left hover:bg-muted'
                  onClick={async () => {
                    if (!targetFolder.trim()) return
                    await moveAssetsToFolder([contextMenu.entry.asset.id], targetFolder)
                    closeContextMenu()
                  }}
                >
                  Move to Target Folder
                </button>
                <button
                  type='button'
                  className='w-full rounded px-2 py-1 text-left text-destructive hover:bg-muted'
                  onClick={async () => {
                    await deleteAssetsByIds([contextMenu.entry.asset.id])
                    closeContextMenu()
                  }}
                >
                  Delete
                </button>
              </>
            )}
          </div>
        )}
      </Main>
    </>
  )
}
