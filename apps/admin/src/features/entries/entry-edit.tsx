import { Link, useParams } from '@tanstack/react-router'
import { ChevronLeft } from 'lucide-react'
import { ConfigDrawer } from '@/components/config-drawer'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { Search } from '@/components/search'
import { ThemeSwitch } from '@/components/theme-switch'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { useCollection } from '@/features/collections/api/collections-api'
import { useEntry } from './api/entries-api'
import { EntryForm } from './components/entry-form'

export function EntryEdit() {
  const { tenantSlug, collectionId, entryId } = useParams({
    from: '/_authenticated/tenants/$tenantSlug/collections/$collectionId/entries/$entryId/',
  })
  const entriesPath = `/tenants/${tenantSlug}/collections/${collectionId}/entries`

  const {
    data: collection,
    isLoading: isLoadingCollection,
    error: collectionError,
  } = useCollection(collectionId)
  const { data: entry, isLoading: isLoadingEntry, error: entryError } = useEntry(entryId)

  const isLoading = isLoadingCollection || isLoadingEntry
  const error = collectionError || entryError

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
        <div className='flex flex-col gap-2'>
          <div className='flex items-center gap-2'>
            <Button variant='ghost' size='sm' asChild>
              <Link to={entriesPath}>
                <ChevronLeft className='size-4 mr-1' />
                Back to Entries
              </Link>
            </Button>
          </div>
          <h2 className='text-2xl font-bold tracking-tight'>
            Edit Entry {collection ? `— ${collection.name}` : ''}
          </h2>
          <p className='text-muted-foreground'>Update entry information and content.</p>
        </div>

        {isLoading && (
          <div className='space-y-4'>
            <Skeleton className='h-48 w-full' />
            <Skeleton className='h-64 w-full' />
          </div>
        )}

        {error && (
          <div className='rounded-md border border-red-200 bg-red-50 p-4 text-red-600'>
            Failed to load data. Please try again.
          </div>
        )}

        {collection && entry && <EntryForm collection={collection} entry={entry} mode='edit' />}
      </Main>
    </>
  )
}
