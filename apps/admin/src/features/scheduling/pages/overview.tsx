import { useQueryClient } from '@tanstack/react-query'
import { Calendar, Clock, Send, Trash2, X } from 'lucide-react'
import { useMemo, useState } from 'react'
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
import { ConfirmDialog } from '@/components/confirm-dialog'
import { logger } from '@/lib/logger'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import {
  type CollectionDefinition,
  useCollections,
} from '@/features/collections/api/collections-api'
import {
  buildCancelScheduleCommand,
  type CommandEnvelope,
  buildPublishNowCommand,
  buildUnpublishNowCommand,
} from '@/features/commands/command-builder'
import { useExecuteCommand } from '@/features/commands/use-execute-command'
import { entriesKeys, type Entry, useEntries } from '@/features/entries/api/entries-api'
import { toBrowserDateTime, toRelativeTime } from '@/lib/date-time'
import { StatusBadge } from '../components/status-badge'

type ScheduledItem = {
  id: string
  entry: Entry
  type: 'publish' | 'unpublish'
  scheduledDate: string
}

type ScheduledAction =
  | { type: 'publish'; entryId: string }
  | { type: 'unpublish'; entryId: string }
  | { type: 'cancel'; entryId: string }

type ScheduledActionType = ScheduledAction['type']

type ActionTypeFilter = 'all' | 'publish' | 'unpublish'

type ActionCommand = {
  buildCommand: (entryId: string) => CommandEnvelope
  logMessage: string
  successMessage: string
  failureMessage: string
}

const actionCommands: Record<ScheduledActionType, ActionCommand> = {
  publish: {
    buildCommand: buildPublishNowCommand,
    logMessage: 'Publish error:',
    successMessage: 'Entry published successfully',
    failureMessage: 'Failed to publish entry',
  },
  unpublish: {
    buildCommand: buildUnpublishNowCommand,
    logMessage: 'Unpublish error:',
    successMessage: 'Entry unpublished successfully',
    failureMessage: 'Failed to unpublish entry',
  },
  cancel: {
    buildCommand: buildCancelScheduleCommand,
    logMessage: 'Cancel schedule error:',
    successMessage: 'Schedule cancelled successfully',
    failureMessage: 'Failed to cancel schedule',
  },
}

type ConfirmationCopy = {
  title: string
  desc: string
  confirmText: string
}

const confirmationCopy: Record<ScheduledActionType, ConfirmationCopy> = {
  publish: {
    title: 'Publish now?',
    desc: 'This will publish the entry immediately.',
    confirmText: 'Publish Now',
  },
  unpublish: {
    title: 'Unpublish now?',
    desc: 'This will unpublish the entry immediately and move it back to draft.',
    confirmText: 'Unpublish Now',
  },
  cancel: {
    title: 'Cancel schedule?',
    desc: 'This will cancel the scheduled transition.',
    confirmText: 'Cancel Schedule',
  },
}

function buildScheduledItems(
  scheduledEntries: Entry[] | undefined,
  publishedEntries: Entry[] | undefined,
  selectedType: ActionTypeFilter,
): ScheduledItem[] {
  const items: ScheduledItem[] = []

  for (const entry of scheduledEntries || []) {
    const scheduledDate =
      entry.publishAt || (entry.data.publishAt as string) || entry.updatedAt
    items.push({
      id: `${entry.id}-publish`,
      entry,
      type: 'publish',
      scheduledDate,
    })
  }

  for (const entry of publishedEntries || []) {
    if (entry.unpublishAt) {
      items.push({
        id: `${entry.id}-unpublish`,
        entry,
        type: 'unpublish',
        scheduledDate: entry.unpublishAt,
      })
    }
  }

  items.sort((a, b) => new Date(a.scheduledDate).getTime() - new Date(b.scheduledDate).getTime())

  if (selectedType === 'all') return items
  return items.filter((item) => item.type === selectedType)
}

function resolveEntryTitle(entry: Entry): string {
  const titleField = entry.data.title || entry.data.name || entry.slug
  if (typeof titleField === 'string') return titleField
  if (typeof titleField === 'object' && titleField !== null) {
    return String(Object.values(titleField)[0] || entry.slug)
  }
  return entry.slug
}

function findCollectionName(
  collections: CollectionDefinition[],
  collectionId: string,
): string {
  const collection = collections.find((c) => c.id === collectionId)
  return collection?.name || 'Unknown Collection'
}

function ScheduleTypeBadge({ type }: { type: ScheduledItem['type'] }) {
  if (type === 'publish') {
    return (
      <Badge variant='outline' className='border-blue-500 text-blue-600 gap-1'>
        <Clock className='size-3' />
        Publish
      </Badge>
    )
  }
  return (
    <Badge variant='outline' className='border-amber-500 text-amber-600 gap-1'>
      <Trash2 className='size-3' />
      Unpublish
    </Badge>
  )
}

