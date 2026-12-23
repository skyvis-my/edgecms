import { Link } from '@tanstack/react-router'
import type { Row } from '@tanstack/react-table'
import { Copy, MoreHorizontal, Pencil, Send, Trash, Undo2, X } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import type { Entry } from '../api/entries-api'
import {
  useCancelSchedule,
  useDuplicateEntry,
  usePublishEntry,
  useUnpublishEntry,
} from '../api/entries-api'
import { useEntriesContext } from './entries-provider'

type EntriesRowActionsProps = {
  row: Row<Entry>
  editEntryPath: string
}

export function EntriesRowActions({ row, editEntryPath }: EntriesRowActionsProps) {
  const { setDeleteDialogOpen } = useEntriesContext()
  const duplicateEntry = useDuplicateEntry()
  const publishEntry = usePublishEntry()
  const unpublishEntry = useUnpublishEntry()
  const cancelSchedule = useCancelSchedule()

  const entry = row.original
  const handleDuplicate = () => {
    duplicateEntry.mutate(entry.id, {
      onSuccess: () => toast.success('Entry duplicated successfully'),
      onError: () => toast.error('Failed to duplicate entry'),
    })
  }

  const handlePublish = () => {
    publishEntry.mutate({ id: entry.id, optimisticVersion: entry.version }, {
      onSuccess: (data) =>
        data?.schedulerSyncRequired
          ? toast.warning('Published, but schedule cancellation is unconfirmed — the entry may still publish on its old schedule.')
          : toast.success('Entry published successfully'),
      onError: () => toast.error('Failed to publish entry'),
    })
  }

  const handleUnpublish = () => {
    unpublishEntry.mutate({ id: entry.id, optimisticVersion: entry.version }, {
      onSuccess: (data) =>
        data?.schedulerSyncRequired
          ? toast.warning('Unpublished, but schedule cancellation is unconfirmed — the entry may still publish.')
          : toast.success('Entry unpublished (moved to draft)'),
      onError: () => toast.error('Failed to unpublish entry'),
    })
  }

  const handleCancelSchedule = () => {
    cancelSchedule.mutate({ id: entry.id, optimisticVersion: entry.version }, {
      onSuccess: (data) =>
        data?.schedulerSyncRequired
          ? toast.warning('Schedule cancelled, but cancellation is unconfirmed — the armed transition may still fire.')
          : toast.success('Schedule cancelled'),
      onError: () => toast.error('Failed to cancel schedule'),
    })
  }

  const isPending =
    duplicateEntry.isPending ||
    publishEntry.isPending ||
    unpublishEntry.isPending ||
    cancelSchedule.isPending

  const hasScheduledTransition =
    entry.status === 'scheduled' || (entry.status === 'published' && Boolean(entry.unpublishAt))

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type='button'
          variant='ghost'
          size='icon'
          className='size-11 text-muted-foreground hover:text-foreground md:size-9'
          aria-label={`Actions for ${entry.slug}`}
          disabled={isPending}
        >
          <MoreHorizontal className='size-4' aria-hidden='true' />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align='end' className='w-48'>
        <DropdownMenuItem asChild>
          <Link to={editEntryPath}>
            <Pencil className='mr-2 size-4' />
            Edit
          </Link>
        </DropdownMenuItem>

        {entry.status === 'published' ? (
          <DropdownMenuItem onSelect={handleUnpublish} disabled={isPending}>
            <Undo2 className='mr-2 size-4' />
            Unpublish
          </DropdownMenuItem>
        ) : (
          <DropdownMenuItem onSelect={handlePublish} disabled={isPending}>
            <Send className='mr-2 size-4' />
            Publish
          </DropdownMenuItem>
        )}

        {hasScheduledTransition && (
          <DropdownMenuItem onSelect={handleCancelSchedule} disabled={isPending}>
            <X className='mr-2 size-4' />
            Cancel schedule
          </DropdownMenuItem>
        )}

        <DropdownMenuItem onSelect={handleDuplicate} disabled={isPending}>
          <Copy className='mr-2 size-4' />
          Duplicate
        </DropdownMenuItem>

        <DropdownMenuSeparator />

        <DropdownMenuItem
          variant='destructive'
          onSelect={() => setDeleteDialogOpen(entry.id)}
          disabled={isPending}
        >
          <Trash className='mr-2 size-4' />
          Delete
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
