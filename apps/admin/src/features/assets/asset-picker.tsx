import {
  ArrowUpDown,
  Check,
  ChevronLeft,
  ChevronRight,
  Image as ImageIcon,
  RefreshCw,
  Search,
  X,
} from 'lucide-react'
import {
  type Dispatch,
  type KeyboardEvent,
  type ReactNode,
  type SetStateAction,
  useEffect,
  useMemo,
  useState,
} from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { ScrollArea } from '@/components/ui/scroll-area'
import { getCurrentTenantSlug, TENANT_SWITCH_EVENT } from '@/lib/tenant-storage'
import { cn } from '@/lib/utils'
import { type Asset, useAssets, useSemanticAssetSearch } from './api'
import { assetMatchesManagerQuery, buildAssetVariantPath } from './media-manager-utils'
import { splitAssetFilename } from './media-utils'

type AssetSelection = { assetId: string; variant?: string }
type AssetPickerValue = AssetSelection | AssetSelection[] | null | undefined
type AssetSortKey = 'newest' | 'name' | 'size'
type AssetSortDirection = 'asc' | 'desc'
type SelectedAsset = { asset: Asset; selection: AssetSelection }

type AssetPickerProps = {
  value?: AssetPickerValue
  onChange: (value: AssetSelection | AssetSelection[] | null) => void
  disabled?: boolean
  smartKeywords?: string[]
  // R42 PE-184: media field constraints (accept tokens + size cap),
  // enforced server-side on save; the picker filters to matches.
  accept?: string
  maxSizeBytes?: number
}


/**
 * R42 PE-184: media-field constraint helpers. Token/size semantics
 * mirror the server validator (mediaMimeAccepted in entries.service):
 * `.ext` matches filename suffix, `type/*` matches MIME prefix, other
 * tokens match MIME exactly; the size cap is inclusive.
 */
export function parseAcceptTokens(accept?: string): string[] {
  if (!accept) return []
  return accept
    .split(',')
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean)
}

export function assetMatchesFieldConstraints(
  asset: { mimeType?: string; filename?: string; size?: number },
  acceptTokens: string[],
  maxSizeBytes: number | null
): boolean {
  if (maxSizeBytes !== null && typeof asset.size === 'number' && asset.size > maxSizeBytes) {
    return false
  }
  if (acceptTokens.length === 0) return true
  const mime = (asset.mimeType ?? '').toLowerCase()
  const filename = (asset.filename ?? '').toLowerCase()
  return acceptTokens.some((token) => {
    if (token.startsWith('.')) return filename.endsWith(token)
    if (token.endsWith('/*')) return mime.startsWith(token.slice(0, -1))
    return mime === token
  })
}

export function formatMediaConstraintsHint(accept?: string, maxSizeBytes?: number): string | null {
  const tokens = parseAcceptTokens(accept)
  const parts: string[] = []
  if (tokens.length > 0) parts.push(`Accepted types: ${tokens.join(', ')}`)
  if (typeof maxSizeBytes === 'number' && maxSizeBytes > 0) {
    parts.push(`Max size: ${formatByteSize(maxSizeBytes)}`)
  }
  return parts.length > 0 ? parts.join(' · ') : null
}

function formatByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${trimFixed(bytes / (1024 * 1024))} MB`
  if (bytes >= 1024) return `${trimFixed(bytes / 1024)} KB`
  return `${bytes} B`
}

function trimFixed(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1)
}

function resolveVariant(asset: Asset, variant?: string): string | undefined {
  if (!asset.variants.length) return undefined
  const explicit = asset.variants.find((candidate) => candidate.variant === variant)
  if (explicit) return explicit.variant
  return asset.variants[0]?.variant
}

function pickDisplayVariant(asset: Asset): string | undefined {
  for (const key of ['thumbnail', 'small', 'medium', 'large']) {
    if (asset.variants.some((candidate) => candidate.variant === key)) return key
  }
  return asset.variants[0]?.variant
}

function buildPreviewSrc(asset: Asset, variant?: string, tenantSlug?: string | null): string | null {
  const preferred =
    asset.variants.find((candidate) => candidate.variant === variant) ??
    ['medium', 'large', 'small', 'thumbnail']
      .map((key) => asset.variants.find((candidate) => candidate.variant === key))
      .find(Boolean) ??
    asset.variants[0]

  if (!preferred) return null
  return buildAssetVariantPath(asset, preferred, tenantSlug)
}

function isImageAsset(asset: Asset): boolean {
  return asset.mimeType.startsWith('image/')
}

function useActiveTenantSlug(): string | null {
  const [tenantSlug, setTenantSlug] = useState(() => getCurrentTenantSlug())

  useEffect(() => {
    const updateTenantSlug = () => setTenantSlug(getCurrentTenantSlug())

    window.addEventListener(TENANT_SWITCH_EVENT, updateTenantSlug)
    window.addEventListener('storage', updateTenantSlug)

    return () => {
      window.removeEventListener(TENANT_SWITCH_EVENT, updateTenantSlug)
      window.removeEventListener('storage', updateTenantSlug)
    }
  }, [])

  return tenantSlug
}

function normalizeSelection(value: AssetPickerValue): AssetSelection[] {
  const raw = Array.isArray(value) ? value : value ? [value] : []
  const unique = new Map<string, AssetSelection>()
  for (const item of raw) {
    if (!item?.assetId) continue
    unique.set(item.assetId, { assetId: item.assetId, variant: item.variant })
  }
  return [...unique.values()]
}

function joinSmartQuery(smartKeywords?: string[]): string {
  return (smartKeywords ?? [])
    .map((part) => part.trim())
    .filter(Boolean)
    .join(' ')
    .trim()
}

function resolveSelectedAssets(assets: Asset[], selection: AssetSelection[]): SelectedAsset[] {
  const resolved: SelectedAsset[] = []
  for (const item of selection) {
    const asset = assets.find((candidate) => candidate.id === item.assetId)
    if (!asset) continue
    resolved.push({
      asset,
      selection: { assetId: item.assetId, variant: resolveVariant(asset, item.variant) },
    })
  }
  return resolved
}

function filterAssetsByQueryAndFolder(
  assets: Asset[],
  query: string,
  folderFilter: string
): Asset[] {
  return assets.filter((asset) => {
    const { folder } = splitAssetFilename(asset.filename)
    if (folderFilter !== 'all' && folder !== folderFilter) return false
    return assetMatchesManagerQuery(asset, query)
  })
}

function constrainSemanticAssets(semanticAssets: Asset[], query: string): Asset[] {
  if (!query.trim()) return semanticAssets
  return semanticAssets.filter((asset) => assetMatchesManagerQuery(asset, query))
}

function resolveDisplayedAssets(
  semanticSearchEnabled: boolean,
  semanticAssets: Asset[],
  filteredAssets: Asset[]
): Asset[] {
  if (semanticSearchEnabled && semanticAssets.length > 0) return semanticAssets
  return filteredAssets
}

function assetCreatedAtTime(asset: Asset): number {
  const time = Date.parse(asset.createdAt ?? '')
  return Number.isNaN(time) ? 0 : time
}

function compareAssets(a: Asset, b: Asset, sortBy: AssetSortKey): number {
  if (sortBy === 'name') return a.filename.localeCompare(b.filename)
  if (sortBy === 'size') {
    return a.size === b.size ? a.filename.localeCompare(b.filename) : a.size - b.size
  }

  const aTime = assetCreatedAtTime(a)
  const bTime = assetCreatedAtTime(b)
  if (aTime === bTime) return a.filename.localeCompare(b.filename)
  return aTime - bTime
}

function sortAssets(
  assets: Asset[],
  sortBy: AssetSortKey,
  sortDirection: AssetSortDirection
): Asset[] {
  const direction = sortDirection === 'asc' ? 1 : -1
  return [...assets].sort((a, b) => compareAssets(a, b, sortBy) * direction)
}

function splitFolderSegments(folderFilter: string): string[] {
  if (folderFilter === 'all') return []
  return folderFilter.split('/').filter(Boolean)
}

function parentFolderOf(segments: string[]): string {
  const next = segments.slice(0, -1)
  return next.length ? next.join('/') : 'all'
}

function lastPathSegment(path: string): string {
  const parts = path.split('/')
  return parts[parts.length - 1] ?? path
}

function directChildOf(baseSegments: string[], folder: string): string | null {
  const parts = folder.split('/').filter(Boolean)
  for (let i = 0; i < baseSegments.length; i++) {
    if (parts[i] !== baseSegments[i]) return null
  }
  if (parts.length <= baseSegments.length) return null
  return parts.slice(0, baseSegments.length + 1).join('/')
}

function collectDirectChildFolders(assets: Asset[], folderFilter: string): string[] {
  const baseSegments = splitFolderSegments(folderFilter)
  const children = new Set<string>()
  for (const asset of assets) {
    const { folder } = splitAssetFilename(asset.filename)
    if (!folder) continue
    const child = directChildOf(baseSegments, folder)
    if (child) children.add(child)
  }
  return [...children].sort((a, b) => a.localeCompare(b))
}

function hasSelectionDrift(canonical: AssetSelection[], current: AssetSelection[]): boolean {
  if (canonical.length !== current.length) return true
  return canonical.some((selection, index) => {
    const item = current[index]
    if (!item) return true
    return item.assetId !== selection.assetId || item.variant !== selection.variant
  })
}

function reselectActiveAsset(
  selection: AssetSelection[],
  asset: Asset,
  currentVariant?: string
): AssetSelection[] {
  const refreshed = {
    assetId: asset.id,
    variant: resolveVariant(asset, currentVariant),
  }
  const next = [...selection]
  const existingIndex = next.findIndex((item) => item.assetId === refreshed.assetId)
  if (existingIndex >= 0) {
    next[existingIndex] = refreshed
    return next
  }

  next.push(refreshed)
  return next
}

function toggleAssetSelection(selection: AssetSelection[], asset: Asset): AssetSelection[] {
  if (selection.some((item) => item.assetId === asset.id)) {
    return selection.filter((item) => item.assetId !== asset.id)
  }
  return [...selection, { assetId: asset.id, variant: resolveVariant(asset) }]
}

function activeIndexAfterAdd(selection: AssetSelection[], assetId: string): number {
  const index = selection.findIndex((item) => item.assetId === assetId)
  return index >= 0 ? index : 0
}

function previewAltText(selectedCount: number, activeIndex: number): string {
  if (selectedCount <= 1) return 'Selected asset preview'
  return `Selected asset ${activeIndex + 1} of ${selectedCount}`
}

function resolvePreview(
  asset: Asset | null,
  selection: AssetSelection | null,
  tenantSlug: string | null
): { src: string | null; isImage: boolean } {
  if (!asset || !selection) return { src: null, isImage: false }
  return {
    src: buildPreviewSrc(asset, selection.variant, tenantSlug),
    isImage: isImageAsset(asset),
  }
}

function emitSelection(
  next: AssetSelection[],
  valueIsArray: boolean,
  onChange: AssetPickerProps['onChange']
) {
  if (next.length === 0) {
    onChange(null)
    return
  }
  if (next.length === 1 && !valueIsArray) {
    onChange(next[0])
    return
  }
  onChange(next)
}

const floatingButtonClass =
  'size-8 rounded-full border border-white/40 bg-background/70 backdrop-blur-sm'

function PreviewIconButton({
  icon,
  label,
  className,
  disabled,
  onClick,
}: {
  icon: ReactNode
  label: string
  className?: string
  disabled?: boolean
  onClick: () => void
}) {
  return (
    <Button
      type='button'
      variant='secondary'
      size='icon'
      className={cn(floatingButtonClass, className)}
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
    >
      {icon}
    </Button>
  )
}

function EmptyPreviewState({ disabled, onOpen }: { disabled?: boolean; onOpen: () => void }) {
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    onOpen()
  }

  return (
    <div
      role='button'
      tabIndex={disabled ? -1 : 0}
      className='flex h-full cursor-pointer flex-col items-center justify-center gap-2 bg-muted/40 text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring'
      onClick={() => {
        if (!disabled) onOpen()
      }}
      onKeyDown={handleKeyDown}
      aria-label='Open asset browser from empty state'
      aria-disabled={disabled ? 'true' : undefined}
    >
      <ImageIcon className='size-8' aria-hidden />
      <p className='text-sm font-medium text-foreground/85'>No asset selected</p>
      <p className='text-xs text-muted-foreground'>
        Tap any thumbnail to add it to the preview queue.
      </p>
    </div>
  )
}

function SelectionDots({
  count,
  activeIndex,
  disabled,
  onSelectIndex,
}: {
  count: number
  activeIndex: number
  disabled?: boolean
  onSelectIndex: (index: number) => void
}) {
  return (
    <div className='absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-1.5'>
      {Array.from({ length: count }, (_, index) => index).map((index) => (
        <button
          key={`selected-dot-${index}`}
          type='button'
          onClick={() => onSelectIndex(index)}
          disabled={disabled}
          aria-label={`Go to selected asset ${index + 1}`}
          className={cn(
            'h-2.5 rounded-full transition-all',
            index === activeIndex ? 'w-6 bg-white shadow' : 'w-2.5 bg-white/60 hover:bg-white/80'
          )}
        />
      ))}
    </div>
  )
}

type PreviewSurfaceProps = {
  disabled?: boolean
  previewSrc: string | null
  isImage: boolean
  altText: string
  selectedCount: number
  activeIndex: number
  showNavigation: boolean
  hasActiveAsset: boolean
  onToggleBrowser: () => void
  onOpenBrowser: () => void
  onReselect: () => void
  onClear: () => void
  onSelectPrevious: () => void
  onSelectNext: () => void
  onSelectIndex: (index: number) => void
}

function PreviewSurface({
  disabled,
  previewSrc,
  isImage,
  altText,
  selectedCount,
  activeIndex,
  showNavigation,
  hasActiveAsset,
  onToggleBrowser,
  onOpenBrowser,
  onReselect,
  onClear,
  onSelectPrevious,
  onSelectNext,
  onSelectIndex,
}: PreviewSurfaceProps) {
  return (
    <div className='relative h-72 overflow-hidden rounded-xl border bg-muted/20'>
      {previewSrc && isImage ? (
        <img src={previewSrc} alt={altText} className='h-full w-full object-contain' />
      ) : (
        <EmptyPreviewState disabled={disabled} onOpen={onOpenBrowser} />
      )}

      <div className='pointer-events-none absolute inset-0 bg-gradient-to-t from-black/25 via-transparent to-black/10' />

      <div className='absolute left-3 top-3'>
        <PreviewIconButton
          icon={<Search className='size-4' />}
          label='Open asset browser'
          disabled={disabled}
          onClick={onToggleBrowser}
        />
      </div>

      <div className='absolute right-3 top-3 flex items-center gap-2'>
        <PreviewIconButton
          icon={<RefreshCw className='size-4' />}
          label='Reselect current asset'
          disabled={disabled || !hasActiveAsset}
          onClick={onReselect}
        />
        <PreviewIconButton
          icon={<X className='size-4' />}
          label='Clear selection'
          disabled={disabled || selectedCount === 0}
          onClick={onClear}
        />
      </div>

      {showNavigation && (
        <>
          <PreviewIconButton
            icon={<ChevronLeft className='size-4' />}
            label='Previous selected asset'
            className='absolute left-3 top-1/2 -translate-y-1/2'
            disabled={disabled}
            onClick={onSelectPrevious}
          />
          <PreviewIconButton
            icon={<ChevronRight className='size-4' />}
            label='Next selected asset'
            className='absolute right-3 top-1/2 -translate-y-1/2'
            disabled={disabled}
            onClick={onSelectNext}
          />
        </>
      )}

      {selectedCount > 1 && (
        <SelectionDots
          count={selectedCount}
          activeIndex={activeIndex}
          disabled={disabled}
          onSelectIndex={onSelectIndex}
        />
      )}

      <div className='absolute bottom-3 left-3 rounded-full border border-white/40 bg-background/70 px-2.5 py-1 text-xs text-foreground backdrop-blur-sm'>
        {selectedCount} selected
      </div>
    </div>
  )
}

type BrowserToolbarProps = {
  disabled?: boolean
  query: string
  semanticSearchEnabled: boolean
  sortBy: AssetSortKey
  onQueryChange: Dispatch<SetStateAction<string>>
  onSemanticToggle: () => void
  onSortChange: (sortBy: AssetSortKey) => void
  onSortDirectionToggle: () => void
  onClose: () => void
}

function BrowserToolbar({
  disabled,
  query,
  semanticSearchEnabled,
  sortBy,
  onQueryChange,
  onSemanticToggle,
  onSortChange,
  onSortDirectionToggle,
  onClose,
}: BrowserToolbarProps) {
  return (
    <div className='flex items-center gap-2'>
      <div className='relative flex-1'>
        <Search className='absolute left-2.5 top-2.5 size-4 text-muted-foreground' />
        <Input
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          placeholder='Search assets'
          className='pl-8'
          disabled={disabled}
        />
      </div>
      <Button
        type='button'
        size='icon'
        variant={semanticSearchEnabled ? 'secondary' : 'outline'}
        onClick={onSemanticToggle}
        aria-label={semanticSearchEnabled ? 'Disable semantic ranking' : 'Enable semantic ranking'}
        disabled={disabled}
      >
        <RefreshCw className='size-4' />
      </Button>
      <label htmlFor='asset-sort' className='sr-only'>
        Sort assets
      </label>
      <select
        id='asset-sort'
        aria-label='Sort assets'
        value={sortBy}
        onChange={(event) => onSortChange(event.target.value as AssetSortKey)}
        className='h-9 rounded-md border border-input bg-background px-2 text-sm'
        disabled={disabled}
      >
        <option value='newest'>Newest</option>
        <option value='name'>Name</option>
        <option value='size'>Size</option>
      </select>
      <Button
        type='button'
        size='icon'
        variant='outline'
        onClick={onSortDirectionToggle}
        aria-label='Toggle sort direction'
        disabled={disabled}
      >
        <ArrowUpDown className='size-4' />
      </Button>
      <Button
        type='button'
        size='icon'
        variant='outline'
        onClick={onClose}
        aria-label='Close asset browser'
        disabled={disabled}
      >
        <X className='size-4' />
      </Button>
    </div>
  )
}

function FolderBreadcrumb({
  folderFilter,
  segments,
  onSelectFolder,
}: {
  folderFilter: string
  segments: string[]
  onSelectFolder: (folder: string) => void
}) {
  return (
    <div className='flex items-center gap-1 overflow-x-auto whitespace-nowrap text-xs text-muted-foreground'>
      <span className='text-foreground/80'>Folder:</span>
      <button
        type='button'
        className={cn(
          'underline-offset-4 hover:underline',
          folderFilter === 'all' ? 'text-foreground font-medium' : ''
        )}
        onClick={() => onSelectFolder('all')}
      >
        All
      </button>
      {segments.map((segment, index) => {
        const nextFolder = segments.slice(0, index + 1).join('/')
        return (
          <span key={nextFolder} className='inline-flex items-center gap-1'>
            <span>/</span>
            <button
              type='button'
              className={cn(
                'underline-offset-4 hover:underline',
                nextFolder === folderFilter ? 'text-foreground font-medium' : ''
              )}
              onClick={() => onSelectFolder(nextFolder)}
            >
              {segment}
            </button>
          </span>
        )
      })}
    </div>
  )
}

function DirectoryNav({
  disabled,
  canNavigateUp,
  segments,
  childFolders,
  onSelectFolder,
}: {
  disabled?: boolean
  canNavigateUp: boolean
  segments: string[]
  childFolders: string[]
  onSelectFolder: (folder: string) => void
}) {
  return (
    <div className='flex items-center gap-2 overflow-x-auto whitespace-nowrap'>
      {canNavigateUp && (
        <Button
          type='button'
          variant='outline'
          size='sm'
          onClick={() => onSelectFolder(parentFolderOf(segments))}
          aria-label='Navigate up directory'
          disabled={disabled}
        >
          Up
        </Button>
      )}
      {childFolders.map((path) => (
        <Button
          key={path}
          type='button'
          variant='ghost'
          size='sm'
          onClick={() => onSelectFolder(path)}
          aria-label={`Open directory ${path}`}
          disabled={disabled}
        >
          {lastPathSegment(path)}
        </Button>
      ))}
    </div>
  )
}

function FolderTrail({
  assetId,
  segments,
  onSelectFolder,
}: {
  assetId: string
  segments: string[]
  onSelectFolder: (folder: string) => void
}) {
  if (!segments.length) {
    return (
      <button
        type='button'
        className='underline-offset-4 hover:underline'
        onClick={(event) => {
          event.preventDefault()
          event.stopPropagation()
          onSelectFolder('all')
        }}
        aria-label='Filter folder /'
      >
        /
      </button>
    )
  }

  return (
    <>
      {segments.map((segment, index) => {
        const nextFolder = segments.slice(0, index + 1).join('/')
        return (
          <span key={`${assetId}-folder-${nextFolder}`} className='inline-flex items-center gap-1'>
            {index > 0 ? <span>/</span> : null}
            <button
              type='button'
              className='underline-offset-4 hover:underline'
              onClick={(event) => {
                event.preventDefault()
                event.stopPropagation()
                onSelectFolder(nextFolder)
              }}
              aria-label={`Filter folder ${nextFolder}`}
            >
              {segment}
            </button>
          </span>
        )
      })}
    </>
  )
}

type AssetCardProps = {
  asset: Asset
  disabled?: boolean
  isSelected: boolean
  tenantSlug: string | null
  onToggle: (asset: Asset) => void
  onSelectFolder: (folder: string) => void
}

function AssetCard({
  asset,
  disabled,
  isSelected,
  tenantSlug,
  onToggle,
  onSelectFolder,
}: AssetCardProps) {
  const cardPreview = buildPreviewSrc(asset, pickDisplayVariant(asset), tenantSlug)
  const { folder, basename } = splitAssetFilename(asset.filename)
  const folderSegments = folder.split('/').filter(Boolean)

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    onToggle(asset)
  }

  return (
    <div
      role='button'
      tabIndex={disabled ? -1 : 0}
      className={cn(
        'relative overflow-hidden rounded-md border bg-muted/30 text-left transition-all',
        isSelected
          ? 'border-primary ring-2 ring-primary/30'
          : 'border-border hover:border-primary/40'
      )}
      onClick={() => onToggle(asset)}
      onKeyDown={handleKeyDown}
      aria-label={`Toggle asset selection ${asset.id}`}
      aria-disabled={disabled ? 'true' : undefined}
    >
      <div className='aspect-square w-full'>
        {cardPreview && isImageAsset(asset) ? (
          <img
            src={cardPreview}
            alt='Asset option preview'
            className='h-full w-full object-cover'
            loading='lazy'
            decoding='async'
          />
        ) : (
          <div className='flex h-full items-center justify-center bg-muted text-muted-foreground'>
            <ImageIcon className='size-6' aria-hidden />
          </div>
        )}
      </div>
      <span
        className={cn(
          'absolute right-2 top-2 inline-flex size-6 items-center justify-center rounded-full border backdrop-blur-sm',
          isSelected
            ? 'border-primary bg-primary text-primary-foreground'
            : 'border-white/50 bg-background/60 text-transparent'
        )}
        aria-hidden
      >
        <Check className='size-3.5' />
      </span>
      <div className='pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 to-transparent px-2 pb-2 pt-8 text-left'>
        <p className='truncate text-[11px] font-medium text-white'>{basename || asset.filename}</p>
        <div className='pointer-events-auto flex flex-wrap items-center gap-1 text-[10px] text-white/80'>
          <FolderTrail
            assetId={asset.id}
            segments={folderSegments}
            onSelectFolder={onSelectFolder}
          />
        </div>
      </div>
    </div>
  )
}

type AssetBrowserPanelProps = {
  disabled?: boolean
  query: string
  folderFilter: string
  breadcrumbSegments: string[]
  childFolders: string[]
  canNavigateUp: boolean
  semanticSearchEnabled: boolean
  sortBy: AssetSortKey
  isLoadingAssets: boolean
  hasAssetsError: boolean
  showSemanticFallback: boolean
  cards: Asset[]
  emptyMessage?: string
  selectedAssetIds: Set<string>
  tenantSlug: string | null
  onQueryChange: Dispatch<SetStateAction<string>>
  onSemanticToggle: () => void
  onSortChange: (sortBy: AssetSortKey) => void
  onSortDirectionToggle: () => void
  onSelectFolder: (folder: string) => void
  onToggleAsset: (asset: Asset) => void
  onClose: () => void
}

function AssetBrowserPanel({
  disabled,
  query,
  folderFilter,
  breadcrumbSegments,
  childFolders,
  canNavigateUp,
  semanticSearchEnabled,
  sortBy,
  isLoadingAssets,
  hasAssetsError,
  showSemanticFallback,
  cards,
  emptyMessage,
  selectedAssetIds,
  tenantSlug,
  onQueryChange,
  onSemanticToggle,
  onSortChange,
  onSortDirectionToggle,
  onSelectFolder,
  onToggleAsset,
  onClose,
}: AssetBrowserPanelProps) {
  return (
    <div className='h-[92vh] max-h-[980px] rounded-xl border bg-background p-3'>
      <div className='flex h-full flex-col gap-3'>
        <BrowserToolbar
          disabled={disabled}
          query={query}
          semanticSearchEnabled={semanticSearchEnabled}
          sortBy={sortBy}
          onQueryChange={onQueryChange}
          onSemanticToggle={onSemanticToggle}
          onSortChange={onSortChange}
          onSortDirectionToggle={onSortDirectionToggle}
          onClose={onClose}
        />
        <p className='text-xs text-muted-foreground'>
          Tap any thumbnail to add it to the preview queue.
        </p>
        <FolderBreadcrumb
          folderFilter={folderFilter}
          segments={breadcrumbSegments}
          onSelectFolder={onSelectFolder}
        />
        <DirectoryNav
          disabled={disabled}
          canNavigateUp={canNavigateUp}
          segments={breadcrumbSegments}
          childFolders={childFolders}
          onSelectFolder={onSelectFolder}
        />

        {isLoadingAssets && <p className='text-sm text-muted-foreground'>Loading assets...</p>}
        {hasAssetsError && (
          <p className='text-sm text-destructive'>Unable to load assets. Try again shortly.</p>
        )}
        {showSemanticFallback && (
          <p className='text-sm text-muted-foreground'>
            Relevance search is unavailable. Showing keyword matches instead.
          </p>
        )}

        {!isLoadingAssets && !hasAssetsError && (
          <ScrollArea className='min-h-0 flex-1 rounded-md border'>
            <div className='grid grid-cols-2 gap-3 p-3 md:grid-cols-3 xl:grid-cols-4'>
              {cards.length === 0 && (
                <p className='col-span-full px-2 py-3 text-sm text-muted-foreground'>
                  {emptyMessage ?? 'No assets matched this query.'}
                </p>
              )}
              {cards.map((asset) => (
                <AssetCard
                  key={asset.id}
                  asset={asset}
                  disabled={disabled}
                  isSelected={selectedAssetIds.has(asset.id)}
                  tenantSlug={tenantSlug}
                  onToggle={onToggleAsset}
                  onSelectFolder={onSelectFolder}
                />
              ))}
            </div>
          </ScrollArea>
        )}
      </div>
    </div>
  )
}

export function AssetPicker({ value, onChange, disabled, smartKeywords, accept, maxSizeBytes }: AssetPickerProps) {
  const assetsQuery = useAssets()
  const tenantSlug = useActiveTenantSlug()
  const [query, setQuery] = useState('')
  const [folderFilter, setFolderFilter] = useState('all')
  const [semanticSearchEnabled, setSemanticSearchEnabled] = useState(true)
  const [sortBy, setSortBy] = useState<AssetSortKey>('newest')
  const [sortDirection, setSortDirection] = useState<AssetSortDirection>('desc')

  const normalizedSelection = useMemo(() => normalizeSelection(value), [value])
  const [isSelectorOpen, setIsSelectorOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)

  useEffect(() => {
    if (normalizedSelection.length === 0) {
      setActiveIndex(0)
      return
    }
    setActiveIndex((current) => Math.min(current, normalizedSelection.length - 1))
  }, [normalizedSelection.length])

  const assets = assetsQuery.data ?? []
  // R42 PE-184: field accept/maxSizeBytes constraints filter the
  // selectable list so authors don't pick assets the save will reject.
  // The current selection is never filtered out of the preview.
  const acceptTokens = useMemo(() => parseAcceptTokens(accept), [accept])
  const normalizedMaxSizeBytes =
    typeof maxSizeBytes === 'number' && maxSizeBytes > 0 ? maxSizeBytes : null
  const constraintsActive = acceptTokens.length > 0 || normalizedMaxSizeBytes !== null
  const selectedAssetIds = new Set(normalizedSelection.map((item) => item.assetId))

  const selectedAssets = useMemo(
    () => resolveSelectedAssets(assets, normalizedSelection),
    [assets, normalizedSelection]
  )

  const smartQuery = useMemo(() => joinSmartQuery(smartKeywords), [smartKeywords])

  const activeQuery = query.trim() || smartQuery
  const semanticQuery = useSemanticAssetSearch(
    {
      query: activeQuery,
      limit: 30,
      folder: folderFilter !== 'all' ? folderFilter : undefined,
      mimeTypePrefix: undefined,
    },
    semanticSearchEnabled
  )

  const filteredAssets = useMemo(
    () => filterAssetsByQueryAndFolder(assets, query, folderFilter),
    [assets, query, folderFilter]
  )

  const semanticAssets = semanticQuery.data ?? []
  const queryConstrainedSemanticAssets = useMemo(
    () => constrainSemanticAssets(semanticAssets, query),
    [semanticAssets, query]
  )
  const displayedAssets = useMemo(
    () => resolveDisplayedAssets(semanticSearchEnabled, queryConstrainedSemanticAssets, filteredAssets),
    [semanticSearchEnabled, queryConstrainedSemanticAssets, filteredAssets]
  )

  const constrainedDisplayedAssets = useMemo(
    () =>
      displayedAssets.filter((asset) =>
        assetMatchesFieldConstraints(asset, acceptTokens, normalizedMaxSizeBytes)
      ),
    [displayedAssets, acceptTokens, normalizedMaxSizeBytes]
  )

  const sortedDisplayedAssets = useMemo(
    () => sortAssets(constrainedDisplayedAssets, sortBy, sortDirection),
    [constrainedDisplayedAssets, sortBy, sortDirection]
  )

  const activeAsset = selectedAssets[activeIndex]?.asset ?? null
  const activeSelection = selectedAssets[activeIndex]?.selection ?? null
  const preview = resolvePreview(activeAsset, activeSelection, tenantSlug)

  const emit = (next: AssetSelection[]) => emitSelection(next, Array.isArray(value), onChange)

  useEffect(() => {
    if (assetsQuery.isLoading || assetsQuery.error || normalizedSelection.length === 0) {
      return
    }

    // R43 PE-203: selections outside the loaded list (server caps at 100)
    // are not drift — preserve them verbatim instead of emitting a
    // shrunken canonical selection that drops the value on next save.
    const foundSelectionById = new Map(selectedAssets.map((item) => [item.selection.assetId, item.selection]))
    const canonicalSelection = normalizedSelection.map(
      (selection) => foundSelectionById.get(selection.assetId) ?? selection
    )
    if (hasSelectionDrift(canonicalSelection, normalizedSelection)) {
      emit(canonicalSelection)
    }
  }, [
    assetsQuery.error,
    assetsQuery.isLoading,
    normalizedSelection,
    selectedAssets,
  ])

  const reselectCurrent = () => {
    if (!activeAsset) return
    emit(reselectActiveAsset(normalizedSelection, activeAsset, activeSelection?.variant))
  }

  const removeAtIndex = (index: number) => {
    const next = normalizedSelection.filter((_, i) => i !== index)
    emit(next)
    setActiveIndex((current) => Math.max(0, Math.min(current, next.length - 1)))
  }

  const toggleAsset = (asset: Asset) => {
    const next = toggleAssetSelection(normalizedSelection, asset)
    const wasAdded = next.length > normalizedSelection.length
    emit(next)

    if (wasAdded) {
      setActiveIndex(activeIndexAfterAdd(next, asset.id))
    }
  }

  const clearActive = () => {
    if (selectedAssets.length > 1) {
      removeAtIndex(activeIndex)
      return
    }
    emit([])
    setIsSelectorOpen(true)
  }

  const showNavigation = selectedAssets.length > 1
  const selectedCount = selectedAssets.length
  const breadcrumbSegments = splitFolderSegments(folderFilter)
  const directChildFolders = useMemo(
    () => collectDirectChildFolders(assets, folderFilter),
    [assets, folderFilter]
  )
  const canNavigateUp = folderFilter !== 'all' && breadcrumbSegments.length > 0

  return (
    <div data-testid='asset-picker'>
      <PreviewSurface
        disabled={disabled}
        previewSrc={preview.src}
        isImage={preview.isImage}
        altText={previewAltText(selectedCount, activeIndex)}
        selectedCount={selectedCount}
        activeIndex={activeIndex}
        showNavigation={showNavigation}
        hasActiveAsset={Boolean(activeAsset)}
        onToggleBrowser={() => setIsSelectorOpen((open) => !open)}
        onOpenBrowser={() => setIsSelectorOpen(true)}
        onReselect={reselectCurrent}
        onClear={clearActive}
        onSelectPrevious={() =>
          setActiveIndex((index) => (index - 1 + selectedCount) % selectedCount)
        }
        onSelectNext={() => setActiveIndex((index) => (index + 1) % selectedCount)}
        onSelectIndex={setActiveIndex}
      />

      <Dialog open={isSelectorOpen} onOpenChange={setIsSelectorOpen}>
        <DialogContent
          className='max-w-[99vw] sm:max-w-[min(1800px,99vw)] p-0'
          showCloseButton={false}
        >
          <DialogTitle className='sr-only'>Asset browser</DialogTitle>
          <DialogDescription className='sr-only'>
            Select one or more assets for the preview queue.
          </DialogDescription>
          <AssetBrowserPanel
            disabled={disabled}
            query={query}
            folderFilter={folderFilter}
            breadcrumbSegments={breadcrumbSegments}
            childFolders={directChildFolders}
            canNavigateUp={canNavigateUp}
            semanticSearchEnabled={semanticSearchEnabled}
            sortBy={sortBy}
            isLoadingAssets={assetsQuery.isLoading}
            hasAssetsError={Boolean(assetsQuery.error)}
            showSemanticFallback={
              semanticSearchEnabled && Boolean(semanticQuery.error) && query.trim().length > 1
            }
            cards={sortedDisplayedAssets}
            emptyMessage={
              constraintsActive && displayedAssets.length > 0
                ? "No assets match this field's accepted types or size limit."
                : undefined
            }
            selectedAssetIds={selectedAssetIds}
            tenantSlug={tenantSlug}
            onQueryChange={setQuery}
            onSemanticToggle={() => setSemanticSearchEnabled((enabled) => !enabled)}
            onSortChange={setSortBy}
            onSortDirectionToggle={() =>
              setSortDirection((current) => (current === 'asc' ? 'desc' : 'asc'))
            }
            onSelectFolder={setFolderFilter}
            onToggleAsset={toggleAsset}
            onClose={() => setIsSelectorOpen(false)}
          />
        </DialogContent>
      </Dialog>
    </div>
  )
}
