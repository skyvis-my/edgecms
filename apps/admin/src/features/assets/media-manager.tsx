import { computePosition, flip, offset, shift } from '@floating-ui/dom'
import { useLiveQuery } from 'dexie-react-hooks'
import {
  ArrowUpDown,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  FolderOpen,
  FolderPlus,
  Image as ImageIcon,
  LayoutGrid,
  Link as LinkIcon,
  List,
  Minus,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Trash2,
  WifiOff,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { AuthPageHeader } from '@/components/layout/auth-page-header'
import { Main } from '@/components/layout/main'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { db } from '@/features/sync/local-db'
import { toRelativeTime } from '@/lib/date-time'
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
  getMovedFolderPath,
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

type HoverPreviewState = {
  asset: Asset
  previewPath: string
  basename: string
  folder: string
  anchorX: number
  anchorY: number
}

type HoverPreviewLayout = {
  left: number
  top: number
  width: number
  imageHeight: number
}

const MAX_UPLOAD_SIZE_BYTES = 10 * 1024 * 1024
const MAX_UPLOAD_BATCH_SIZE = 50
const MAX_ACTIVITY_ITEMS = 12
const DRAG_ASSETS_DATA_TYPE = 'application/x-edgecms-assets'
const DRAG_FOLDER_DATA_TYPE = 'application/x-edgecms-folder'
const PREVIEW_MIN_ZOOM = 1
const PREVIEW_MAX_ZOOM = 4
const PREVIEW_ZOOM_STEP = 0.25
const HOVER_PREVIEW_DELAY_MS = 400
const HOVER_PREVIEW_MIN_WIDTH = 480
const HOVER_PREVIEW_MAX_WIDTH = 480
const HOVER_PREVIEW_MAX_HEIGHT_RATIO = 0.85
const HOVER_PREVIEW_IMAGE_ASPECT_RATIO = 16 / 9
const HOVER_PREVIEW_VIEWPORT_PADDING = 12
const HOVER_PREVIEW_CURSOR_OFFSET = 14

function computeHoverPreviewDimensions(viewportWidth: number, viewportHeight: number) {
  const maxWidthByViewport = Math.max(240, viewportWidth - HOVER_PREVIEW_VIEWPORT_PADDING * 2)
  const width =
    maxWidthByViewport >= HOVER_PREVIEW_MIN_WIDTH
      ? HOVER_PREVIEW_MIN_WIDTH
      : Math.min(HOVER_PREVIEW_MAX_WIDTH, maxWidthByViewport)
  const metadataHeight = 104
  const popupMaxHeight = viewportHeight * HOVER_PREVIEW_MAX_HEIGHT_RATIO
  const imageHeightByWidth = width / HOVER_PREVIEW_IMAGE_ASPECT_RATIO
  const imageHeight = Math.max(160, Math.min(imageHeightByWidth, popupMaxHeight - metadataHeight))
  return { width, imageHeight }
}

type MediaManagerProps = {
  currentPath?: string
  onPathChange?: (path: string) => void
}

export function MediaManager({
  currentPath: controlledCurrentPath,
  onPathChange,
}: MediaManagerProps) {
  const [searchTerm, setSearchTerm] = useState('')
  const [internalCurrentPath, setInternalCurrentPath] = useState(() =>
    normalizeFolderPath(controlledCurrentPath ?? '')
  )
  const [showQualitySettings, setShowQualitySettings] = useState(false)
  const [quality, setQuality] = useState(80)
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
  const [pendingDeleteIds, setPendingDeleteIds] = useState<string[] | null>(null)
  const [previewZoom, setPreviewZoom] = useState(1)
  const [hoverPreview, setHoverPreview] = useState<HoverPreviewState | null>(null)
  const [hoverPreviewLayout, setHoverPreviewLayout] = useState<HoverPreviewLayout | null>(null)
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
  const [newFolderDraft, setNewFolderDraft] = useState<string | null>(null)
  const [renamingFolderPath, setRenamingFolderPath] = useState<string | null>(null)
  const [renamingFolderName, setRenamingFolderName] = useState('')
  const newFolderInputRef = useRef<HTMLInputElement>(null)
  const renameFolderInputRef = useRef<HTMLInputElement>(null)
  const hoverPreviewTimerRef = useRef<number | null>(null)
  const hoverPreviewPopupRef = useRef<HTMLDivElement>(null)
  const previewDialogRef = useRef<HTMLDivElement>(null)

  const trapPreviewFocus = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab') return
    const container = previewDialogRef.current
    if (!container) return
    const focusable = Array.from(
      container.querySelectorAll<HTMLElement>('button,[href],input,select,textarea,[tabindex]:not([tabindex="-1"])')
    ).filter((el) => !el.hasAttribute('disabled'))
    if (focusable.length === 0) return
    const first = focusable[0]
    const last = focusable[focusable.length - 1]
    const active = document.activeElement as HTMLElement | null
    if (event.shiftKey && active === first) {
      event.preventDefault()
      last?.focus()
    } else if (!event.shiftKey && active === last) {
      event.preventDefault()
      first?.focus()
    }
  }, [])

  const assetsQuery = useAssets()
  const uploadMutation = useUploadAsset()
  const updateFilenameMutation = useUpdateAssetFilename()
  const deleteAssetsMutation = useDeleteAssets()
  const pendingMediaCount = useLiveQuery(
    async () => db.mediaQueue.where('status').equals('pending').count(),
    [],
    0
  )

  const currentPath =
    controlledCurrentPath === undefined
      ? internalCurrentPath
      : normalizeFolderPath(controlledCurrentPath)
  const setCurrentPath = useCallback(
    (nextPath: React.SetStateAction<string>) => {
      const resolvePath = (previousPath: string) =>
        normalizeFolderPath(
          typeof nextPath === 'function'
            ? (nextPath as (value: string) => string)(previousPath)
            : nextPath
        )

      if (controlledCurrentPath !== undefined) {
        onPathChange?.(resolvePath(currentPath))
        return
      }

      setInternalCurrentPath((previousPath) => {
        const resolvedPath = resolvePath(previousPath)
        onPathChange?.(resolvedPath)
        return resolvedPath
      })
    },
    [controlledCurrentPath, currentPath, onPathChange]
  )

  const pathSegments = currentPath.split('/').filter(Boolean)
  const breadcrumbItems = useMemo(
    () => [
      { label: '/', path: '' },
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
  }, [assets, sortedAssets, currentPath, normalizedSearchTerm, customFolders])

  const visibleAssetIds = entries
    .filter((entry): entry is AssetEntry => entry.type === 'asset')
    .map((entry) => entry.asset.id)

  const closeContextMenu = useCallback(() => setContextMenu({ open: false, x: 0, y: 0 }), [])
  const visibleAssets = entries
    .filter((entry): entry is AssetEntry => entry.type === 'asset')
    .map((entry) => entry.asset)
  const folderEntries = useMemo(
    () => entries.filter((entry): entry is FolderEntry => entry.type === 'folder'),
    [entries]
  )
  const assetEntries = useMemo(
    () => entries.filter((entry): entry is AssetEntry => entry.type === 'asset'),
    [entries]
  )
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

  const persistFolders = useCallback((folders: string[]) => {
    setCustomFolders(folders)
    if (typeof window !== 'undefined') {
      window.localStorage.setItem('edgecms:media-manager:folders', JSON.stringify(folders))
    }
  }, [])

  const getExistingFolderSet = useCallback(() => {
    const set = new Set<string>(customFolders)
    for (const asset of assets) {
      const { folder } = splitAssetFilename(asset.filename)
      if (!folder) continue
      const segments = folder.split('/').filter(Boolean)
      for (let i = 1; i <= segments.length; i++) {
        set.add(segments.slice(0, i).join('/'))
      }
    }
    return set
  }, [assets, customFolders])

  const startCreatingFolder = () => {
    setNewFolderDraft('New Folder')
    setSelectedFolderPath(null)
    setSelectedAssetIds([])
  }

  const cancelCreatingFolder = () => {
    setNewFolderDraft(null)
  }

  const commitCreatingFolder = () => {
    if (newFolderDraft === null) return
    const cleanName = normalizeFolderPath(newFolderDraft)
    if (!cleanName) {
      setNewFolderDraft(null)
      return
    }
    const nextPath = normalizeFolderPath(currentPath ? `${currentPath}/${cleanName}` : cleanName)
    const existingFolders = getExistingFolderSet()
    if (existingFolders.has(nextPath)) {
      toast.info('Folder already exists')
      setCurrentPath(nextPath)
      setSelectedFolderPath(nextPath)
      setNewFolderDraft(null)
      return
    }
    const nextFolders = [...customFolders, nextPath]
    persistFolders(nextFolders)
    setSelectedFolderPath(nextPath)
    setNewFolderDraft(null)
    recordActivity({
      title: 'Folder created',
      detail: nextPath,
      status: 'success',
    })
  }

  const startRenamingFolder = (folderPath: string) => {
    if (!folderPath) return
    const parts = folderPath.split('/').filter(Boolean)
    const basename = parts[parts.length - 1] ?? folderPath
    setRenamingFolderPath(folderPath)
    setRenamingFolderName(basename)
    setSelectedFolderPath(folderPath)
    setContextMenu({ open: false, x: 0, y: 0 })
  }

  const cancelRenamingFolder = () => {
    setRenamingFolderPath(null)
    setRenamingFolderName('')
  }

  const remapFolderPath = async ({
    oldPath,
    newPath,
    successTitle,
    queuedTitle,
  }: {
    oldPath: string
    newPath: string
    successTitle: string
    queuedTitle: string
  }) => {
    const normalizedOldPath = normalizeFolderPath(oldPath)
    const normalizedNewPath = normalizeFolderPath(newPath)
    if (!normalizedOldPath || !normalizedNewPath || normalizedOldPath === normalizedNewPath) {
      return false
    }

    const existingFolders = getExistingFolderSet()
    if (existingFolders.has(normalizedNewPath)) {
      toast.error('Folder name already exists')
      return false
    }

    const affectedAssets = assets.filter((asset) => {
      const folder = splitAssetFilename(asset.filename).folder
      return folder === normalizedOldPath || folder.startsWith(`${normalizedOldPath}/`)
    })

    let moved = 0
    let queued = 0
    for (const asset of affectedAssets) {
      const { folder, basename } = splitAssetFilename(asset.filename)
      const nextFolder =
        folder === normalizedOldPath
          ? normalizedNewPath
          : `${normalizedNewPath}${folder.slice(normalizedOldPath.length)}`
      const nextFilename = buildAssetFilename(nextFolder, basename)
      if (!isOnline) {
        await enqueueMediaMove({ assetId: asset.id, filename: nextFilename })
        queued++
        continue
      }
      try {
        await updateFilenameMutation.mutateAsync({ id: asset.id, filename: nextFilename })
        moved++
      } catch {
        await enqueueMediaMove({ assetId: asset.id, filename: nextFilename })
        queued++
      }
    }

    const remappedFolders = customFolders.map((folder) => {
      if (folder === normalizedOldPath) return normalizedNewPath
      if (folder.startsWith(`${normalizedOldPath}/`)) {
        return `${normalizedNewPath}${folder.slice(normalizedOldPath.length)}`
      }
      return folder
    })
    persistFolders([...new Set(remappedFolders)])

    setCurrentPath((prev) => {
      if (prev === normalizedOldPath) return normalizedNewPath
      if (prev.startsWith(`${normalizedOldPath}/`)) {
        return `${normalizedNewPath}${prev.slice(normalizedOldPath.length)}`
      }
      return prev
    })
    setSelectedFolderPath(normalizedNewPath)
    cancelRenamingFolder()

    if (moved > 0) {
      recordActivity({
        title: successTitle,
        detail: `${normalizedOldPath} -> ${normalizedNewPath} (${moved} moved)`,
        status: 'success',
      })
    }
    if (queued > 0) {
      recordActivity({
        title: queuedTitle,
        detail: `${normalizedOldPath} -> ${normalizedNewPath} (${queued} queued)`,
        status: 'queued',
      })
    }
    await assetsQuery.refetch()
    return true
  }

  const commitRenamingFolder = async () => {
    const oldPath = renamingFolderPath
    if (!oldPath) return
    const cleanName = normalizeFolderPath(renamingFolderName)
    if (!cleanName) {
      cancelRenamingFolder()
      return
    }
    const oldParts = oldPath.split('/').filter(Boolean)
    const parentPath = oldParts.slice(0, -1).join('/')
    const newPath = normalizeFolderPath(parentPath ? `${parentPath}/${cleanName}` : cleanName)
    if (newPath === oldPath) {
      cancelRenamingFolder()
      return
    }

    await remapFolderPath({
      oldPath,
      newPath,
      successTitle: 'Folder renamed',
      queuedTitle: 'Folder rename queued',
    })
  }

  const setPreviewState = useCallback((assetId: string | null) => {
    setPreviewAssetId(assetId)
    setPreviewZoom(1)
  }, [])
  const openPreviewAt = useCallback(
    (assetId: string) => {
      setPreviewState(assetId)
    },
    [setPreviewState]
  )

  const goPreview = useCallback(
    (direction: -1 | 1) => {
      if (previewIndex < 0) return
      const nextIndex = previewIndex + direction
      if (nextIndex < 0 || nextIndex >= visibleAssets.length) return
      setPreviewState(visibleAssets[nextIndex]?.id ?? null)
    },
    [previewIndex, setPreviewState, visibleAssets]
  )
  const changePreviewZoom = useCallback((delta: number) => {
    setPreviewZoom((prev) => {
      const next = Math.min(PREVIEW_MAX_ZOOM, Math.max(PREVIEW_MIN_ZOOM, prev + delta))
      return Number(next.toFixed(2))
    })
  }, [])
  const resetPreviewZoom = useCallback(() => setPreviewZoom(1), [])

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
    if (newFolderDraft === null) return
    const id = window.requestAnimationFrame(() => {
      newFolderInputRef.current?.focus()
      newFolderInputRef.current?.select()
    })
    return () => window.cancelAnimationFrame(id)
  }, [newFolderDraft])

  useEffect(() => {
    if (!renamingFolderPath) return
    const id = window.requestAnimationFrame(() => {
      renameFolderInputRef.current?.focus()
      renameFolderInputRef.current?.select()
    })
    return () => window.cancelAnimationFrame(id)
  }, [renamingFolderPath])

  useEffect(() => {
    if (!hoverPreview) return

    let isDisposed = false
    let viewportRaf: number | null = null
    const updatePosition = async () => {
      const floatingEl = hoverPreviewPopupRef.current
      if (!floatingEl) return

      const dimensions = computeHoverPreviewDimensions(window.innerWidth, window.innerHeight)
      const virtualAnchor = {
        getBoundingClientRect: () => new DOMRect(hoverPreview.anchorX, hoverPreview.anchorY, 0, 0),
      }
      const { x, y } = await computePosition(virtualAnchor, floatingEl, {
        strategy: 'fixed',
        placement: 'right-start',
        middleware: [
          offset({
            mainAxis: HOVER_PREVIEW_CURSOR_OFFSET,
            crossAxis: HOVER_PREVIEW_CURSOR_OFFSET * 0.4,
          }),
          flip({
            padding: HOVER_PREVIEW_VIEWPORT_PADDING,
            fallbackPlacements: [
              'left-start',
              'right-end',
              'left-end',
              'bottom-start',
              'top-start',
            ],
          }),
          shift({ padding: HOVER_PREVIEW_VIEWPORT_PADDING }),
        ],
      })

      if (isDisposed) return
      setHoverPreviewLayout({
        left: x,
        top: y,
        width: dimensions.width,
        imageHeight: dimensions.imageHeight,
      })
    }

    const handleViewportChange = () => {
      if (viewportRaf !== null) return
      viewportRaf = window.requestAnimationFrame(() => {
        viewportRaf = null
        void updatePosition()
      })
    }

    void updatePosition()
    window.addEventListener('resize', handleViewportChange)
    window.addEventListener('scroll', handleViewportChange, { capture: true, passive: true })

    return () => {
      isDisposed = true
      if (viewportRaf !== null) {
        window.cancelAnimationFrame(viewportRaf)
      }
      window.removeEventListener('resize', handleViewportChange)
      window.removeEventListener('scroll', handleViewportChange, true)
    }
  }, [hoverPreview])

  useEffect(
    () => () => {
      if (hoverPreviewTimerRef.current !== null) {
        window.clearTimeout(hoverPreviewTimerRef.current)
      }
    },
    []
  )

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!previewAssetId) return
      if (event.key === 'Escape') {
        setPreviewState(null)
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
      if (event.key === '+' || event.key === '=') {
        event.preventDefault()
        changePreviewZoom(PREVIEW_ZOOM_STEP)
      }
      if (event.key === '-' || event.key === '_') {
        event.preventDefault()
        changePreviewZoom(-PREVIEW_ZOOM_STEP)
      }
      if (event.key === '0') {
        event.preventDefault()
        resetPreviewZoom()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [changePreviewZoom, goPreview, previewAssetId, resetPreviewZoom, setPreviewState])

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
        setPendingDeleteIds(selectedAssetIds)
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
          setPreviewState(selectedAssetIds[0] ?? null)
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    deleteAssetsByIds,
    previewAssetId,
    selectedAssetIds,
    selectedFolderPath,
    setCurrentPath,
    setPreviewState,
    visibleAssetIds,
  ])

  useEffect(() => {
    if (!previewAssetId) return
    previewDialogRef.current?.focus()
  }, [previewAssetId])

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
      if (!isOnline) {
        try {
          const optimized = await optimizeImageForUpload({
            file,
            folderPath: currentPath,
            quality: quality / 100,
            maxDimension,
          })
          await enqueueMediaUpload(optimized)
          queued++
        } catch {
          failed++
        }
        continue
      }

      try {
        await uploadMutation.mutateAsync({
          file,
          filename: buildAssetFilename(currentPath, file.name),
          mimeType: file.type || undefined,
        })
        uploaded++
      } catch {
        try {
          const optimized = await optimizeImageForUpload({
            file,
            folderPath: currentPath,
            quality: quality / 100,
            maxDimension,
          })
          await enqueueMediaUpload(optimized)
          queued++
        } catch {
          failed++
        }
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
        detail: `${moved} asset${moved === 1 ? '' : 's'} moved to ${normalizedFolder || '/'}`,
        status: 'success',
      })
    }
    if (queued > 0) {
      recordActivity({
        title: 'Move queued',
        detail: `${queued} asset${queued === 1 ? '' : 's'} queued to move to ${normalizedFolder || '/'}`,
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
    const draggedFolderPath = event.dataTransfer.getData(DRAG_FOLDER_DATA_TYPE)
    if (draggedFolderPath) {
      const nextFolderPath = getMovedFolderPath(draggedFolderPath, folderPath)
      if (!nextFolderPath) return
      await remapFolderPath({
        oldPath: draggedFolderPath,
        newPath: nextFolderPath,
        successTitle: 'Folder moved',
        queuedTitle: 'Folder move queued',
      })
      return
    }

    const raw = event.dataTransfer.getData(DRAG_ASSETS_DATA_TYPE)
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

  const formatUploadedDate = (value?: string) => (value ? toRelativeTime(value) : '—')
  const formatUpdatedDate = (asset: Asset) => {
    const value = asset.updatedAt ?? asset.createdAt
    return value ? toRelativeTime(value) : '—'
  }
  const formatAssetDimensions = (asset: Asset) => {
    const sizedVariant =
      asset.variants.find((v) => v.variant === 'large' && v.width && v.height) ??
      asset.variants.find((v) => v.variant === 'medium' && v.width && v.height) ??
      asset.variants.find((v) => v.width && v.height)
    if (!sizedVariant?.width || !sizedVariant?.height) return 'unknown'
    return `${sizedVariant.width}x${sizedVariant.height}`
  }

  const clearHoverPreview = useCallback(() => {
    if (hoverPreviewTimerRef.current !== null) {
      window.clearTimeout(hoverPreviewTimerRef.current)
      hoverPreviewTimerRef.current = null
    }
    setHoverPreview(null)
    setHoverPreviewLayout(null)
  }, [])

  const scheduleHoverPreview = useCallback(
    (asset: Asset, previewPath: string, basename: string, folder: string, x: number, y: number) => {
      if (hoverPreviewTimerRef.current !== null) {
        window.clearTimeout(hoverPreviewTimerRef.current)
      }
      hoverPreviewTimerRef.current = window.setTimeout(() => {
        const dimensions = computeHoverPreviewDimensions(window.innerWidth, window.innerHeight)
        setHoverPreview({ asset, previewPath, basename, folder, anchorX: x, anchorY: y })
        setHoverPreviewLayout({
          left: x + HOVER_PREVIEW_CURSOR_OFFSET,
          top: y + HOVER_PREVIEW_CURSOR_OFFSET,
          width: dimensions.width,
          imageHeight: dimensions.imageHeight,
        })
        hoverPreviewTimerRef.current = null
      }, HOVER_PREVIEW_DELAY_MS)
    },
    []
  )

  return (
    <>
      <AuthPageHeader />

      <Main
        className='flex flex-1 flex-col gap-3 sm:gap-4'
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
              onClick={() => setPendingDeleteIds(selectedAssetIds)}
              disabled={selectedAssetIds.length === 0}
              size='sm'
            >
              <Trash2 className='h-4 w-4' />
              Delete Selected
            </Button>
          </div>
        </div>

        <Card className='mt-4'>
          <CardContent className='space-y-4 p-4 sm:p-5'>
            <div className='grid gap-3 lg:grid-cols-[minmax(0,1fr)_180px_180px_auto_auto]'>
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

            <div className='flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/20 px-3 py-2'>
              <div className='flex flex-wrap items-center gap-1 text-sm text-muted-foreground'>
                {breadcrumbItems.map((item, index) => (
                  <div key={item.path || '/'} className='inline-flex items-center gap-1'>
                    {index > 0 && <span className='text-muted-foreground/70'>/</span>}
                    <a
                      href={item.path ? `#${item.path}` : '#/'}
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
                        if (
                          !event.dataTransfer.types.includes(DRAG_ASSETS_DATA_TYPE) &&
                          !event.dataTransfer.types.includes(DRAG_FOLDER_DATA_TYPE)
                        ) {
                          return
                        }
                        event.preventDefault()
                      }}
                      onDrop={async (event) => {
                        await onFolderDrop(item.path, event)
                      }}
                    >
                      {item.label}
                    </a>
                  </div>
                ))}
              </div>
              <div className='flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground'>
                <span>
                  Total library:{' '}
                  <span className='font-medium text-foreground'>
                    {assets.length} assets
                    <span className='ml-1 text-muted-foreground'>
                      {formatBytes(librarySummary.totalBytes)}
                    </span>
                  </span>
                </span>
                <span>
                  Current folder:{' '}
                  <span className='font-medium text-foreground'>
                    {visibleSummary.count} assets
                    <span className='ml-1 text-muted-foreground'>
                      {formatBytes(visibleSummary.totalBytes)}
                    </span>
                  </span>
                </span>
                <span>
                  Selection:{' '}
                  <span className='font-medium text-foreground'>
                    {selectedSummary.count} assets
                    <span className='ml-1 text-muted-foreground'>
                      {formatBytes(selectedSummary.totalBytes)}
                    </span>
                  </span>
                </span>
                <span>
                  Path: <span className='font-medium text-foreground'>{currentPath || '/'}</span>
                </span>
                <span>
                  Queued: <span className='font-medium text-foreground'>{pendingMediaCount}</span>
                </span>
              </div>
              <div className='flex items-center gap-2'>
                <Button
                  type='button'
                  variant='outline'
                  onClick={startCreatingFolder}
                  size='sm'
                  aria-label='Folder'
                  title='Folder'
                >
                  <FolderPlus className='h-4 w-4' />
                  Folder
                </Button>
                <Button
                  type='button'
                  variant='outline'
                  onClick={() => setShowQualitySettings((prev) => !prev)}
                  size='sm'
                  aria-label='Settings'
                  title='Settings'
                >
                  <SlidersHorizontal className='h-4 w-4' />
                  Settings
                </Button>
              </div>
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

                <div className='grid gap-3 sm:grid-cols-2 lg:grid-cols-4'>
                  {assetEntries.map((entry, idx) => {
                    const asset = entry.asset
                    const previewPath = getPreviewPath(asset, ['medium', 'small'])
                    const isSelected = selectedAssetIds.includes(asset.id)
                    const assetIndex = visibleAssetIds.indexOf(asset.id)
                    const dragIds = isSelected ? selectedAssetIds : [asset.id]
                    const { basename, folder } = splitAssetFilename(asset.filename)

                    return (
                      <div
                        key={`asset:${asset.id}`}
                        className={cn(
                          'group relative flex h-full cursor-pointer flex-col rounded-lg border bg-card',
                          'border-border'
                        )}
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
                          setContextMenu({
                            open: true,
                            x: event.clientX,
                            y: event.clientY,
                            entry,
                          })
                        }}
                      >
                        {isSelected && (
                          <span className='pointer-events-none absolute left-1.5 top-1/2 z-20 h-1.5 w-1.5 -translate-y-1/2 rounded-full bg-primary/80' />
                        )}
                        <div
                          className='relative block h-40 w-full overflow-hidden bg-muted'
                          draggable
                          onMouseEnter={(event) =>
                            scheduleHoverPreview(
                              asset,
                              previewPath,
                              basename,
                              folder,
                              event.clientX,
                              event.clientY
                            )
                          }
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
                  {newFolderDraft !== null && (
                    <div className='grid grid-cols-[minmax(0,1fr)_140px_110px_150px] items-center px-3 py-2'>
                      <span className='flex items-center gap-2'>
                        <FolderOpen className='h-4 w-4 text-amber-500' />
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
                      </span>
                      <span className='text-xs text-muted-foreground'>Folder</span>
                      <span className='text-xs text-muted-foreground'>-</span>
                      <span className='text-xs text-muted-foreground'>{currentPath || '/'}</span>
                    </div>
                  )}
                  {entries.map((entry, idx) => {
                    if (entry.type === 'folder') {
                      return (
                        <button
                          key={`list-folder:${entry.path}`}
                          type='button'
                          className={cn(
                            'relative grid w-full grid-cols-[minmax(0,1fr)_140px_110px_150px] items-center px-3 py-2 ps-5 text-left text-sm hover:bg-muted/40'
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
                          draggable={renamingFolderPath !== entry.path}
                          onDragStart={(event) => {
                            event.dataTransfer.setData(DRAG_FOLDER_DATA_TYPE, entry.path)
                          }}
                          onDragOver={(event) => event.preventDefault()}
                          onDrop={(event) => void onFolderDrop(entry.path, event)}
                        >
                          {selectedFolderPath === entry.path && (
                            <span className='pointer-events-none absolute left-2 top-1/2 h-1.5 w-1.5 -translate-y-1/2 rounded-full bg-primary/80' />
                          )}
                          <span className='flex items-center gap-2 truncate'>
                            <FolderOpen className='h-4 w-4 text-amber-500' />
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
                              <span className='truncate'>{entry.name}</span>
                            )}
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
                          'relative grid w-full grid-cols-[minmax(0,1fr)_140px_110px_150px] items-center px-3 py-2 ps-5 text-left text-sm hover:bg-muted/40'
                        )}
                        draggable
                        onDragStart={(event) => {
                          event.dataTransfer.setData(DRAG_ASSETS_DATA_TYPE, JSON.stringify(dragIds))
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
                        {isSelected && (
                          <span className='pointer-events-none absolute left-2 top-1/2 h-1.5 w-1.5 -translate-y-1/2 rounded-full bg-primary/80' />
                        )}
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
              <span className='font-bold'>{currentPath || '/'}</span>
            </div>
          </div>
        )}

        {hoverPreview && hoverPreviewLayout && (
          <div
            ref={hoverPreviewPopupRef}
            className='pointer-events-none fixed z-40 rounded-xl border border-border/80 bg-background/95 p-2 shadow-2xl backdrop-blur-sm'
            style={{
              top: `${hoverPreviewLayout.top}px`,
              left: `${hoverPreviewLayout.left}px`,
              width: `${hoverPreviewLayout.width}px`,
            }}
          >
            <div className='overflow-hidden rounded-lg border bg-muted'>
              {hoverPreview.previewPath ? (
                <img
                  src={hoverPreview.previewPath}
                  alt={hoverPreview.asset.filename}
                  className='w-full object-cover'
                  style={{ height: `${hoverPreviewLayout.imageHeight}px` }}
                  loading='lazy'
                />
              ) : (
                <div
                  className='flex items-center justify-center text-muted-foreground'
                  style={{ height: `${hoverPreviewLayout.imageHeight}px` }}
                >
                  <ImageIcon className='h-10 w-10' />
                </div>
              )}
            </div>
            <div className='mt-2 space-y-1 text-xs'>
              <p className='truncate font-medium text-foreground'>{hoverPreview.basename}</p>
              <p className='truncate text-muted-foreground'>Type: {hoverPreview.asset.mimeType}</p>
              <p className='truncate text-muted-foreground'>
                Size: {formatBytes(hoverPreview.asset.size)} • Dimensions:{' '}
                {formatAssetDimensions(hoverPreview.asset)}
              </p>
              <p className='truncate text-muted-foreground'>
                Folder: {hoverPreview.folder || '/'} • Variants:{' '}
                {hoverPreview.asset.variants.length}
              </p>
              <p className='truncate text-muted-foreground'>
                Updated: {formatUpdatedDate(hoverPreview.asset)} • Uploaded:{' '}
                {formatUploadedDate(hoverPreview.asset.createdAt)}
              </p>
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
                role='menu'
                aria-label='Media actions'
              >
                {entry.type === 'folder' ? (
                  <>
                    <button
                      type='button'
                      role='menuitem'
                      className='w-full rounded px-2 py-1 text-left hover:bg-muted'
                      onClick={() => setCurrentPath(entry.path)}
                    >
                      Open Folder
                    </button>
                    <button
                      type='button'
                      role='menuitem'
                      className='w-full rounded px-2 py-1 text-left hover:bg-muted'
                      onClick={async () => {
                        if (selectedAssetIds.length === 0) return
                        await moveAssetsToFolder(selectedAssetIds, entry.path)
                        closeContextMenu()
                      }}
                    >
                      Move Selected Here
                    </button>
                    <button
                      type='button'
                      role='menuitem'
                      className='w-full rounded px-2 py-1 text-left hover:bg-muted'
                      onClick={() => {
                        startRenamingFolder(entry.path)
                        closeContextMenu()
                      }}
                    >
                      Rename Folder
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type='button'
                      role='menuitem'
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
                      role='menuitem'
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
                      role='menuitem'
                      className='w-full rounded px-2 py-1 text-left text-destructive hover:bg-muted'
                      onClick={async () => {
                        setPendingDeleteIds([entry.asset.id])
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
          <div
            className='fixed inset-0 z-50 bg-black/80 backdrop-blur-sm'
            role='dialog'
            aria-modal='true'
            aria-label='Media preview'
            tabIndex={-1}
            ref={previewDialogRef}
            onKeyDown={trapPreviewFocus}
          >
            <button
              type='button'
              className='absolute right-4 top-4 z-20 rounded-full bg-white/10 p-2 text-white hover:bg-white/20'
              onClick={() => setPreviewState(null)}
              aria-label='Close preview'
            >
              <X className='h-5 w-5' />
            </button>
            <div className='absolute left-4 top-4 z-10 flex items-center gap-2 rounded-full bg-black/40 p-1 backdrop-blur-sm'>
              <button
                type='button'
                className='rounded-full p-2 text-white hover:bg-white/20'
                onClick={() => changePreviewZoom(-PREVIEW_ZOOM_STEP)}
                disabled={previewZoom <= PREVIEW_MIN_ZOOM}
                aria-label='Zoom out'
              >
                <Minus className='h-4 w-4' />
              </button>
              <button
                type='button'
                className='min-w-14 rounded-full px-3 py-1 text-xs font-medium text-white hover:bg-white/20'
                onClick={resetPreviewZoom}
                aria-label='Reset zoom'
              >
                {Math.round(previewZoom * 100)}%
              </button>
              <button
                type='button'
                className='rounded-full p-2 text-white hover:bg-white/20'
                onClick={() => changePreviewZoom(PREVIEW_ZOOM_STEP)}
                disabled={previewZoom >= PREVIEW_MAX_ZOOM}
                aria-label='Zoom in'
              >
                <Plus className='h-4 w-4' />
              </button>
            </div>
            <div className='h-full w-full'>
              <img
                src={getPreviewPath(previewAsset, ['large', 'medium', 'thumbnail'])}
                alt={previewAsset.filename}
                className='h-full w-full object-contain transition-transform duration-200 ease-out'
                style={{
                  transform: `scale(${previewZoom})`,
                }}
              />
            </div>
            <div className='pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 via-black/45 to-transparent px-6 pb-6 pt-16 text-white'>
              <div className='truncate text-sm font-medium opacity-50'>{previewAsset.filename}</div>
              <div className='mt-1 flex items-center gap-2 text-xs text-white/80'>
                <LinkIcon className='h-3.5 w-3.5' />
                {getAssetSizeLabel(previewAsset)}
              </div>
              <div className='pointer-events-auto mt-3 flex items-center gap-2 text-xs text-white/70'>
                <ChevronLeft className='h-4 w-4' />
                <span>Prev</span>
                <ChevronRight className='ml-1 h-4 w-4' />
                <span>Next</span>
                <span className='ml-2'>Use + / - to zoom</span>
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
      <ConfirmDialog
        open={!!pendingDeleteIds}
        onOpenChange={(open) => {
          if (!open) setPendingDeleteIds(null)
        }}
        title='Delete selected assets?'
        desc='This action permanently deletes assets and cannot be undone.'
        confirmText='Delete'
        destructive
        handleConfirm={async () => {
          if (!pendingDeleteIds?.length) return
          await deleteAssetsByIds(pendingDeleteIds)
          setPendingDeleteIds(null)
        }}
      />
    </>
  )
}
