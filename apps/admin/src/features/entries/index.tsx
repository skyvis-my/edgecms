import { getRouteApi, Link, useParams } from '@tanstack/react-router'
import { ChevronLeft, Pencil, Plus, Trash2 } from 'lucide-react'
import { ConfigDrawer } from '@/components/config-drawer'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { Search } from '@/components/search'
import { ThemeSwitch } from '@/components/theme-switch'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { useCollection } from '@/features/collections/api/collections-api'
import type { EntryStatus } from './api/entries-api'
import { useEntries } from './api/entries-api'
import { EntriesDeleteDialog } from './components/entries-delete-dialog'
import { EntriesProvider, useEntriesContext } from './components/entries-provider'

const route = getRouteApi('/_authenticated/tenants/$tenantSlug/collections/$collectionId/entries/')

const STATUS_OPTIONS: Array<{ label: string; value?: EntryStatus }> = [
  { label: 'All' },
  { label: 'Draft', value: 'draft' },
  { label: 'Published', value: 'published' },
  { label: 'Scheduled', value: 'scheduled' },
  { label: 'Archived', value: 'archived' },
]

function getStatusBadgeVariant(status: EntryStatus): 'secondary' | 'default' | 'outline' {
  if (status === 'published') return 'default'
  if (status === 'draft') return 'secondary'
  return 'outline'
}

function EntriesWorkspace() {
  const { tenantSlug, collectionId } = useParams({
    from: '/_authenticated/tenants/$tenantSlug/collections/$collectionId/entries/',
  })
  const search = route.useSearch()
  const navigate = route.useNavigate()
  const { setDeleteDialogOpen } = useEntriesContext()
  const collectionsPath = `/tenants/${tenantSlug}/collections`
  const createEntryPath = `/tenants/${tenantSlug}/collections/${collectionId}/entries/create`

  const selectedStatus = Array.isArray(search.status) ? search.status[0] : undefined

  const {
    data: collection,
    isLoading: isLoadingCollection,
    error: collectionError,
  } = useCollection(collectionId)
  const {
    data: entriesResponse,
    isLoading: isLoadingEntries,
    error: entriesError,
  } = useEntries({
    collectionId,
    page: search.page,
    perPage: search.pageSize,
    status: selectedStatus,
  })

  const isLoading = isLoadingCollection || isLoadingEntries
  const error = collectionError || entriesError
  const pagination = entriesResponse?.meta?.pagination
  const entries = Array.isArray(entriesResponse?.data) ? entriesResponse.data : []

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
        <div className='flex flex-wrap items-end justify-between gap-2'>
          <div>
            <div className='mb-1 flex items-center gap-2'>
              <Button variant='ghost' size='sm' asChild>
                <Link to={collectionsPath}>
                  <ChevronLeft className='mr-1 size-4' />
                  Back to Collections
                </Link>
              </Button>
            </div>
            <h2 className='text-2xl font-bold tracking-tight'>
              {collection ? `Entries - ${collection.name}` : 'Entries'}
            </h2>
            <p className='text-muted-foreground'>
              Manage entries with quick actions and fast status filtering.
            </p>
          </div>
          {collection && (
            <Button asChild>
              <Link to={createEntryPath}>
                <Plus className='mr-2 size-4' />
                Create Entry
              </Link>
            </Button>
          )}
        </div>

        {isLoading && (
          <div className='space-y-4'>
            <Skeleton className='h-10 w-full' />
            <Skeleton className='h-64 w-full' />
          </div>
        )}

        {error && (
          <div className='rounded-md border border-red-200 bg-red-50 p-4 text-red-600'>
            Failed to load data. Please try again.
          </div>
        )}

        {collection && entriesResponse && (
          <div className='space-y-4'>
            <Card className='gap-4 py-4'>
              <CardContent className='flex flex-wrap gap-2 px-4'>
                {STATUS_OPTIONS.map((option) => {
                  const isActive =
                    (option.value === undefined && !selectedStatus) ||
                    option.value === selectedStatus
                  return (
                    <Button
                      key={option.label}
                      type='button'
                      size='sm'
                      variant={isActive ? 'default' : 'outline'}
                      onClick={() =>
                        navigate({
                          search: (previous) => ({
                            ...previous,
                            page: 1,
                            status: option.value ? [option.value] : [],
                          }),
                        })
                      }
                    >
                      {option.label}
                    </Button>
                  )
                })}
              </CardContent>
            </Card>

            <div className='grid gap-3'>
              {entries.map((entry) => (
                <Card key={entry.id} className='gap-3 py-4'>
                  <CardContent className='flex flex-col gap-3 px-4 sm:flex-row sm:items-center sm:justify-between'>
                    <div className='space-y-1'>
                      <p className='font-semibold'>{entry.slug}</p>
                      <div className='flex flex-wrap items-center gap-2 text-xs text-muted-foreground'>
                        <Badge variant={getStatusBadgeVariant(entry.status)}>{entry.status}</Badge>
                        <span>Version {entry.version}</span>
                        <span>Updated {new Date(entry.updatedAt).toLocaleDateString()}</span>
                      </div>
                    </div>
                    <div className='flex flex-wrap gap-2'>
                      <Button variant='outline' size='sm' asChild>
                        <Link
                          to={`/tenants/${tenantSlug}/collections/${entry.collectionId}/entries/${entry.id}`}
                        >
                          <Pencil className='mr-2 size-4' />
                          Edit
                        </Link>
                      </Button>
                      <Button
                        type='button'
                        variant='outline'
                        size='sm'
                        onClick={() => setDeleteDialogOpen(entry.id)}
                      >
                        <Trash2 className='mr-2 size-4' />
                        Delete
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              ))}
            </div>

            {pagination && (
              <div className='flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3 text-sm'>
                <span className='text-muted-foreground'>
                  Showing page {pagination.page} of{' '}
                  {Math.max(1, Math.ceil(pagination.total / pagination.perPage))}
                </span>
                <div className='flex gap-2'>
                  <Button
                    type='button'
                    size='sm'
                    variant='outline'
                    disabled={pagination.page <= 1}
                    onClick={() =>
                      navigate({
                        search: (previous) => ({
                          ...previous,
                          page: Math.max(1, pagination.page - 1),
                        }),
                      })
                    }
                  >
                    Previous
                  </Button>
                  <Button
                    type='button'
                    size='sm'
                    variant='outline'
                    disabled={!pagination.hasMore}
                    onClick={() =>
                      navigate({
                        search: (previous) => ({
                          ...previous,
                          page: pagination.page + 1,
                        }),
                      })
                    }
                  >
                    Next
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}

        {collection && entriesResponse && entries.length === 0 && (
          <div className='flex flex-col items-center justify-center rounded-md border p-12 text-center'>
            <p className='mb-4 text-muted-foreground'>
              No entries yet. Create your first entry to get started.
            </p>
            <Button asChild>
              <Link to={createEntryPath}>
                <Plus className='mr-2 size-4' />
                Create Entry
              </Link>
            </Button>
          </div>
        )}
      </Main>
    </>
  )
}

export function Entries() {
  return (
    <EntriesProvider>
      <EntriesWorkspace />
      <EntriesDeleteDialog />
    </EntriesProvider>
  )
}
