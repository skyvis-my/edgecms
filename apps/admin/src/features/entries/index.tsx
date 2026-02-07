import { getRouteApi, Link, useParams } from '@tanstack/react-router'
import { ChevronLeft, Plus } from 'lucide-react'
import { ConfigDrawer } from '@/components/config-drawer'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { Search } from '@/components/search'
import { ThemeSwitch } from '@/components/theme-switch'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { useCollection } from '@/features/collections/api/collections-api'
import { useEntries } from './api/entries-api'
import { EntriesDeleteDialog } from './components/entries-delete-dialog'
import { EntriesProvider } from './components/entries-provider'
import { EntriesTable } from './components/entries-table'

const route = getRouteApi('/_authenticated/collections/$collectionId/entries/')

export function Entries() {
  const { collectionId } = useParams({ from: '/_authenticated/collections/$collectionId/entries/' })
  const search = route.useSearch()
  const navigate = route.useNavigate()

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

  return (
    <EntriesProvider>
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
            <div className='flex items-center gap-2 mb-1'>
              <Button variant='ghost' size='sm' asChild>
                <Link to='/collections'>
                  <ChevronLeft className='size-4 mr-1' />
                  Back to Collections
                </Link>
              </Button>
            </div>
            <h2 className='text-2xl font-bold tracking-tight'>
              {collection ? `Entries — ${collection.name}` : 'Entries'}
            </h2>
            <p className='text-muted-foreground'>Manage content entries for this collection.</p>
          </div>
          {collection && (
            <Button asChild>
              <Link
                to='/collections/$collectionId/entries/create'
                params={{ collectionId: collection.id }}
              >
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
          <EntriesTable
            data={entriesResponse.data}
            collection={collection}
            totalRows={entriesResponse.meta.pagination.total}
            search={search}
            navigate={navigate}
          />
        )}

        {collection && entriesResponse?.data.length === 0 && (
          <div className='flex flex-col items-center justify-center p-12 text-center border rounded-md'>
            <p className='text-muted-foreground mb-4'>
              No entries yet. Create your first entry to get started.
            </p>
            <Button asChild>
              <Link
                to='/collections/$collectionId/entries/create'
                params={{ collectionId: collection.id }}
              >
                <Plus className='mr-2 size-4' />
                Create Entry
              </Link>
            </Button>
          </div>
        )}
      </Main>

      <EntriesDeleteDialog />
    </EntriesProvider>
  )
}