function ScheduledDateCell({ scheduledDate }: { scheduledDate: string }) {
  if (!scheduledDate) return <TableCell>-</TableCell>
  return (
    <TableCell>
      <span title={toBrowserDateTime(scheduledDate) ?? undefined}>
        {toRelativeTime(scheduledDate)}
      </span>
    </TableCell>
  )
}

type ScheduledRowActionsProps = {
  type: ScheduledItem['type']
  entryId: string
  busy: boolean
  onRequestAction: (action: ScheduledAction) => void
}

function ScheduledRowActions({ type, entryId, busy, onRequestAction }: ScheduledRowActionsProps) {
  const immediateAction: ScheduledAction =
    type === 'publish' ? { type: 'publish', entryId } : { type: 'unpublish', entryId }

  return (
    <TableCell className='text-right'>
      <div className='flex justify-end gap-2'>
        {type === 'publish' ? (
          <Button
            size='sm'
            variant='outline'
            onClick={() => onRequestAction(immediateAction)}
            disabled={busy}
          >
            <Send className='mr-1 h-3 w-3' />
            Publish Now
          </Button>
        ) : (
          <Button
            size='sm'
            variant='outline'
            onClick={() => onRequestAction(immediateAction)}
            disabled={busy}
          >
            <Trash2 className='mr-1 h-3 w-3' />
            Unpublish Now
          </Button>
        )}
        <Button
          size='sm'
          variant='ghost'
          onClick={() => onRequestAction({ type: 'cancel', entryId })}
          disabled={busy}
        >
          <X className='mr-1 h-3 w-3' />
          Cancel
        </Button>
      </div>
    </TableCell>
  )
}

type ScheduledEntryRowProps = {
  item: ScheduledItem
  collectionName: string
  busy: boolean
  onRequestAction: (action: ScheduledAction) => void
}

function ScheduledEntryRow({ item, collectionName, busy, onRequestAction }: ScheduledEntryRowProps) {
  const { entry, type, scheduledDate } = item

  return (
    <TableRow>
      <TableCell className='font-medium'>{resolveEntryTitle(entry)}</TableCell>
      <TableCell>{collectionName}</TableCell>
      <TableCell>
        <ScheduleTypeBadge type={type} />
      </TableCell>
      <TableCell>
        <StatusBadge
          status={entry.status}
          scheduledDate={type === 'publish' ? scheduledDate : undefined}
          unpublishDate={type === 'unpublish' ? scheduledDate : undefined}
        />
      </TableCell>
      <ScheduledDateCell scheduledDate={scheduledDate} />
      <ScheduledRowActions
        type={type}
        entryId={entry.id}
        busy={busy}
        onRequestAction={onRequestAction}
      />
    </TableRow>
  )
}

type ScheduleTableProps = {
  items: ScheduledItem[]
  collections: CollectionDefinition[]
  busy: boolean
  onRequestAction: (action: ScheduledAction) => void
}

function ScheduleTable({ items, collections, busy, onRequestAction }: ScheduleTableProps) {
  return (
    <Card>
      <CardContent className='p-0'>
        <div className='overflow-x-auto'>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Entry</TableHead>
                <TableHead>Collection</TableHead>
                <TableHead>Action</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Scheduled Date</TableHead>
                <TableHead className='text-right'>Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((item) => (
                <ScheduledEntryRow
                  key={item.id}
                  item={item}
                  collectionName={findCollectionName(collections, item.entry.collectionId)}
                  busy={busy}
                  onRequestAction={onRequestAction}
                />
              ))}
            </TableBody>
          </Table>
        </div>
      </CardContent>
    </Card>
  )
}

function ScheduleSkeleton() {
  return (
    <Card>
      <CardContent className='p-6'>
        <Skeleton className='h-64 w-full' />
      </CardContent>
    </Card>
  )
}

function ScheduleEmptyState() {
  return (
    <Card>
      <CardContent className='flex flex-col items-center justify-center p-12 text-center'>
        <Calendar className='mb-4 h-12 w-12 text-muted-foreground' />
        <p className='mb-2 text-lg font-medium'>No scheduled transitions</p>
        <p className='text-muted-foreground'>
          Entries scheduled for publication or unpublication will appear here
        </p>
      </CardContent>
    </Card>
  )
}

type ScheduleFiltersProps = {
  collections: CollectionDefinition[]
  selectedType: ActionTypeFilter
  onSelectedTypeChange: (value: ActionTypeFilter) => void
  selectedCollection: string
  onSelectedCollectionChange: (value: string) => void
}

