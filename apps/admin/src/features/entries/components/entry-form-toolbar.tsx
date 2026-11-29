import { Calendar, Eye } from 'lucide-react'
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
        Autosaving draft...
      </span>
    )
  }

  if (!lastAutosavedAt) return null

  return (
    <span data-testid='autosave-status' className='text-xs text-muted-foreground'>
      Draft autosaved {formatAutosaveTime(lastAutosavedAt)}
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
      variant={showLivePreview ? 'secondary' : 'outline'}
      size='sm'
      className='h-8 px-2.5 text-xs'
      onClick={onToggle}
      data-testid='live-preview-toggle'
    >
      <Eye className='mr-1.5 size-3.5' />
      {showLivePreview ? 'Hide Preview' : 'Live Preview'}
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
    <Button type='submit' disabled={isSubmitting || conflictLocked} size='sm' className='h-8 px-3'>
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
        className='h-8 px-3'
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
      className='h-8 px-3'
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
    <div className='ml-auto flex items-center gap-2'>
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
    <div className='ml-auto flex items-center gap-2'>
      <LivePreviewToggle showLivePreview={showLivePreview} onToggle={onToggleLivePreview} />
      <Button
        type='button'
        variant='outline'
        size='sm'
        className='h-8 px-2.5 text-xs'
        onClick={onToggleSchedule}
      >
        <Calendar className='mr-1.5 size-3.5' />
        Schedule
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
  slugLabel,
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
  slugLabel: string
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
    <div className='flex items-center gap-3'>
      <p className='text-sm font-medium'>{slugLabel}</p>
      {editableEntry && (
        <p className='text-xs text-muted-foreground'>v{editableEntry.version}</p>
      )}

      {/* Auto-save indicator (C-06) */}
      <AutosaveIndicator isAutosaving={isAutosaving} lastAutosavedAt={lastAutosavedAt} />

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
