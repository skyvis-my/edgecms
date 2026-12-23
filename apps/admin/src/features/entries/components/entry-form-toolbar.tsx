import { Calendar, Eye } from 'lucide-react'
import { ENTRY_STATUS_LABELS } from './entry-form-utils'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import type { Entry, EntryStatus } from '../api/entries-api'

function formatAutosaveTime(date: Date): string {
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

function AutosaveIndicator({
  isAutosaving,
  lastAutosavedAt,
}: {
  isAutosaving: boolean
  lastAutosavedAt: Date | null
}) {
  if (isAutosaving) {
    return (
      <span data-testid='autosave-status' className='text-xs text-muted-foreground animate-pulse'>
        Saving…
      </span>
    )
  }

  if (!lastAutosavedAt) return null

  return (
    <span data-testid='autosave-status' className='text-xs text-muted-foreground'>
      Saved {formatAutosaveTime(lastAutosavedAt)}
    </span>
  )
}

function LivePreviewToggle({
  showLivePreview,
  onToggle,
}: {
  showLivePreview: boolean
  onToggle: () => void
}) {
  return (
    <Button
      type='button'
      variant={showLivePreview ? 'secondary' : 'ghost'}
      size='sm'
      className='h-9 gap-1.5 px-2 text-sm'
      onClick={onToggle}
      aria-pressed={showLivePreview}
      data-testid='live-preview-toggle'
    >
      <Eye aria-hidden className='size-4' />
      <span className='max-md:sr-only'>{showLivePreview ? 'Hide Preview' : 'Preview'}</span>
    </Button>
  )
}

function SaveAction({
  isSubmitting,
  conflictLocked,
}: {
  isSubmitting: boolean
  conflictLocked: boolean
}) {
  return (
    <Button type='submit' disabled={isSubmitting || conflictLocked} size='sm' className='h-9 min-w-16 px-3 sm:min-w-20'>
      {isSubmitting ? 'Saving...' : 'Save'}
    </Button>
  )
}

function PublishAction({
  status,
  isPublishPending,
  isUnpublishPending,
  onPublish,
  onUnpublish,
}: {
  status: EntryStatus
  isPublishPending: boolean
  isUnpublishPending: boolean
  onPublish: () => void
  onUnpublish: () => void
}) {
  if (status === 'published') {
    return (
      <Button
        type='button'
        variant='outline'
        size='sm'
        className='h-9 px-3'
        disabled={isUnpublishPending}
        onClick={onUnpublish}
      >
        {isUnpublishPending ? 'Unpublishing...' : 'Unpublish'}
      </Button>
    )
  }

  return (
    <Button
      type='button'
      variant='secondary'
      size='sm'
      className='h-9 px-3'
      disabled={isPublishPending}
      onClick={onPublish}
    >
      {isPublishPending ? 'Publishing...' : 'Publish'}
    </Button>
  )
}

function CreateActions({
  isSubmitting,
  showLivePreview,
  onToggleLivePreview,
}: {
  isSubmitting: boolean
  showLivePreview: boolean
  onToggleLivePreview: () => void
}) {
  return (
    <div className='ms-auto flex flex-wrap items-center gap-1 md:gap-2 max-md:[&>button]:h-11 max-md:[&>button]:px-2 max-md:[&>button:has(svg)]:w-11 max-md:[&>button:has(svg)]:px-0 max-md:w-full max-md:justify-end'>
      <LivePreviewToggle showLivePreview={showLivePreview} onToggle={onToggleLivePreview} />
      <SaveAction isSubmitting={isSubmitting} conflictLocked={false} />
    </div>
  )
}

function EditActions({
  entry,
  isSubmitting,
  hasConflict,
  showLivePreview,
  isPublishPending,
  isUnpublishPending,
  onToggleLivePreview,
  onToggleSchedule,
  onPublish,
  onUnpublish,
}: {
  entry: Entry
  isSubmitting: boolean
  hasConflict: boolean
  showLivePreview: boolean
  isPublishPending: boolean
  isUnpublishPending: boolean
  onToggleLivePreview: () => void
  onToggleSchedule: () => void
  onPublish: () => void
  onUnpublish: () => void
}) {
  return (
    <div className='ms-auto flex flex-wrap items-center gap-1 md:gap-2 max-md:[&>button]:h-11 max-md:[&>button]:px-2 max-md:[&>button:has(svg)]:w-11 max-md:[&>button:has(svg)]:px-0 max-md:w-full max-md:[&>button:nth-child(2)]:me-auto'>
      <LivePreviewToggle showLivePreview={showLivePreview} onToggle={onToggleLivePreview} />
      <Button
        type='button'
        variant='ghost'
        size='sm'
        className='h-9 gap-1.5 px-2 text-sm'
        onClick={onToggleSchedule}
      >
        <Calendar aria-hidden className='size-4' />
        <span className='max-md:sr-only'>Schedule</span>
      </Button>
      <PublishAction
        status={entry.status}
        isPublishPending={isPublishPending}
        isUnpublishPending={isUnpublishPending}
        onPublish={onPublish}
        onUnpublish={onUnpublish}
      />
      <SaveAction isSubmitting={isSubmitting} conflictLocked={hasConflict} />
    </div>
  )
}

export function EntryFormToolbar({
  editableEntry,
  isDirty,
  isSubmitting,
  hasConflict,
  isAutosaving,
  lastAutosavedAt,
  showLivePreview,
  isPublishPending,
  isUnpublishPending,
  onToggleLivePreview,
  onToggleSchedule,
  onPublish,
  onUnpublish,
}: {
  editableEntry?: Entry
  isDirty: boolean
  isSubmitting: boolean
  hasConflict: boolean
  isAutosaving: boolean
  lastAutosavedAt: Date | null
  showLivePreview: boolean
  isPublishPending: boolean
  isUnpublishPending: boolean
  onToggleLivePreview: () => void
  onToggleSchedule: () => void
  onPublish: () => void
  onUnpublish: () => void
}) {
  return (
    <div className='sticky -top-12 z-20 -mx-4 px-4 flex flex-wrap items-center gap-x-2 bg-background pb-2 md:top-0 md:[&_button]:h-9'>
      <div className='flex min-h-14 min-w-[min(100%,17rem)] flex-1 flex-wrap items-center justify-end gap-x-2 ps-40 md:justify-start'>
        <Badge variant='secondary' data-testid='entry-status'>
          {ENTRY_STATUS_LABELS[editableEntry?.status ?? 'draft']}
        </Badge>
        <div role='status' className='min-w-0 text-end text-xs wrap-anywhere'>
          {isDirty && !isAutosaving && !isSubmitting
            ? <span className='text-xs text-muted-foreground'>Unsaved</span>
            : <AutosaveIndicator isAutosaving={isAutosaving} lastAutosavedAt={lastAutosavedAt} />}
        </div>
      </div>

      {/* Publishing & Scheduling controls for edit mode (C-07) */}
      {editableEntry ? (
        <EditActions
          entry={editableEntry}
          isSubmitting={isSubmitting}
          hasConflict={hasConflict}
          showLivePreview={showLivePreview}
          isPublishPending={isPublishPending}
          isUnpublishPending={isUnpublishPending}
          onToggleLivePreview={onToggleLivePreview}
          onToggleSchedule={onToggleSchedule}
          onPublish={onPublish}
          onUnpublish={onUnpublish}
        />
      ) : (
        <CreateActions
          isSubmitting={isSubmitting}
          showLivePreview={showLivePreview}
          onToggleLivePreview={onToggleLivePreview}
        />
      )}
    </div>
  )
}