function ScheduleFilters({
  collections,
  selectedType,
  onSelectedTypeChange,
  selectedCollection,
  onSelectedCollectionChange,
}: ScheduleFiltersProps) {
  return (
    <div className='flex flex-wrap gap-2'>
      <Select
        value={selectedType}
        onValueChange={(val) => onSelectedTypeChange(val as ActionTypeFilter)}
      >
        <SelectTrigger className='w-[160px]'>
          <SelectValue placeholder='All actions' />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value='all'>All Actions</SelectItem>
          <SelectItem value='publish'>Publish Only</SelectItem>
          <SelectItem value='unpublish'>Unpublish Only</SelectItem>
        </SelectContent>
      </Select>

      <Select value={selectedCollection} onValueChange={onSelectedCollectionChange}>
        <SelectTrigger className='w-[200px]'>
          <SelectValue placeholder='Filter by collection' />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value='all'>All Collections</SelectItem>
          {collections.map((collection) => (
            <SelectItem key={collection.id} value={collection.id}>
              {collection.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}

export function PublishingOverview() {
  const [selectedCollection, setSelectedCollection] = useState<string>('all')
  const [selectedType, setSelectedType] = useState<ActionTypeFilter>('all')
  const [pendingAction, setPendingAction] = useState<ScheduledAction | null>(null)
  const executeCommand = useExecuteCommand()
  const queryClient = useQueryClient()

  const { data: collectionsResponse, isLoading: isLoadingCollections } = useCollections()

  const {
    data: scheduledEntriesResponse,
    isLoading: isLoadingScheduled,
  } = useEntries({
    status: 'scheduled',
    collectionId: selectedCollection === 'all' ? undefined : selectedCollection,
    perPage: 100,
  })

  const {
    data: publishedEntriesResponse,
    isLoading: isLoadingPublished,
  } = useEntries({
    status: 'published',
    collectionId: selectedCollection === 'all' ? undefined : selectedCollection,
    perPage: 100,
  })

  const isLoading = isLoadingCollections || isLoadingScheduled || isLoadingPublished
  const collections = collectionsResponse || []

  const scheduledItems = useMemo<ScheduledItem[]>(
    () =>
      buildScheduledItems(
        scheduledEntriesResponse?.data,
        publishedEntriesResponse?.data,
        selectedType,
      ),
    [scheduledEntriesResponse?.data, publishedEntriesResponse?.data, selectedType],
  )

  const runScheduledAction = async (action: ScheduledAction) => {
    const { buildCommand, logMessage, successMessage, failureMessage } =
      actionCommands[action.type]
    try {
      const result = await executeCommand.mutateAsync(buildCommand(action.entryId))
      const syncFlag = (result.data as { schedulerSyncRequired?: boolean } | undefined)
        ?.schedulerSyncRequired
      if (syncFlag) {
        toast.warning(
          'Done, but schedule sync is unconfirmed — the old timer may still fire; retry shortly'
        )
      } else {
        toast.success(successMessage)
      }
      queryClient.invalidateQueries({ queryKey: entriesKeys.all })
    } catch (error) {
      logger.error(logMessage, error)
      toast.error(failureMessage)
    }
  }

  const confirmCopy = confirmationCopy[pendingAction?.type ?? 'cancel']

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

      <Main className='flex flex-1 flex-col gap-4 sm:gap-6'>
        <div className='flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between'>
          <div>
            <h2 className='text-2xl font-bold tracking-tight'>Publishing Schedule</h2>
            <p className='text-muted-foreground'>
              Manage upcoming scheduled publications and unpublications
            </p>
          </div>

          <ScheduleFilters
            collections={collections}
            selectedType={selectedType}
            onSelectedTypeChange={setSelectedType}
            selectedCollection={selectedCollection}
            onSelectedCollectionChange={setSelectedCollection}
          />
        </div>

        {isLoading ? (
          <ScheduleSkeleton />
        ) : scheduledItems.length === 0 ? (
          <ScheduleEmptyState />
        ) : (
          <ScheduleTable
            items={scheduledItems}
            collections={collections}
            busy={executeCommand.isPending}
            onRequestAction={setPendingAction}
          />
        )}
      </Main>
      <ConfirmDialog
        open={!!pendingAction}
        onOpenChange={(open) => {
          if (!open) setPendingAction(null)
        }}
        title={confirmCopy.title}
        desc={confirmCopy.desc}
        confirmText={confirmCopy.confirmText}
        handleConfirm={async () => {
          if (!pendingAction) return
          await runScheduledAction(pendingAction)
          setPendingAction(null)
        }}
      />
    </>
  )
}
