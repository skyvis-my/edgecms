import { computePosition, flip, offset, shift } from '@floating-ui/dom'
import { useLiveQuery } from 'dexie-react-hooks'
import {
  CheckCircle2,
  Download,
  RefreshCw,
  RotateCcw,
  Trash2,
  WifiOff,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { AuthPageHeader } from '@/components/layout/auth-page-header'
import { Main } from '@/components/layout/main'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { db } from '@/features/sync/local-db'
import { ApiClientError } from '@/lib/api-error'
import { toRelativeTime } from '@/lib/date-time'
import { cn } from '@/lib/utils'
import { ActivityLogPanel } from './activity-log-panel'
import {
  buildAssetAcceptValue,
  isFileAllowedForUpload,
  normalizeAllowedAssetMimeTypes,
  resolveFileMimeType,
} from './file-policy'
import { HoverPreview } from './hover-preview'
import { MediaContextMenu } from './media-context-menu'
import { MediaGridView } from './media-grid-view'
import { MediaListView } from './media-list-view'
import { MediaPreviewModal } from './media-preview-modal'
import { MediaToolbar } from './media-toolbar'
import {
  type Asset,
  type UploadAssetInput,
  useAssetUploadConfig,
  useAssets,
  useDeleteAssets,
  useDeletedAssets,
  useRestoreAssets,
  useUpdateAssetFilename,
  useUploadAsset,
} from './api'
import type {
  AssetEntry,
  ContextMenuState,
  FileManagerEntry,
  FolderEntry,
  HoverPreviewLayout,
  HoverPreviewState,
  MediaActivity,
} from './media-manager-types'
import {
  type AssetSortBy,
  buildAssetDownloadPath,
  buildAssetVariantPath,
  filterAssetsForManager,
  getMimeCategoryOptions,
  type SortDirection,
  sortAssetsForManager,
  summarizeAssets,
} from './media-manager-utils'
import { optimizeImageForUpload } from './media-optimizer'
import {
  buildAssetFilename,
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

const MAX_UPLOAD_BATCH_SIZE = 50
const DEFAULT_UPLOAD_MAX_BYTES = 5 * 1024 * 1024
const DEFAULT_UPLOAD_MAX_DIMENSION = 2048
const MAX_ACTIVITY_ITEMS = 12
const DRAG_ASSETS_DATA_TYPE = 'application/x-edgecms-assets'
const DRAG_FOLDER_DATA_TYPE = 'application/x-edgecms-folder'
const PREVIEW_MIN_ZOOM = 1
const PREVIEW_MAX_ZOOM = 4
const PREVIEW_ZOOM_STEP = 0.25
const HOVER_PREVIEW_DELAY_MS = 400
const EMPTY_ASSETS: Asset[] = []

function isPermanentUploadFailure(error: unknown) {
  if (!(error instanceof ApiClientError)) return false
  return Boolean(
    error.status ||
      error.code?.startsWith('ASSET_') ||
      error.code === 'IMAGE_PROCESSING_FAILED'
  )
}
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
  tenantSlug?: string | null
}

type UploadFileSelection = {
  file: File
  folderPath: string
}

type DirectoryInputProps = React.InputHTMLAttributes<HTMLInputElement> & {
  webkitdirectory?: string
}

function getFileRelativePath(file: File): string {
  return (file as File & { webkitRelativePath?: string }).webkitRelativePath ?? file.name
}

function buildUploadSelections(files: File[], currentPath: string): UploadFileSelection[] {
  return files.map((file) => {
    const relativePath = getFileRelativePath(file)
      .replace(/\\/g, '/')
      .split('/')
      .map((segment) => segment.trim())
      .filter(Boolean)
    const relativeFolders = relativePath.slice(0, -1)
    return {
      file,
      folderPath: normalizeFolderPath([currentPath, ...relativeFolders].filter(Boolean).join('/')),
    }
  })
}

type ManagerEntryParams = {
  assets: Asset[]
  sortedAssets: Asset[]
  currentPath: string
  customFolders: string[]
  normalizedSearchTerm: string
}

function isFolderUnderCurrentPath(folderParts: string[], currentParts: string[]) {
  for (let i = 0; i < currentParts.length; i++) {
    if (folderParts[i] !== currentParts[i]) return false
  }
  return true
}

function collectChildFolderPaths(folderPool: Iterable<string>, currentParts: string[]) {
  const childPaths = new Set<string>()
  for (const folder of folderPool) {
    const folderParts = folder.split('/').filter(Boolean)
    if (!isFolderUnderCurrentPath(folderParts, currentParts)) continue
    const nextSegment = folderParts[currentParts.length]
    if (!nextSegment) continue
    childPaths.add([...currentParts, nextSegment].join('/'))
  }
  return childPaths
}

function buildFolderEntry(path: string): FolderEntry {
  const segments = path.split('/')
  return { type: 'folder', path, name: segments[segments.length - 1] ?? path }
}

function folderEntryMatchesSearch(entry: FolderEntry, normalizedSearchTerm: string) {
  if (!normalizedSearchTerm) return true
  return (
    entry.name.toLowerCase().includes(normalizedSearchTerm) ||
    entry.path.toLowerCase().includes(normalizedSearchTerm)
  )
}

function buildManagerEntries({
  assets,
  sortedAssets,
  currentPath,
  customFolders,
  normalizedSearchTerm,
}: ManagerEntryParams): FileManagerEntry[] {
  const currentParts = currentPath.split('/').filter(Boolean)
  const folderPool = new Set<string>(customFolders)

  for (const asset of assets) {
    const { folder } = splitAssetFilename(asset.filename)
    if (folder) folderPool.add(folder)
  }

  const folderEntries = [...collectChildFolderPaths(folderPool, currentParts)]
    .sort((a, b) => a.localeCompare(b))
    .map((path) => buildFolderEntry(path))
    .filter((entry) => folderEntryMatchesSearch(entry, normalizedSearchTerm))

  const assetEntries: AssetEntry[] = sortedAssets
    .filter((asset) => splitAssetFilename(asset.filename).folder === currentPath)
    .map((asset) => ({ type: 'asset', asset }))

  return [...folderEntries, ...assetEntries]
}

type UploadConfigData = {
  maxUploadBytes?: number
  maxUploadDimension?: number
  allowedMimeTypes?: string[]
}

type UploadLimits = {
  allowedMimeTypes: string[]
  maxUploadBytes: number
  maxUploadDimension: number
  quality: number
  uploadAccept: string
}

type UploadOutcome = 'uploaded' | 'queued' | 'blocked' | 'failed'

type UploadOutcomeCounts = Record<UploadOutcome, number>

function resolveUploadLimits(
  config: UploadConfigData | undefined,
  quality: number
): UploadLimits {
  const allowedMimeTypes = normalizeAllowedAssetMimeTypes(config?.allowedMimeTypes ?? [])
  return {
    allowedMimeTypes,
    maxUploadBytes: config?.maxUploadBytes ?? DEFAULT_UPLOAD_MAX_BYTES,
    maxUploadDimension: config?.maxUploadDimension ?? DEFAULT_UPLOAD_MAX_DIMENSION,
    quality,
    uploadAccept: buildAssetAcceptValue(allowedMimeTypes),
  }
}

function optimizeSelectionForUpload(
  selection: UploadFileSelection,
  limits: UploadLimits
): Promise<UploadAssetInput> {
  return optimizeImageForUpload({
    file: selection.file,
    folderPath: selection.folderPath,
    quality: limits.quality / 100,
    maxDimension: limits.maxUploadDimension,
    maxUploadBytes: limits.maxUploadBytes,
  })
}

function isBlockedByUploadPolicy(selection: UploadFileSelection, limits: UploadLimits) {
  const mimeType = resolveFileMimeType(selection.file)
  if (!isFileAllowedForUpload(selection.file, limits.allowedMimeTypes)) return true
  return !mimeType.startsWith('image/') && selection.file.size > limits.maxUploadBytes
}

async function uploadOrQueueSelection(
  selection: UploadFileSelection,
  limits: UploadLimits,
  isOnline: boolean,
  upload: (input: UploadAssetInput) => Promise<unknown>
): Promise<UploadOutcome> {
  if (isBlockedByUploadPolicy(selection, limits)) return 'blocked'
  if (!isOnline) {
    try {
      await enqueueMediaUpload(await optimizeSelectionForUpload(selection, limits))
      return 'queued'
    } catch {
      return 'failed'
    }
  }
  // Mint the idempotency key BEFORE the first put and reuse the exact
  // same payload on the offline-fallback enqueue: a committed-but-
  // response-lost upload must replay by derived id, not duplicate.
  // R18 P2-23: the optimize step stays inside its own guard — one
  // unoptimizable image must report 'failed', not abort the batch.
  let keyed: Awaited<ReturnType<typeof optimizeSelectionForUpload>>
  try {
    keyed = { ...(await optimizeSelectionForUpload(selection, limits)) }
  } catch {
    return 'failed'
  }
  keyed.clientRequestId ??= crypto.randomUUID()
  try {
    await upload(keyed)
    return 'uploaded'
  } catch (error) {
    if (isPermanentUploadFailure(error)) return 'failed'
    try {
      await enqueueMediaUpload(keyed)
      return 'queued'
    } catch {
      return 'failed'
    }
  }
}

function recordUploadActivities(
  counts: UploadOutcomeCounts,
  recordActivity: (activity: Omit<MediaActivity, 'id' | 'createdAt'>) => void
) {
  if (counts.uploaded > 0) {
    recordActivity({
      title: 'Upload completed',
      detail: `${counts.uploaded} asset${counts.uploaded === 1 ? '' : 's'} uploaded`,
      status: 'success',
    })
  }
  if (counts.queued > 0) {
    recordActivity({
      title: 'Upload queued',
      detail: `${counts.queued} asset${counts.queued === 1 ? '' : 's'} queued for sync`,
      status: 'queued',
    })
  }
  if (counts.failed > 0) {
    recordActivity({
      title: 'Upload failed',
      detail: `${counts.failed} file${counts.failed === 1 ? '' : 's'} failed processing`,
      status: 'error',
    })
  }
}

function notifyUploadOutcome(counts: UploadOutcomeCounts) {
  if (counts.failed > 0) {
    toast.error('Some files could not be processed')
  }
  if (counts.uploaded > 0 || counts.queued > 0) {
    toast.success(
      `Processed uploads: ${counts.uploaded} uploaded, ${counts.queued} queued${counts.blocked > 0 ? `, ${counts.blocked} blocked` : ''}`
    )
  } else if (counts.blocked > 0) {
    toast.info(`No files uploaded. ${counts.blocked} blocked by tenant file policy.`)
  }
}

function isEditableTarget(target: HTMLElement | null) {
  if (!target) return false
  if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') return true
  return target.isContentEditable
}

type ManagerShortcutHandlers = {
  previewAssetId: string | null
  selectedAssetIds: string[]
  selectedFolderPath: string | null
  visibleAssetIds: string[]
  onSelectAll: (ids: string[]) => void
  onClearFolderSelection: () => void
  onRequestDelete: (ids: string[]) => void
  onOpenFolder: (path: string) => void
  onPreviewAsset: (assetId: string | null) => void
}

function handleSelectAllShortcut(event: KeyboardEvent, handlers: ManagerShortcutHandlers) {
  if (!event.metaKey && !event.ctrlKey) return false
  if (event.key.toLowerCase() !== 'a') return false
  event.preventDefault()
  handlers.onSelectAll(handlers.visibleAssetIds)
  handlers.onClearFolderSelection()
  return true
}

function handleDeleteShortcut(event: KeyboardEvent, handlers: ManagerShortcutHandlers) {
  if (event.key !== 'Delete' && event.key !== 'Backspace') return false
  if (handlers.selectedAssetIds.length > 0) {
    event.preventDefault()
    handlers.onRequestDelete(handlers.selectedAssetIds)
  }
  return true
}

function handleEnterShortcut(event: KeyboardEvent, handlers: ManagerShortcutHandlers) {
  if (event.key !== 'Enter') return
  if (handlers.selectedFolderPath) {
    event.preventDefault()
    handlers.onOpenFolder(handlers.selectedFolderPath)
    handlers.onClearFolderSelection()
    return
  }
  if (handlers.selectedAssetIds.length === 1) {
    event.preventDefault()
    handlers.onPreviewAsset(handlers.selectedAssetIds[0] ?? null)
  }
}

function handleManagerShortcut(event: KeyboardEvent, handlers: ManagerShortcutHandlers) {
  if (isEditableTarget(event.target as HTMLElement | null)) return
  if (handlers.previewAssetId) return
  if (handleSelectAllShortcut(event, handlers)) return
  if (handleDeleteShortcut(event, handlers)) return
  handleEnterShortcut(event, handlers)
}

function pickSingleAsset(assets: Asset[]) {
  return assets.length === 1 ? assets[0] : null
}

function resolvePreviewSelection(visibleAssets: Asset[], previewAssetId: string | null) {
  const previewIndex = previewAssetId
    ? visibleAssets.findIndex((asset) => asset.id === previewAssetId)
    : -1
  return {
    previewIndex,
    previewAsset: previewIndex >= 0 ? visibleAssets[previewIndex] : null,
  }
}

function resolveCurrentPath(
  controlledCurrentPath: string | undefined,
  internalCurrentPath: string
) {
  return controlledCurrentPath === undefined
    ? internalCurrentPath
    : normalizeFolderPath(controlledCurrentPath)
}

function resolvePreviewPath(
  asset: Asset,
  tenantSlug: string | null | undefined,
  preferred: string[] = ['large', 'medium']
) {
  const variant =
    preferred.map((key) => asset.variants.find((v) => v.variant === key)).find(Boolean) ??
    asset.variants[0]
  if (!variant) return ''
  return buildAssetVariantPath(asset, variant, tenantSlug)
}

type MediaManagerHeaderActionsProps = {
  isOnline: boolean
  isSyncingQueue: boolean
  pendingMediaCount: number
  selectedCount: number
  downloadAsset: Asset | null
  selectedAssetIds: string[]
  getAssetDownloadPath: (asset: Asset) => string
  onSyncQueue: () => void
  onDeleteSelected: () => void
}

function MediaManagerHeaderActions({
  isOnline,
  isSyncingQueue,
  pendingMediaCount,
  selectedCount,
  downloadAsset,
  selectedAssetIds,
  getAssetDownloadPath,
  onSyncQueue,
  onDeleteSelected,
}: MediaManagerHeaderActionsProps) {
  return (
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
      <Badge variant='outline'>{selectedCount} selected</Badge>
      {downloadAsset ? (
        <Button variant='outline' size='sm' asChild>
          <a
            href={getAssetDownloadPath(downloadAsset)}
            download={splitAssetFilename(downloadAsset.filename).basename}
          >
            <Download className='h-4 w-4' />
            Download Selected
          </a>
        </Button>
      ) : (
        <Button variant='outline' size='sm' disabled>
          <Download className='h-4 w-4' />
          Download Selected
        </Button>
      )}
      <Button
        variant='outline'
        onClick={onSyncQueue}
        disabled={!isOnline || isSyncingQueue}
        size='sm'
      >
        <RefreshCw className={cn('h-4 w-4', isSyncingQueue && 'animate-spin')} />
        Sync Queue
      </Button>
      <Button
        variant='destructive'
        onClick={onDeleteSelected}
        disabled={selectedAssetIds.length === 0}
        size='sm'
      >
        <Trash2 className='h-4 w-4' />
        Delete Selected
      </Button>
    </div>
  )
}

export function MediaManager({
  currentPath: controlledCurrentPath,
  onPathChange,
  tenantSlug,
}: MediaManagerProps) {
  const [searchTerm, setSearchTerm] = useState('')
  const [internalCurrentPath, setInternalCurrentPath] = useState(() =>
    normalizeFolderPath(controlledCurrentPath ?? '')
  )
  const [showQualitySettings, setShowQualitySettings] = useState(false)
  const [quality, setQuality] = useState(80)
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
  const filesUploadInputRef = useRef<HTMLInputElement>(null)
  const folderUploadInputRef = useRef<HTMLInputElement>(null)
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
  const uploadConfigQuery = useAssetUploadConfig()
  const uploadMutation = useUploadAsset()
  const updateFilenameMutation = useUpdateAssetFilename()
  const deleteAssetsMutation = useDeleteAssets()
  const restoreAssetsMutation = useRestoreAssets()
  const [showTrash, setShowTrash] = useState(false)
  const deletedAssetsQuery = useDeletedAssets(showTrash)
  const pendingMediaCount = useLiveQuery(
    async () => db.mediaQueue.where('status').equals('pending').count(),
    [],
    0
  )

  const currentPath = resolveCurrentPath(controlledCurrentPath, internalCurrentPath)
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

  const assets = assetsQuery.data ?? EMPTY_ASSETS
  const uploadLimits = resolveUploadLimits(uploadConfigQuery.data, quality)
  const { maxUploadBytes, maxUploadDimension, allowedMimeTypes, uploadAccept } = uploadLimits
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

  const entries = useMemo<FileManagerEntry[]>(
    () =>
      buildManagerEntries({
        assets,
        sortedAssets,
        currentPath,
        customFolders,
        normalizedSearchTerm,
      }),
    [assets, sortedAssets, currentPath, normalizedSearchTerm, customFolders]
  )

  const closeContextMenu = useCallback(() => setContextMenu({ open: false, x: 0, y: 0 }), [])
  const folderEntries = useMemo(
    () => entries.filter((entry): entry is FolderEntry => entry.type === 'folder'),
    [entries]
  )
  const assetEntries = useMemo(
    () => entries.filter((entry): entry is AssetEntry => entry.type === 'asset'),
    [entries]
  )
  const visibleAssets = useMemo(() => assetEntries.map((entry) => entry.asset), [assetEntries])
  const visibleAssetIds = useMemo(() => visibleAssets.map((asset) => asset.id), [visibleAssets])
  const visibleIndexById = useMemo(
    () => new Map(visibleAssetIds.map((id, index) => [id, index] as const)),
    [visibleAssetIds]
  )
  const selectedAssetIdSet = useMemo(() => new Set(selectedAssetIds), [selectedAssetIds])
  const librarySummary = useMemo(() => summarizeAssets(assets), [assets])
  const visibleSummary = useMemo(() => summarizeAssets(visibleAssets), [visibleAssets])
  const selectedAssets = useMemo(
    () => assets.filter((asset) => selectedAssetIdSet.has(asset.id)),
    [assets, selectedAssetIdSet]
  )
  const selectedDownloadAsset = pickSingleAsset(selectedAssets)
  const selectedSummary = useMemo(() => summarizeAssets(selectedAssets), [selectedAssets])
  const { previewIndex, previewAsset } = resolvePreviewSelection(visibleAssets, previewAssetId)

  const getPreviewPath = (asset: Asset, preferred?: string[]) =>
    resolvePreviewPath(asset, tenantSlug, preferred)
  const getAssetDownloadPath = (asset: Asset) => buildAssetDownloadPath(asset, tenantSlug)

  const copyAssetLink = useCallback(
    async (asset: Asset) => {
      const path = getAssetDownloadPath(asset)
      const url =
        typeof window === 'undefined'
          ? path
          : new URL(path, window.location.origin).toString()

      try {
        await navigator.clipboard.writeText(url)
        toast.success('Asset link copied to clipboard')
      } catch {
        toast.error('Failed to copy asset link')
      }
    },
    [tenantSlug]
  )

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

  const persistFolders = useCallback((folders: string[]) => {
    setCustomFolders(folders)
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem('edgecms:media-manager:folders', JSON.stringify(folders))
      } catch {
      }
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

  const restoreAssetsByIds = useCallback(
    async (ids: string[]) => {
      if (ids.length === 0) return
      try {
        const result = await restoreAssetsMutation.mutateAsync(ids)
        toast.success(
          `${result.restoredIds.length} asset${result.restoredIds.length === 1 ? '' : 's'} restored`
        )
        recordActivity({
          title: 'Restore completed',
          detail: `${result.restoredIds.length} asset${result.restoredIds.length === 1 ? '' : 's'} restored from trash`,
          status: 'success',
        })
      } catch {
        toast.error('Failed to restore assets')
        recordActivity({
          title: 'Restore failed',
          detail: `${ids.length} asset${ids.length === 1 ? '' : 's'} could not be restored`,
          status: 'error',
        })
      }
      await deletedAssetsQuery.refetch()
    },
    [deletedAssetsQuery, restoreAssetsMutation, recordActivity]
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
    const shortcutHandlers: ManagerShortcutHandlers = {
      previewAssetId,
      selectedAssetIds,
      selectedFolderPath,
      visibleAssetIds,
      onSelectAll: (ids) => setSelectedAssetIds(ids),
      onClearFolderSelection: () => setSelectedFolderPath(null),
      onRequestDelete: (ids) => setPendingDeleteIds(ids),
      onOpenFolder: (path) => setCurrentPath(path),
      onPreviewAsset: (assetId) => setPreviewState(assetId),
    }
    const onKeyDown = (event: KeyboardEvent) => handleManagerShortcut(event, shortcutHandlers)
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
    setSelectedAssetIds((prev) => {
      if (prev.length === 0) return prev
      const next = prev.filter((id) => assets.some((asset) => asset.id === id))
      return next.length === prev.length ? prev : next
    })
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

  const replayQueuedMediaRef = useRef(replayQueuedMedia)
  replayQueuedMediaRef.current = replayQueuedMedia

  useEffect(() => {
    setIsOnline(typeof navigator === 'undefined' ? true : navigator.onLine)
    const onOnline = () => setIsOnline(true)
    const onOffline = () => {
      setIsOnline(false)
    }
    window.addEventListener('online', onOnline)
    window.addEventListener('offline', onOffline)
    return () => {
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', onOffline)
    }
  }, [])

  useEffect(() => {
    if (isOnline) void replayQueuedMediaRef.current(true)
  }, [isOnline])

  const queueAwareUpload = async (files: File[]) => {
    const selections = buildUploadSelections(files, currentPath)
    const uploadBatch = selections.slice(0, MAX_UPLOAD_BATCH_SIZE)
    if (selections.length > MAX_UPLOAD_BATCH_SIZE) {
      toast.info(
        `Upload batch limited to ${MAX_UPLOAD_BATCH_SIZE} files. ${selections.length - MAX_UPLOAD_BATCH_SIZE} skipped.`
      )
    }

    const counts: UploadOutcomeCounts = { uploaded: 0, queued: 0, blocked: 0, failed: 0 }
    for (const selection of uploadBatch) {
      const outcome = await uploadOrQueueSelection(
        selection,
        uploadLimits,
        isOnline,
        (input) => uploadMutation.mutateAsync(input)
      )
      counts[outcome] += 1
    }

    recordUploadActivities(counts, recordActivity)
    notifyUploadOutcome(counts)

    await assetsQuery.refetch()
  }

  const handleUploadInputChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? [])
    event.target.value = ''
    if (files.length === 0) return
    await queueAwareUpload(files)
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
          <MediaManagerHeaderActions
            isOnline={isOnline}
            isSyncingQueue={isSyncingQueue}
            pendingMediaCount={pendingMediaCount}
            selectedCount={selectedSummary.count}
            downloadAsset={selectedDownloadAsset}
            selectedAssetIds={selectedAssetIds}
            getAssetDownloadPath={getAssetDownloadPath}
            onSyncQueue={() => void replayQueuedMedia()}
            onDeleteSelected={() => setPendingDeleteIds(selectedAssetIds)}
          />
        </div>

        <div className='mt-4 flex justify-end'>
          <Button
            variant={showTrash ? 'secondary' : 'outline'}
            onClick={() => setShowTrash((prev) => !prev)}
            size='sm'
          >
            <Trash2 className='h-4 w-4' />
            Trash
          </Button>
        </div>

        {showTrash && (
          <Card className='mt-4'>
            <CardContent className='space-y-2 p-4 sm:p-5'>
              <p className='text-sm font-medium'>Trash — deleted assets</p>
              {deletedAssetsQuery.isPending ? (
                <p className='text-sm text-muted-foreground'>Loading trash…</p>
              ) : (deletedAssetsQuery.data ?? []).length === 0 ? (
                <p className='text-sm text-muted-foreground'>No deleted assets.</p>
              ) : (
                <ul className='space-y-1'>
                  {(deletedAssetsQuery.data ?? []).map((asset) => (
                    <li key={asset.id} className='flex items-center justify-between gap-2 text-sm'>
                      <span className='truncate'>{asset.filename}</span>
                      <Button
                        variant='outline'
                        size='sm'
                        disabled={restoreAssetsMutation.isPending}
                        onClick={() => void restoreAssetsByIds([asset.id])}
                      >
                        <RotateCcw className='h-4 w-4' />
                        Restore
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        )}

        <Card className='mt-4'>
          <CardContent className='space-y-4 p-4 sm:p-5'>
            <MediaToolbar
              searchTerm={searchTerm}
              onSearchTermChange={setSearchTerm}
              mimeCategoryFilter={mimeCategoryFilter}
              onMimeCategoryFilterChange={setMimeCategoryFilter}
              mimeCategoryOptions={mimeCategoryOptions}
              sortBy={sortBy}
              onSortByChange={setSortBy}
              sortDirection={sortDirection}
              onSortDirectionToggle={() =>
                setSortDirection((prev) =>
                  prev === 'asc' ? 'desc' : 'asc'
                )
              }
              viewMode={viewMode}
              onViewModeChange={setViewMode}
              breadcrumbItems={breadcrumbItems}
              currentPath={currentPath}
              onPathChange={(path) => {
                setCurrentPath(path)
                setSelectedFolderPath(null)
              }}
              onFolderDrop={onFolderDrop}
              dragAssetDataType={DRAG_ASSETS_DATA_TYPE}
              dragFolderDataType={DRAG_FOLDER_DATA_TYPE}
              totalAssetCount={assets.length}
              librarySummary={librarySummary}
              visibleSummary={visibleSummary}
              selectedSummary={selectedSummary}
              pendingMediaCount={pendingMediaCount}
              onStartCreatingFolder={startCreatingFolder}
              onUploadFiles={() => filesUploadInputRef.current?.click()}
              onUploadFolder={() => folderUploadInputRef.current?.click()}
              showQualitySettings={showQualitySettings}
              onToggleQualitySettings={() =>
                setShowQualitySettings((prev) => !prev)
              }
              quality={quality}
              onQualityChange={setQuality}
              maxUploadBytes={maxUploadBytes}
              maxUploadDimension={maxUploadDimension}
              allowedMimeTypes={allowedMimeTypes}
            />
            <input
              ref={filesUploadInputRef}
              type='file'
              accept={uploadAccept}
              multiple
              className='hidden'
              onChange={(event) => void handleUploadInputChange(event)}
            />
            <input
              ref={folderUploadInputRef}
              type='file'
              accept={uploadAccept}
              multiple
              className='hidden'
              onChange={(event) => void handleUploadInputChange(event)}
              {...({ webkitdirectory: '' } satisfies DirectoryInputProps)}
            />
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
              <MediaGridView
                folderEntries={folderEntries}
                assetEntries={assetEntries}
                newFolderDraft={newFolderDraft}
                newFolderInputRef={newFolderInputRef}
                setNewFolderDraft={setNewFolderDraft}
                commitCreatingFolder={commitCreatingFolder}
                cancelCreatingFolder={cancelCreatingFolder}
                selectedFolderPath={selectedFolderPath}
                renamingFolderPath={renamingFolderPath}
                renameFolderInputRef={renameFolderInputRef}
                renamingFolderName={renamingFolderName}
                setRenamingFolderName={setRenamingFolderName}
                commitRenamingFolder={commitRenamingFolder}
                cancelRenamingFolder={cancelRenamingFolder}
                handleFolderClick={handleFolderClick}
                onOpenFolder={(path) => {
                  setCurrentPath(path)
                  setSelectedFolderPath(null)
                }}
                onContextMenuFolder={(event, entry) => {
                  event.preventDefault()
                  setSelectedFolderPath(entry.path)
                  setSelectedAssetIds([])
                  setContextMenu({ open: true, x: event.clientX, y: event.clientY, entry })
                }}
                onFolderDrop={onFolderDrop}
                selectedAssetIds={selectedAssetIds}
                selectedAssetIdSet={selectedAssetIdSet}
                visibleIndexById={visibleIndexById}
                handleAssetClick={handleAssetClick}
                openPreviewAt={openPreviewAt}
                onContextMenuAsset={(event, entry, assetIndex) => {
                  event.preventDefault()
                  if (!selectedAssetIds.includes(entry.asset.id)) {
                    setSelectedAssetIds([entry.asset.id])
                    setAnchorIndex(assetIndex)
                  }
                  setSelectedFolderPath(null)
                  setContextMenu({
                    open: true,
                    x: event.clientX,
                    y: event.clientY,
                    entry,
                  })
                }}
                getAssetDownloadPath={getAssetDownloadPath}
                getPreviewPath={getPreviewPath}
                scheduleHoverPreview={scheduleHoverPreview}
                clearHoverPreview={clearHoverPreview}
                formatUpdatedDate={formatUpdatedDate}
              />
            ) : (
              <MediaListView
                entries={entries}
                currentPath={currentPath}
                newFolderDraft={newFolderDraft}
                newFolderInputRef={newFolderInputRef}
                setNewFolderDraft={setNewFolderDraft}
                commitCreatingFolder={commitCreatingFolder}
                cancelCreatingFolder={cancelCreatingFolder}
                selectedFolderPath={selectedFolderPath}
                renamingFolderPath={renamingFolderPath}
                renameFolderInputRef={renameFolderInputRef}
                renamingFolderName={renamingFolderName}
                setRenamingFolderName={setRenamingFolderName}
                commitRenamingFolder={commitRenamingFolder}
                cancelRenamingFolder={cancelRenamingFolder}
                handleFolderClick={handleFolderClick}
                onOpenFolder={(path) => {
                  setCurrentPath(path)
                  setSelectedFolderPath(null)
                }}
                onContextMenuFolder={(event, entry) => {
                  event.preventDefault()
                  setSelectedFolderPath(entry.path)
                  setSelectedAssetIds([])
                  setContextMenu({ open: true, x: event.clientX, y: event.clientY, entry })
                }}
                onFolderDrop={onFolderDrop}
                selectedAssetIds={selectedAssetIds}
                selectedAssetIdSet={selectedAssetIdSet}
                visibleIndexById={visibleIndexById}
                handleAssetClick={handleAssetClick}
                openPreviewAt={openPreviewAt}
                onContextMenuAsset={(event, entry, assetIndex) => {
                  event.preventDefault()
                  if (!selectedAssetIds.includes(entry.asset.id)) {
                    setSelectedAssetIds([entry.asset.id])
                    setAnchorIndex(assetIndex)
                  }
                  setSelectedFolderPath(null)
                  setContextMenu({
                    open: true,
                    x: event.clientX,
                    y: event.clientY,
                    entry,
                  })
                }}
                getPreviewPath={getPreviewPath}
                formatUploadedDate={formatUploadedDate}
              />
            )}

            <ActivityLogPanel
              activityLog={activityLog}
              onClear={() => setActivityLog([])}
            />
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
          <HoverPreview
            hoverPreview={hoverPreview}
            hoverPreviewLayout={hoverPreviewLayout}
            popupRef={hoverPreviewPopupRef}
            formatAssetDimensions={formatAssetDimensions}
            formatUpdatedDate={formatUpdatedDate}
            formatUploadedDate={formatUploadedDate}
          />
        )}

        {contextMenu.open && (
          <MediaContextMenu
            contextMenu={contextMenu}
            selectedAssetIds={selectedAssetIds}
            getAssetDownloadPath={getAssetDownloadPath}
            getAssetSizeLabel={getAssetSizeLabel}
            onOpenFolder={setCurrentPath}
            onMoveSelectedToFolder={(path) =>
              void moveAssetsToFolder(selectedAssetIds, path)
            }
            onRenameFolder={startRenamingFolder}
            onOpenPreview={openPreviewAt}
            onCopyAssetLink={(asset) => void copyAssetLink(asset)}
            onOpenContainingFolder={setCurrentPath}
            onDeleteAsset={(id) => setPendingDeleteIds([id])}
            onClose={closeContextMenu}
          />
        )}

        {previewAsset && (
          <MediaPreviewModal
            previewAsset={previewAsset}
            previewZoom={previewZoom}
            previewIndex={previewIndex}
            visibleAssetsCount={visibleAssets.length}
            previewDialogRef={previewDialogRef}
            getPreviewPath={getPreviewPath}
            getDownloadPath={getAssetDownloadPath}
            getAssetSizeLabel={getAssetSizeLabel}
            onClose={() => setPreviewState(null)}
            onPrev={() => goPreview(-1)}
            onNext={() => goPreview(1)}
            onZoomIn={() => changePreviewZoom(PREVIEW_ZOOM_STEP)}
            onZoomOut={() => changePreviewZoom(-PREVIEW_ZOOM_STEP)}
            onZoomReset={resetPreviewZoom}
            onTrapFocus={trapPreviewFocus}
            minZoom={PREVIEW_MIN_ZOOM}
            maxZoom={PREVIEW_MAX_ZOOM}
          />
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
