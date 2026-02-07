import { useLiveQuery } from 'dexie-react-hooks'
import {
  ArrowUpDown,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  FolderPlus,
  FolderOpen,
  Image as ImageIcon,
  LayoutGrid,
  Link as LinkIcon,
  List,
  RefreshCw,
  SlidersHorizontal,
  Trash2,
  Upload,
  WifiOff,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
import {
  type Asset,
  useAssets,
  useDeleteAssets,
  useUpdateAssetFilename,
  useUploadAsset,
} from './api'
import {
  type AssetSortBy,
  filterAssetsForManager,
  getMimeCategoryOptions,
  type SortDirection,
  sortAssetsForManager,
  summarizeAssets,
} from './media-manager-utils'
import { optimizeImageForUpload } from './media-optimizer'
import {
  buildAssetFilename,
  formatBytes,
  normalizeFolderPath,
  splitAssetFilename,
} from './media-utils'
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

type MediaActivityStatus = 'success' | 'queued' | 'error'

type MediaActivity = {
  id: string
  title: string
  detail: string
  status: MediaActivityStatus
  createdAt: string
}

const MAX_UPLOAD_SIZE_BYTES = 25 * 1024 * 1024
const MAX_UPLOAD_BATCH_SIZE = 50
const MAX_ACTIVITY_ITEMS = 12

export function MediaManager() {
  const [searchTerm, setSearchTerm] = useState('')
  const [currentPath, setCurrentPath] = useState('')
  const [targetFolder, setTargetFolder] = useState('')
  const [newFolderName, setNewFolderName] = useState('')
  const [showQualitySettings, setShowQualitySettings] = useState(false)
  const [quality, setQuality] = useState(82)
  const [maxDimension] = useState(2048)
  const [selectedAssetIds, setSelectedAssetIds] = useState<string[]>([])
  const [selectedFolderPath, setSelectedFolderPath] = useState<string | null>(null)
  const [anchorIndex, setAnchorIndex] = useState<number | null>(null)
  const [isDraggingFiles, setIsDraggingFiles] = useState(false)
  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator === 'undefined' ? true : navigator.onLine
  )
  const [isSyncingQueue, setIsSyncingQueue] = useState(false)
  const [activityLog, setActivityLog] = useState<MediaActivity[]>([])
  const [previewAssetId, setPreviewAssetId] = useState<string | null>(null)
  const [contextMenu, setContextMenu] = useState<ContextMenuState>({ open: false, x: 0, y: 0 })
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid')
  const [sortBy, setSortBy] = useState<AssetSortBy>('uploadedAt')
  const [sortDirection, setSortDirection] = useState<SortDirection>('desc')
  const [mimeCategoryFilter, setMimeCategoryFilter] = useState('all')
  const [customFolders, setCustomFolders] = useState<string[]>(() => {
    if (typeof window === 'undefined') return []
    try {
      const raw = window.localStorage.getItem('edgecms:media-manager:folders')
      const parsed = raw ? (JSON.parse(raw) as string[]) : []
      return Array.isArray(parsed) ? parsed.filter(Boolean) : []
    } catch {
      return []
    }
  })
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
  const breadcrumbItems = useMemo(
    () => [
      { label: 'root', path: '' },
      ...pathSegments.map((_, idx) => {
        const path = pathSegments.slice(0, idx + 1).join('/')
        return { label: pathSegments[idx] ?? path, path }
      }),
    ],
    [pathSegments]
  )

  const assets = assetsQuery.data ?? []
  const mimeCategoryOptions = useMemo(() => getMimeCategoryOptions(assets), [assets])
  const filteredAssets = useMemo(
    () => filterAssetsForManager(assets, searchTerm, mimeCategoryFilter),
    [assets, searchTerm, mimeCategoryFilter]
  )
  const sortedAssets = useMemo(
    () => sortAssetsForManager(filteredAssets, sortBy, sortDirection),
    [filteredAssets, sortBy, sortDirection]
  )
  const normalizedSearchTerm = searchTerm.trim().toLowerCase()

  const entries = useMemo<FileManagerEntry[]>(() => {
    const subfolders = new Set<string>()
    const directAssets: Asset[] = []

    const currentParts = currentPath.split('/').filter(Boolean)
    const folderPool = new Set<string>(customFolders)

    for (const asset of assets) {
      const { folder } = splitAssetFilename(asset.filename)
      if (folder) folderPool.add(folder)
    }

    for (const folder of folderPool) {
      const folderParts = folder.split('/').filter(Boolean)
      let isUnderCurrent = true
      for (let i = 0; i < currentParts.length; i++) {
        if (folderParts[i] !== currentParts[i]) {
          isUnderCurrent = false
          break
        }
      }
      if (!isUnderCurrent) continue

      const nextSegment = folderParts[currentParts.length]
      if (!nextSegment) continue
      const path = [...currentParts, nextSegment].join('/')
      subfolders.add(path)
    }

    for (const asset of sortedAssets) {
      const { folder } = splitAssetFilename(asset.filename)
      if (folder !== currentPath) continue
      directAssets.push(asset)
    }

    const folderEntries: FolderEntry[] = [...subfolders]
      .sort((a, b) => a.localeCompare(b))
      .map((path): FolderEntry => {
        const segments = path.split('/')
        return { type: 'folder', path, name: segments[segments.length - 1] ?? path }
      })
      .filter((entry) => {
        if (!normalizedSearchTerm) return true
        return (
          entry.name.toLowerCase().includes(normalizedSearchTerm) ||
          entry.path.toLowerCase().includes(normalizedSearchTerm)
        )
      })

    const assetEntries: AssetEntry[] = directAssets.map((asset) => ({ type: 'asset', asset }))

    return [...folderEntries, ...assetEntries]
  }, [assets, sortedAssets, currentPath, customFolders, normalizedSearchTerm])

  const visibleAssetIds = entries
    .filter((entry): entry is AssetEntry => entry.type === 'asset')
    .map((entry) => entry.asset.id)

  const closeContextMenu = useCallback(() => setContextMenu({ open: false, x: 0, y: 0 }), [])
  const visibleAssets = entries
    .filter((entry): entry is AssetEntry => entry.type === 'asset')
    .map((entry) => entry.asset)
  const librarySummary = useMemo(() => summarizeAssets(assets), [assets])
  const visibleSummary = useMemo(() => summarizeAssets(visibleAssets), [visibleAssets])
  const selectedAssets = useMemo(
    () => assets.filter((asset) => selectedAssetIds.includes(asset.id)),
    [assets, selectedAssetIds]
  )
  const selectedSummary = useMemo(() => summarizeAssets(selectedAssets), [selectedAssets])
  const previewIndex = previewAssetId
    ? visibleAssets.findIndex((asset) => asset.id === previewAssetId)
    : -1
  const previewAsset = previewIndex >= 0 ? visibleAssets[previewIndex] : null

  const getPreviewPath = (asset: Asset, preferred: string[] = ['large', 'medium']) => {
    const variant =
      preferred.map((key) => asset.variants.find((v) => v.variant === key)).find(Boolean) ??
      asset.variants[0]
    if (!variant) return ''
    return `/api/public/assets/${asset.id}/${variant.variant}.${variant.format}`
  }

  const getAssetSizeLabel = (asset: Asset) => {
    const sizedVariant =
      asset.variants.find((v) => v.variant === 'large' && v.width && v.height) ??
      asset.variants.find((v) => v.variant === 'medium' && v.width && v.height) ??
      asset.variants.find((v) => v.width && v.height)
    if (!sizedVariant?.width || !sizedVariant?.height) return 'Image size: unknown'
    return `Image size: ${sizedVariant.width} × ${sizedVariant.height}`
  }

  const recordActivity = useCallback((activity: Omit<MediaActivity, 'id' | 'createdAt'>) => {
    const next: MediaActivity = {
      ...activity,
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      createdAt: new Date().toISOString(),
    }
    setActivityLog((prev) => [next, ...prev].slice(0, MAX_ACTIVITY_ITEMS))
  }, [])

  const getActivityBadgeVariant = (
    status: MediaActivityStatus
  ): 'outline' | 'secondary' | 'destructive' => {
    if (status === 'error') return 'destructive'
    if (status === 'queued') return 'secondary'
    return 'outline'
  }

  const persistFolders = (nextFolders: string[]) => {
    setCustomFolders(nextFolders)
    if (typeof window === 'undefined') return
    window.localStorage.setItem('edgecms:media-manager:folders', JSON.stringify(nextFolders))
  }

  const addFolder = () => {
    const nextSegment = normalizeFolderPath(newFolderName)
    if (!nextSegment) {
      toast.error('Enter a folder name first')
      return
    }
    const nextPath = normalizeFolderPath(
      currentPath ? `${currentPath}/${nextSegment}` : nextSegment
    )
    if (!nextPath) return
    if (customFolders.includes(nextPath)) {
      toast.info('Folder already exists')
      setCurrentPath(nextPath)
      return
    }
    persistFolders([...customFolders, nextPath])
    setCurrentPath(nextPath)
    setNewFolderName('')
    recordActivity({
      title: 'Folder created',
      detail: nextPath,
      status: 'success',
    })
  }

  const openPreviewAt = (assetId: string) => setPreviewAssetId(assetId)

  const goPreview = useCallback(
    (direction: -1 | 1) => {
      if (previewIndex < 0) return
      const nextIndex = previewIndex + direction
      if (nextIndex < 0 || nextIndex >= visibleAssets.length) return
      setPreviewAssetId(visibleAssets[nextIndex]?.id ?? null)
    },
    [previewIndex, visibleAssets]
  )

  const deleteAssetsByIds = useCallback(
    async (ids: string[]) => {
      if (ids.length === 0) return
      if (!isOnline) {
        await enqueueMediaDelete({ ids })
        setSelectedAssetIds((prev) => prev.filter((id) => !ids.includes(id)))
        toast.success('Delete queued for offline sync')
        recordActivity({
          title: 'Delete queued',
          detail: `${ids.length} asset${ids.length === 1 ? '' : 's'} queued for deletion`,
          status: 'queued',
        })
        return
      }
      try {
        await deleteAssetsMutation.mutateAsync(ids)
        recordActivity({
          title: 'Delete completed',
          detail: `${ids.length} asset${ids.length === 1 ? '' : 's'} deleted`,
          status: 'success',
        })
      } catch {
        await enqueueMediaDelete({ ids })
        recordActivity({
          title: 'Delete queued',
          detail: `${ids.length} asset${ids.length === 1 ? '' : 's'} queued for deletion`,
          status: 'queued',
        })
      }
      setSelectedAssetIds((prev) => prev.filter((id) => !ids.includes(id)))
      await assetsQuery.refetch()
    },
    [assetsQuery, deleteAssetsMutation, isOnline, recordActivity]
  )

  useEffect(() => {
    const onClick = () => closeContextMenu()
    window.addEventListener('click', onClick)
    return () => window.removeEventListener('click', onClick)
  }, [closeContextMenu])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!previewAssetId) return
      if (event.key === 'Escape') {
        setPreviewAssetId(null)
        return
      }
      if (event.key === 'ArrowLeft') {
        event.preventDefault()
        goPreview(-1)
      }
      if (event.key === 'ArrowRight') {
        event.preventDefault()
        goPreview(1)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [previewAssetId, goPreview])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return
      }
      if (previewAssetId) return
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'a') {
        event.preventDefault()
        setSelectedAssetIds(visibleAssetIds)
        setSelectedFolderPath(null)
        return
      }
      if (event.key === 'Delete' || event.key === 'Backspace') {
        if (selectedAssetIds.length === 0) return
        event.preventDefault()
        void deleteAssetsByIds(selectedAssetIds)
        return
      }
      if (event.key === 'Enter') {
        if (selectedFolderPath) {
          event.preventDefault()
          setCurrentPath(selectedFolderPath)
          setSelectedFolderPath(null)
          return
        }
        if (selectedAssetIds.length === 1) {
          event.preventDefault()
          setPreviewAssetId(selectedAssetIds[0] ?? null)
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [deleteAssetsByIds, previewAssetId, selectedAssetIds, selectedFolderPath, visibleAssetIds])

  useEffect(() => {
    setSelectedAssetIds((prev) => prev.filter((id) => assets.some((asset) => asset.id === id)))
  }, [assets])

  const replayQueuedMedia = useCallback(
    async (silent = false) => {
      if (!isOnline) return
      const pendingBefore = await db.mediaQueue.where('status').equals('pending').count()
      if (pendingBefore === 0) {
        if (!silent) toast.info('No queued media operations')
        return
      }

      setIsSyncingQueue(true)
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
        recordActivity({
          title: 'Queue sync completed',
          detail: `${pendingBefore} queued operation${pendingBefore === 1 ? '' : 's'} processed`,
          status: 'success',
        })
      } catch {
        recordActivity({
          title: 'Queue sync failed',
          detail: 'Some offline tasks remain pending',
          status: 'error',
        })
        toast.error('Some offline media tasks remain queued')
      } finally {
        setIsSyncingQueue(false)
      }
    },
    [
      assetsQuery,
      deleteAssetsMutation,
      isOnline,
      recordActivity,
      updateFilenameMutation,
      uploadMutation,
    ]
  )

  useEffect(() => {
    setIsOnline(typeof navigator === 'undefined' ? true : navigator.onLine)
    const onOnline = () => {
      setIsOnline(true)
      void replayQueuedMedia(true)
    }
    const onOffline = () => {
      setIsOnline(false)
    }
    window.addEventListener('online', onOnline)
    window.addEventListener('offline', onOffline)
    return () => {
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', onOffline)
    }
  }, [replayQueuedMedia])

  useEffect(() => {
    void replayQueuedMedia(true)
  }, [replayQueuedMedia])

  const queueAwareUpload = async (files: File[]) => {
    const uploadBatch = files.slice(0, MAX_UPLOAD_BATCH_SIZE)
    if (files.length > MAX_UPLOAD_BATCH_SIZE) {
      toast.info(
        `Upload batch limited to ${MAX_UPLOAD_BATCH_SIZE} files. ${files.length - MAX_UPLOAD_BATCH_SIZE} skipped.`
      )
    }

    let uploaded = 0
    let queued = 0
    let skipped = 0
    let failed = 0

    for (const file of uploadBatch) {
      if (!file.type.startsWith('image/') || file.size > MAX_UPLOAD_SIZE_BYTES) {
        skipped++
        continue
      }
      try {
        const optimized = await optimizeImageForUpload({
          file,
          folderPath: currentPath,
          quality: quality / 100,
          maxDimension,
        })
        if (!isOnline) {
          await enqueueMediaUpload(optimized)
          queued++
          continue
        }
        try {
          await uploadMutation.mutateAsync(optimized)
          uploaded++
        } catch {
          await enqueueMediaUpload(optimized)
          queued++
        }
      } catch {
        failed++
      }
    }

    if (uploaded > 0) {
      recordActivity({
        title: 'Upload completed',
        detail: `${uploaded} asset${uploaded === 1 ? '' : 's'} uploaded`,
        status: 'success',
      })
    }
    if (queued > 0) {
      recordActivity({
        title: 'Upload queued',
        detail: `${queued} asset${queued === 1 ? '' : 's'} queued for sync`,
        status: 'queued',
      })
    }
    if (failed > 0) {
      recordActivity({
        title: 'Upload failed',
        detail: `${failed} file${failed === 1 ? '' : 's'} failed processing`,
        status: 'error',
      })
      toast.error('Some files could not be processed')
    }

    if (uploaded > 0 || queued > 0) {
      toast.success(
        `Processed uploads: ${uploaded} uploaded, ${queued} queued${skipped > 0 ? `, ${skipped} skipped` : ''}`
      )
    } else if (skipped > 0) {
      toast.info(
        `No files uploaded. ${skipped} skipped (non-image files or files above ${formatBytes(MAX_UPLOAD_SIZE_BYTES)}).`
      )
    }

    await assetsQuery.refetch()
  }

  const moveAssetsToFolder = async (assetIds: string[], folderPath: string) => {
    const normalizedFolder = normalizeFolderPath(folderPath)
    if (!customFolders.includes(normalizedFolder)) {
      if (normalizedFolder) {
        persistFolders([...customFolders, normalizedFolder])
      }
    }

    const targets = assets.filter((asset) => assetIds.includes(asset.id))
    let moved = 0
    let queued = 0

    for (const asset of targets) {
      const { basename } = splitAssetFilename(asset.filename)
      const filename = buildAssetFilename(normalizedFolder, basename)
      if (filename === asset.filename) continue
      if (!isOnline) {
        await enqueueMediaMove({ assetId: asset.id, filename })
        queued++
        continue
      }
      try {
        await updateFilenameMutation.mutateAsync({ id: asset.id, filename })
        moved++
      } catch {
        await enqueueMediaMove({ assetId: asset.id, filename })
        queued++
      }
    }

    if (moved > 0) {
      recordActivity({
        title: 'Move completed',
        detail: `${moved} asset${moved === 1 ? '' : 's'} moved to ${normalizedFolder || 'root'}`,
        status: 'success',
      })
    }
    if (queued > 0) {
      recordActivity({
        title: 'Move queued',
        detail: `${queued} asset${queued === 1 ? '' : 's'} queued to move to ${normalizedFolder || 'root'}`,
        status: 'queued',
      })
    }

    await assetsQuery.refetch()
  }

  const handleAssetClick = (assetId: string, index: number, event: React.MouseEvent) => {
    setSelectedFolderPath(null)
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

  const handleFolderClick = (folderPath: string) => {
    setSelectedFolderPath(folderPath)
    setSelectedAssetIds([])
    setAnchorIndex(null)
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
    let draggedIds: string[] = []
    try {
      const parsed = JSON.parse(raw) as unknown
      if (Array.isArray(parsed)) {
        draggedIds = parsed.filter((value): value is string => typeof value === 'string')
      }
    } catch {
      toast.error('Could not resolve dragged assets')
      return
    }
    if (draggedIds.length === 0) return
    const normalizedTarget = normalizeFolderPath(folderPath)
    const movableIds = draggedIds.filter((id) => {
      const asset = assets.find((candidate) => candidate.id === id)
      if (!asset) return false
      return splitAssetFilename(asset.filename).folder !== normalizedTarget
    })
    if (movableIds.length === 0) return
    await moveAssetsToFolder(movableIds, normalizedTarget)
  }

  const moveSelectedToTargetFolder = async () => {
    if (selectedAssetIds.length === 0) {
      toast.info('Select one or more assets first')
      return
    }
    const normalizedTarget = normalizeFolderPath(targetFolder)
    if (!normalizedTarget) {
      toast.error('Set target folder first')
      return
    }
    await moveAssetsToFolder(selectedAssetIds, normalizedTarget)
  }

  const moveContextAssetToTargetFolder = async (assetId: string) => {
    const normalizedTarget = normalizeFolderPath(targetFolder)
    if (!normalizedTarget) {
      toast.error('Set target folder first')
      return
    }
    const idsToMove =
      selectedAssetIds.includes(assetId) && selectedAssetIds.length > 0 ? selectedAssetIds : [assetId]
    await moveAssetsToFolder(idsToMove, normalizedTarget)
  }

  const clearSelection = () => {
    setSelectedAssetIds([])
    setSelectedFolderPath(null)
    setAnchorIndex(null)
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
              Enterprise controls for upload governance, bulk operations, filtering, and offline
              queue recovery.
            </p>
          </div>
          <div className='flex flex-wrap items-center gap-2'>
            {isOnline ? (
              <Badge variant='outline' className='gap-1'>
                <CheckCircle2 className='h-3.5 w-3.5 text-emerald-600' />
                Online
              </Badge>
            ) : (
              <Badge variant='destructive' className='gap-1'>
                <WifiOff className='h-3.5 w-3.5' />
                Offline
              </Badge>
            )}
            <Badge variant='secondary'>{pendingMediaCount} queued</Badge>
            <Badge variant='outline'>{selectedSummary.count} selected</Badge>
            <Button
              variant='outline'
              onClick={() => void replayQueuedMedia()}
              disabled={!isOnline || isSyncingQueue}
              size='sm'
            >
              <RefreshCw className={cn('h-4 w-4', isSyncingQueue && 'animate-spin')} />
              Sync Queue
            </Button>
            <Button
              variant='destructive'
              onClick={() => void deleteAssetsByIds(selectedAssetIds)}
              disabled={selectedAssetIds.length === 0}
              size='sm'
            >
              <Trash2 className='h-4 w-4' />
              Delete Selected
            </Button>
          </div>
        </div>

        <Card>
          <CardContent className='space-y-4 p-4'>
            <div className='flex flex-wrap items-center gap-2 text-sm text-muted-foreground'>
              {breadcrumbItems.map((item, index) => (
                <a
                  key={item.path || 'root'}
                  href={item.path ? `#${item.path}` : '#root'}
                  onClick={(event) => {
                    event.preventDefault()
                    setCurrentPath(item.path)
                    setSelectedFolderPath(null)
                  }}
                  className={cn(
                    'inline-flex items-center rounded px-2 py-1 hover:bg-muted',
                    item.path === currentPath
                      ? 'font-medium text-foreground'
                      : 'text-muted-foreground'
                  )}
                  onDragOver={(event) => {
                    if (!event.dataTransfer.types.includes('application/x-edgecms-assets')) return
                    event.preventDefault()
                  }}
                  onDrop={async (event) => {
                    await onFolderDrop(item.path, event)
                  }}
                >
                  {index > 0 && <span className='mr-2 text-muted-foreground/70'>/</span>}
                  {item.label}
                </a>
              ))}
            </div>

            <div className='grid gap-2 sm:grid-cols-2 xl:grid-cols-4'>
              <div className='rounded-md border bg-muted/20 p-3'>
                <p className='text-xs uppercase tracking-wide text-muted-foreground'>
                  Total library
                </p>
                <p className='mt-1 text-lg font-semibold'>{assets.length} assets</p>
                <p className='text-xs text-muted-foreground'>
                  {formatBytes(librarySummary.totalBytes)}
                </p>
              </div>
              <div className='rounded-md border bg-muted/20 p-3'>
                <p className='text-xs uppercase tracking-wide text-muted-foreground'>
                  Current folder
                </p>
                <p className='mt-1 text-lg font-semibold'>{visibleSummary.count} assets</p>
                <p className='text-xs text-muted-foreground'>
                  {formatBytes(visibleSummary.totalBytes)}
                </p>
              </div>
              <div className='rounded-md border bg-muted/20 p-3'>
                <p className='text-xs uppercase tracking-wide text-muted-foreground'>Selection</p>
                <p className='mt-1 text-lg font-semibold'>{selectedSummary.count} assets</p>
                <p className='text-xs text-muted-foreground'>
                  {formatBytes(selectedSummary.totalBytes)}
                </p>
              </div>
              <div className='rounded-md border bg-muted/20 p-3'>
                <p className='text-xs uppercase tracking-wide text-muted-foreground'>Path</p>
                <p className='mt-1 truncate text-lg font-semibold'>{currentPath || 'root'}</p>
                <p className='text-xs text-muted-foreground'>
                  Queued operations: {pendingMediaCount}
                </p>
              </div>
            </div>

            <div className='grid gap-2 lg:grid-cols-[minmax(0,1fr)_180px_180px_auto_auto]'>
              <Input
                value={searchTerm}
                onChange={(event) => setSearchTerm(event.target.value)}
                placeholder='Search filename, folder, or mime type'
              />
              <label className='sr-only' htmlFor='media-mime-filter'>
                Filter by media category
              </label>
              <select
                id='media-mime-filter'
                value={mimeCategoryFilter}
                onChange={(event) => setMimeCategoryFilter(event.target.value)}
                className='h-9 rounded-md border bg-background px-3 text-sm'
              >
                <option value='all'>All types</option>
                {mimeCategoryOptions.map((category) => (
                  <option key={category} value={category}>
                    {category}
                  </option>
                ))}
              </select>
              <label className='sr-only' htmlFor='media-sort-by'>
                Sort assets
              </label>
              <select
                id='media-sort-by'
                value={sortBy}
                onChange={(event) => setSortBy(event.target.value as AssetSortBy)}
                className='h-9 rounded-md border bg-background px-3 text-sm'
              >
                <option value='uploadedAt'>Uploaded date</option>
                <option value='filename'>Filename</option>
                <option value='size'>File size</option>
                <option value='mimeType'>MIME type</option>
              </select>
              <Button
                type='button'
                variant='outline'
                onClick={() => setSortDirection((prev) => (prev === 'asc' ? 'desc' : 'asc'))}
                size='icon'
                aria-label='Toggle sort direction'
                title={`Sort: ${sortDirection === 'asc' ? 'ascending' : 'descending'}`}
              >
                <ArrowUpDown className='h-4 w-4' />
              </Button>
              <div className='flex rounded-md border'>
                <Button
                  type='button'
                  variant={viewMode === 'grid' ? 'secondary' : 'ghost'}
                  className='rounded-r-none border-r'
                  onClick={() => setViewMode('grid')}
                  aria-label='Grid view'
                >
                  <LayoutGrid className='h-4 w-4' />
                </Button>
                <Button
                  type='button'
                  variant={viewMode === 'list' ? 'secondary' : 'ghost'}
                  className='rounded-l-none'
                  onClick={() => setViewMode('list')}
                  aria-label='List view'
                >
                  <List className='h-4 w-4' />
                </Button>
              </div>
            </div>

            <div className='grid gap-2 lg:grid-cols-[auto_auto_auto]'>
              <Button
                type='button'
                variant='ghost'
                onClick={() => setSelectedAssetIds(visibleAssetIds)}
                size='icon'
                aria-label='Select visible assets'
                title='Select visible assets'
              >
                <CheckCircle2 className='h-4 w-4' />
              </Button>
              <Button
                type='button'
                variant='ghost'
                onClick={clearSelection}
                size='icon'
                aria-label='Clear selection'
                title='Clear selection'
              >
                <X className='h-4 w-4' />
              </Button>
              <Button
                type='button'
                variant='outline'
                onClick={() => setShowQualitySettings((prev) => !prev)}
                size='icon'
                aria-label='Upload settings'
                title='Upload settings'
              >
                <SlidersHorizontal className='h-4 w-4' />
              </Button>
            </div>
            {showQualitySettings && (
              <div className='rounded-md border bg-muted/20 p-3'>
                <div className='mb-2 text-xs font-medium text-muted-foreground'>
                  Upload quality: {quality}%
                </div>
                <Input
                  type='range'
                  min={40}
                  max={95}
                  step={1}
                  value={quality}
                  onChange={(event) => setQuality(Number(event.target.value))}
                  title={`Quality ${quality}%`}
                />
              </div>
            )}
            {assetsQuery.error && (
              <div className='flex items-center justify-between rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm'>
                <span>Failed to load media assets. Retry to recover.</span>
                <Button variant='outline' size='sm' onClick={() => void assetsQuery.refetch()}>
                  Retry
                </Button>
              </div>
            )}

            {assetsQuery.isLoading ? (
              <div className='rounded-md border border-dashed p-6 text-sm text-muted-foreground'>
                Loading media library...
              </div>
            ) : entries.length === 0 ? (
              <div className='rounded-md border border-dashed p-6 text-sm text-muted-foreground'>
                No assets or folders found for this folder/filter combination.
              </div>
            ) : viewMode === 'grid' ? (
              <div className='grid gap-3 sm:grid-cols-2 lg:grid-cols-4'>
                {entries.map((entry, idx) => {
                  if (entry.type === 'folder') {
                    return (
                      <button
                        key={`folder:${entry.path}`}
                        type='button'
                        className={cn(
                          'h-[96px] rounded-lg border bg-card p-3 text-left hover:bg-muted/50',
                          selectedFolderPath === entry.path
                            ? 'border-primary shadow-sm'
                            : 'border-border'
                        )}
                        onClick={() => handleFolderClick(entry.path)}
                        onDoubleClick={() => {
                          setCurrentPath(entry.path)
                          setSelectedFolderPath(null)
                        }}
                        onContextMenu={(event) => {
                          event.preventDefault()
                          setSelectedFolderPath(entry.path)
                          setSelectedAssetIds([])
                          setContextMenu({ open: true, x: event.clientX, y: event.clientY, entry })
                        }}
                        onDragOver={(event) => event.preventDefault()}
                        onDrop={(event) => void onFolderDrop(entry.path, event)}
                        title={entry.path}
                      >
                        <div className='flex items-center gap-2'>
                          <FolderOpen className='h-5 w-5 text-amber-500' />
                          <span className='truncate font-medium'>{entry.name}</span>
                        </div>
                      </button>
                    )
                  }

                  const asset = entry.asset
                  const previewPath = getPreviewPath(asset, ['medium', 'small'])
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
                    >
                      <button
                        type='button'
                        className='block h-36 w-full bg-muted'
                        draggable
                        onDragStart={(event) => {
                          event.dataTransfer.setData(
                            'application/x-edgecms-assets',
                            JSON.stringify(dragIds)
                          )
                        }}
                        onContextMenu={(event) => {
                          event.preventDefault()
                          if (!selectedAssetIds.includes(asset.id)) {
                            setSelectedAssetIds([asset.id])
                            setAnchorIndex(assetIndex >= 0 ? assetIndex : idx)
                          }
                          setSelectedFolderPath(null)
                          setContextMenu({ open: true, x: event.clientX, y: event.clientY, entry })
                        }}
                        onClick={(event) =>
                          handleAssetClick(asset.id, assetIndex >= 0 ? assetIndex : idx, event)
                        }
                        onDoubleClick={() => openPreviewAt(asset.id)}
                        title={`${asset.filename} (${asset.mimeType})`}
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
                      <div className='p-3 text-sm'>
                        <p
                          className='truncate font-medium'
                          title={`${asset.filename}\n${asset.mimeType}\n${formatBytes(asset.size)}\n${splitAssetFilename(asset.filename).folder || '/'}\nUploaded: ${formatUploadedDate(asset.createdAt)}`}
                        >
                          {splitAssetFilename(asset.filename).basename}
                        </p>
                        <p className='truncate text-xs text-muted-foreground'>{formatBytes(asset.size)}</p>
                      </div>
                    </div>
                  )
                })}
              </div>
            ) : (
              <div className='overflow-hidden rounded-md border'>
                <div className='grid grid-cols-[minmax(0,1fr)_140px_110px_150px] border-b bg-muted/30 px-3 py-2 text-xs font-medium uppercase tracking-wide text-muted-foreground'>
                  <span>Asset / Folder</span>
                  <span>Type</span>
                  <span>Size</span>
                  <span>Uploaded</span>
                </div>
                <div className='divide-y'>
                  {entries.map((entry, idx) => {
                    if (entry.type === 'folder') {
                      return (
                        <button
                          key={`list-folder:${entry.path}`}
                          type='button'
                          className={cn(
                            'grid w-full grid-cols-[minmax(0,1fr)_140px_110px_150px] items-center px-3 py-2 text-left text-sm hover:bg-muted/40',
                            selectedFolderPath === entry.path && 'bg-muted/50'
                          )}
                          onClick={() => handleFolderClick(entry.path)}
                          onDoubleClick={() => {
                            setCurrentPath(entry.path)
                            setSelectedFolderPath(null)
                          }}
                          onContextMenu={(event) => {
                            event.preventDefault()
                            setSelectedFolderPath(entry.path)
                            setSelectedAssetIds([])
                            setContextMenu({
                              open: true,
                              x: event.clientX,
                              y: event.clientY,
                              entry,
                            })
                          }}
                          onDragOver={(event) => event.preventDefault()}
                          onDrop={(event) => void onFolderDrop(entry.path, event)}
                        >
                          <span className='flex items-center gap-2 truncate'>
                            <FolderOpen className='h-4 w-4 text-amber-500' />
                            <span className='truncate'>{entry.name}</span>
                          </span>
                          <span className='text-xs text-muted-foreground'>Folder</span>
                          <span className='text-xs text-muted-foreground'>-</span>
                          <span className='text-xs text-muted-foreground'>{entry.path}</span>
                        </button>
                      )
                    }

                    const asset = entry.asset
                    const previewPath = getPreviewPath(asset, ['small', 'medium'])
                    const isSelected = selectedAssetIds.includes(asset.id)
                    const assetIndex = visibleAssetIds.indexOf(asset.id)
                    const dragIds = isSelected ? selectedAssetIds : [asset.id]

                    return (
                      <button
                        key={`list-asset:${asset.id}`}
                        type='button'
                        className={cn(
                          'grid w-full grid-cols-[minmax(0,1fr)_140px_110px_150px] items-center px-3 py-2 text-left text-sm hover:bg-muted/40',
                          isSelected && 'bg-muted/50'
                        )}
                        draggable
                        onDragStart={(event) => {
                          event.dataTransfer.setData(
                            'application/x-edgecms-assets',
                            JSON.stringify(dragIds)
                          )
                        }}
                        onClick={(event) =>
                          handleAssetClick(asset.id, assetIndex >= 0 ? assetIndex : idx, event)
                        }
                        onDoubleClick={() => openPreviewAt(asset.id)}
                        onContextMenu={(event) => {
                          event.preventDefault()
                          if (!selectedAssetIds.includes(asset.id)) {
                            setSelectedAssetIds([asset.id])
                            setAnchorIndex(assetIndex >= 0 ? assetIndex : idx)
                          }
                          setSelectedFolderPath(null)
                          setContextMenu({ open: true, x: event.clientX, y: event.clientY, entry })
                        }}
                      >
                        <span className='flex min-w-0 items-center gap-2'>
                          {previewPath ? (
                            <img
                              src={previewPath}
                              alt={asset.filename}
                              className='h-8 w-8 rounded object-cover'
                              loading='lazy'
                            />
                          ) : (
                            <span className='flex h-8 w-8 items-center justify-center rounded bg-muted'>
                              <ImageIcon className='h-4 w-4 text-muted-foreground' />
                            </span>
                          )}
                          <span className='min-w-0'>
                            <span className='block truncate font-medium'>
                              {splitAssetFilename(asset.filename).basename}
                            </span>
                            <span className='block truncate text-xs text-muted-foreground'>
                              {splitAssetFilename(asset.filename).folder || '/'}
                            </span>
                          </span>
                        </span>
                        <span className='truncate text-xs text-muted-foreground'>
                          {asset.mimeType}
                        </span>
                        <span className='text-xs text-muted-foreground'>
                          {formatBytes(asset.size)}
                        </span>
                        <span className='truncate text-xs text-muted-foreground'>
                          {formatUploadedDate(asset.createdAt)}
                        </span>
                      </button>
                    )
                  })}
                </div>
              </div>
            )}

            <div className='rounded-md border bg-muted/20 p-3'>
              <div className='mb-2 flex items-center justify-between'>
                <div className='text-sm font-medium'>Recent Activity</div>
                <Button
                  type='button'
                  variant='ghost'
                  size='sm'
                  disabled={activityLog.length === 0}
                  onClick={() => setActivityLog([])}
                >
                  Clear
                </Button>
              </div>
              {activityLog.length === 0 ? (
                <div className='text-xs text-muted-foreground'>
                  No operations recorded for this session.
                </div>
              ) : (
                <div className='space-y-2'>
                  {activityLog.map((activity) => (
                    <div
                      key={activity.id}
                      className='flex items-center justify-between rounded border bg-background p-2'
                    >
                      <div>
                        <div className='text-sm font-medium'>{activity.title}</div>
                        <div className='text-xs text-muted-foreground'>{activity.detail}</div>
                      </div>
                      <div className='flex items-center gap-2'>
                        <Badge variant={getActivityBadgeVariant(activity.status)}>
                          {activity.status}
                        </Badge>
                        <span className='text-xs text-muted-foreground'>
                          {toRelativeTime(activity.createdAt)}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </CardContent>
        </Card>

        {isDraggingFiles && (
          <div className='pointer-events-none fixed inset-0 z-40 flex items-center justify-center bg-background/70 backdrop-blur-sm'>
            <div className='rounded-lg border border-dashed border-primary bg-card px-6 py-4 text-sm font-medium'>
              Drop images anywhere to upload into{' '}
              <span className='font-bold'>{currentPath || 'root'}</span>
            </div>
          </div>
        )}

        {contextMenu.open &&
          (() => {
            const entry = contextMenu.entry
            return (
              <div
                className='fixed z-50 min-w-48 rounded-md border bg-popover p-1 text-sm shadow-md'
                style={{ left: contextMenu.x, top: contextMenu.y }}
              >
                {entry.type === 'folder' ? (
                  <>
                    <button
                      type='button'
                      className='w-full rounded px-2 py-1 text-left hover:bg-muted'
                      onClick={() => setCurrentPath(entry.path)}
                    >
                      Open Folder
                    </button>
                    <button
                      type='button'
                      className='w-full rounded px-2 py-1 text-left hover:bg-muted'
                      onClick={async () => {
                        if (selectedAssetIds.length === 0) return
                        await moveAssetsToFolder(selectedAssetIds, entry.path)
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
                        openPreviewAt(entry.asset.id)
                        closeContextMenu()
                      }}
                    >
                      Open Preview
                    </button>
                    <div className='px-2 py-1 text-xs text-muted-foreground'>
                      {getAssetSizeLabel(entry.asset)}
                    </div>
                    <button
                      type='button'
                      className='w-full rounded px-2 py-1 text-left hover:bg-muted'
                      onClick={() => {
                        setCurrentPath(splitAssetFilename(entry.asset.filename).folder)
                        closeContextMenu()
                      }}
                    >
                      Open Containing Folder
                    </button>
                    <button
                      type='button'
                      className='w-full rounded px-2 py-1 text-left text-destructive hover:bg-muted'
                      onClick={async () => {
                        await deleteAssetsByIds([entry.asset.id])
                        closeContextMenu()
                      }}
                    >
                      Delete
                    </button>
                  </>
                )}
              </div>
            )
          })()}

        {previewAsset && (
          <div className='fixed inset-0 z-50 bg-black/80 backdrop-blur-sm'>
            <button
              type='button'
              className='absolute right-4 top-4 rounded-full bg-white/10 p-2 text-white hover:bg-white/20'
              onClick={() => setPreviewAssetId(null)}
              aria-label='Close preview'
            >
              <X className='h-5 w-5' />
            </button>
            <div className='h-full w-full'>
              <img
                src={getPreviewPath(previewAsset, ['large', 'medium', 'thumbnail'])}
                alt={previewAsset.filename}
                className='h-full w-full object-contain'
              />
            </div>
            <div className='pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 via-black/45 to-transparent px-6 pb-6 pt-16 text-white'>
              <div className='truncate text-sm font-medium'>{previewAsset.filename}</div>
              <div className='mt-1 flex items-center gap-2 text-xs text-white/80'>
                <LinkIcon className='h-3.5 w-3.5' />
                {getAssetSizeLabel(previewAsset)}
              </div>
            </div>
            <button
              type='button'
              className='absolute left-4 top-1/2 -translate-y-1/2 rounded-full bg-white/10 p-2 text-white hover:bg-white/20 disabled:cursor-not-allowed disabled:opacity-40'
              onClick={() => goPreview(-1)}
              disabled={previewIndex <= 0}
              aria-label='Previous image'
            >
              <ChevronLeft className='h-6 w-6' />
            </button>
            <button
              type='button'
              className='absolute right-4 top-1/2 -translate-y-1/2 rounded-full bg-white/10 p-2 text-white hover:bg-white/20 disabled:cursor-not-allowed disabled:opacity-40'
              onClick={() => goPreview(1)}
              disabled={previewIndex < 0 || previewIndex >= visibleAssets.length - 1}
              aria-label='Next image'
            >
              <ChevronRight className='h-6 w-6' />
            </button>
          </div>
        )}
      </Main>
    </>
  )
}
