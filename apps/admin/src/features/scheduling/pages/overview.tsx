import { Calendar, Send, X } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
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
import { useCollections } from '@/features/collections/api/collections-api'
import { buildPublishNowCommand } from '@/features/commands/command-builder'
import { useExecuteCommand } from '@/features/commands/use-execute-command'
import { useEntries } from '@/features/entries/api/entries-api'
import { toBrowserDateTime, toRelativeTime } from '@/lib/date-time'
import { StatusBadge } from '../components/status-badge'

/**
 * PublishingOverview page displays a list of scheduled entries
 * with actions to publish now or cancel schedule
 */
export function PublishingOverview() {
  const [selectedCollection, setSelectedCollection] = useState<string>('all')
  const executeCommand = useExecuteCommand()

  // Fetch collections for filter
  const { data: collectionsResponse, isLoading: isLoadingCollections } = useCollections()

  // Fetch scheduled entries
  const {
    data: entriesResponse,
    isLoading: isLoadingEntries,
    refetch,
  } = useEntries({
    status: 'scheduled',
    collectionId: selectedCollection === 'all' ? undefined : selectedCollection,
    perPage: 100,
  })

  const isLoading = isLoadingCollections || isLoadingEntries
  const scheduledEntries = entriesResponse?.data || []
  const collections = collectionsResponse || []

  const handlePublishNow = async (entryId: string) => {
    try {
      const command = buildPublishNowCommand(entryId)
      await executeCommand.mutateAsync(command)
      toast.success('Entry published successfully')
      refetch()
    } catch (error) {
      console.error('Publish error:', error)
    }
  }

  const handleCancelSchedule = async (entryId: string, collectionSlug: string) => {
    try {
      // Build cancel schedule command
      const command = {
        type: 'cancelSchedule' as const,
        payload: {
          entryId,
          collectionSlug,
        },
        actor: {
          userId: 'current-user',
          source: 'admin' as const,
        },
        timestamp: new Date().toISOString(),
      }
      await executeCommand.mutateAsync(command)
      toast.success('Schedule cancelled successfully')
      refetch()
    } catch (error) {
      console.error('Cancel schedule error:', error)
    }
  }

  // Get collection name by ID
  const getCollectionName = (collectionId: string) => {
    const collection = collections.find((c) => c.id === collectionId)
    return collection?.name || 'Unknown Collection'
  }

  return (
    <div className='space-y-6'>
      <div className='flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between'>
        <div>
          <h2 className='text-2xl font-bold tracking-tight'>Publishing Schedule</h2>
          <p className='text-muted-foreground'>
            Manage upcoming scheduled publications and unpublications
          </p>
        </div>

        <div className='flex gap-2'>
          <Select value={selectedCollection} onValueChange={setSelectedCollection}>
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
      </div>

      {isLoading && (
        <Card>
          <CardContent className='p-6'>
            <Skeleton className='h-64 w-full' />
          </CardContent>
        </Card>
      )}

      {!isLoading && scheduledEntries.length === 0 && (
        <Card>
          <CardContent className='flex flex-col items-center justify-center p-12 text-center'>
            <Calendar className='mb-4 h-12 w-12 text-muted-foreground' />
            <p className='mb-2 text-lg font-medium'>No scheduled entries</p>
            <p className='text-muted-foreground'>
              Entries scheduled for publication will appear here
            </p>
          </CardContent>
        </Card>
      )}

      {!isLoading && scheduledEntries.length > 0 && (
        <Card>
          <CardContent className='p-0'>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Entry</TableHead>
                  <TableHead>Collection</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Scheduled Date</TableHead>
                  <TableHead className='text-right'>Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {scheduledEntries.map((entry) => {
                  // Extract scheduled date from entry data
                  const scheduledDate = (entry.data.publishAt as string) || entry.updatedAt
                  const collection = collections.find((c) => c.id === entry.collectionId)
                  const titleField = entry.data.title || entry.data.name || entry.slug

                  return (
                    <TableRow key={entry.id}>
                      <TableCell className='font-medium'>
                        {typeof titleField === 'string'
                          ? titleField
                          : typeof titleField === 'object' && titleField !== null
                            ? String(Object.values(titleField)[0] || entry.slug)
                            : entry.slug}
                      </TableCell>
                      <TableCell>{getCollectionName(entry.collectionId)}</TableCell>
                      <TableCell>
                        <StatusBadge status={entry.status} scheduledDate={scheduledDate} />
                      </TableCell>
                      <TableCell>
                        {scheduledDate ? (
                          <span title={toBrowserDateTime(scheduledDate) ?? undefined}>
                            {toRelativeTime(scheduledDate)}
                          </span>
                        ) : (
                          '-'
                        )}
                      </TableCell>
                      <TableCell className='text-right'>
                        <div className='flex justify-end gap-2'>
                          <Button
                            size='sm'
                            variant='outline'
                            onClick={() => handlePublishNow(entry.id)}
                            disabled={executeCommand.isPending}
                          >
                            <Send className='mr-1 h-3 w-3' />
                            Publish Now
                          </Button>
                          <Button
                            size='sm'
                            variant='ghost'
                            onClick={() => handleCancelSchedule(entry.id, collection?.slug || '')}
                            disabled={executeCommand.isPending}
                          >
                            <X className='mr-1 h-3 w-3' />
                            Cancel
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}
    </div>
  )
}
