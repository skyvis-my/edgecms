import { useEffect, useState } from 'react'
import { getRouteApi, Link, useParams } from '@tanstack/react-router'
import { ChevronLeft, MoreHorizontal, Plus, Settings2 } from 'lucide-react'
import { ConfigDrawer } from '@/components/config-drawer'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { Search } from '@/components/search'
import { ThemeSwitch } from '@/components/theme-switch'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Skeleton } from '@/components/ui/skeleton'
import { useCollectionByIdentifier } from '@/features/collections/api/collections-api'
import { useEntries } from './api/entries-api'
import { EntriesDeleteDialog } from './components/entries-delete-dialog'
import { EntriesProvider } from './components/entries-provider'
import { EntriesTable } from './components/entries-table'

const route = getRouteApi('/_authenticated/tenants/$tenantSlug/collections/$collectionId/entries/')

function EntriesWorkspace() {
  const { tenantSlug, collectionId } = useParams({
    from: '/_authenticated/tenants/$tenantSlug/collections/$collectionId/entries/',
  })
  const search = route.useSearch()
  const navigate = route.useNavigate()

  const collectionsPath = `/tenants/${tenantSlug}/collections`
  const selectedStatus = Array.isArray(search.status) ? search.status[0] : undefined

  // R33 P2 (#23): the table global filter lives in the URL `filter` param —
  // debounce it into the server `q` instead of filtering only the current
  // page client-side (a page-3 match used to read as "No entries found").
  const rawFilterParam = (search as Record<string, unknown>).filter
  const rawFilter = typeof rawFilterParam === 'string' ? rawFilterParam : ''
  const [debouncedQ, setDebouncedQ] = useState('')
  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(rawFilter.trim()), 300)
    return () => clearTimeout(t)
  }, [rawFilter])
  const [sortParam, setSortParam] = useState<string | undefined>(undefined)

  const {
    data: collection,
    isLoading: isLoadingCollection,
    error: collectionError,
  } = useCollectionByIdentifier(collectionId)

  const {
    data: entriesResponse,
    isLoading: isLoadingEntries,
    error: entriesError,
  } = useEntries({
    // Row mutations invalidate lists by canonical collection ID, even on slug routes.
    collectionId: collection?.id ?? collectionId,
    collectionSlug: collection?.slug ?? collectionId,
    enabled: !!collection,
    status: selectedStatus,
    q: debouncedQ || undefined,
    sort: sortParam,
    page: search.page,
    perPage: search.pageSize,
  })

  const isLoading = isLoadingCollection || isLoadingEntries
  const error = collectionError || entriesError
  const entries = Array.isArray(entriesResponse?.data) ? entriesResponse.data : []
  const totalRows = entriesResponse?.meta?.pagination?.total ?? entries.length

  const createEntryPath = collection
    ? `/tenants/${tenantSlug}/collections/${collection.slug}/entries/create`
    : '/admin/tenants'
  const editSchemaPath = collection
    ? `/tenants/${tenantSlug}/collections/${collection.id}`
    : '/admin/tenants'

  return (
    <>
      <Header fixed compact>
        <Search />
        <div className='ms-auto flex items-center space-x-4'>
          <ThemeSwitch />
          <ConfigDrawer />
          <ProfileDropdown />
        </div>
      </Header>

      <Main className='flex min-w-0 flex-1 flex-col gap-4 pt-3 focus:outline-none target:focus:outline-2 sm:gap-5'>
        <div className='flex flex-wrap items-end justify-between gap-3'>
          <div className='min-w-0 flex-1 space-y-1'>
            <Button variant='ghost' size='sm' asChild className='-ms-2 w-fit gap-1 text-muted-foreground'>
              <Link to={collectionsPath} viewTransition={false}>
                <ChevronLeft className='size-4' />
                Collections
              </Link>
            </Button>
            <div className='flex flex-wrap items-center gap-x-2'>
              <h1 className='text-2xl font-semibold tracking-tight wrap-anywhere'>{collection?.name ?? 'Entries'}</h1>
              {!isLoading && !error && (
                <span className='rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground tabular-nums'>
                  {totalRows}<span className='sr-only'>{totalRows === 1 ? ' entry' : ' entries'}</span>
                </span>
              )}
            </div>
          </div>

          {collection && (
            <div className='flex items-center gap-2'>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant='ghost' size='icon' className='max-md:size-11'>
                    <MoreHorizontal className='size-4' />
                    <span className='sr-only'>Open collection actions</span>
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align='end'>
                  <DropdownMenuItem asChild>
                    <Link to={editSchemaPath}>
                      <Settings2 className='size-4' />
                      Edit schema
                    </Link>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>

              <Button asChild className='max-md:h-11'>
                <Link to={createEntryPath} viewTransition={false}>
                  <Plus className='size-4' />
                  New entry
                </Link>
              </Button>
            </div>
          )}
        </div>

        {isLoading && (
          <div className='space-y-4'>
            <Skeleton className='h-10 w-full sm:w-72' />
            <Skeleton className='h-72 w-full' />
          </div>
        )}

        {error && (
          <div className='rounded-md border border-destructive/40 bg-destructive/10 p-4 text-destructive'>
            Failed to load data. Please try again.
          </div>
        )}

        {collection && !isLoading && !error && (
          <EntriesTable
            key={JSON.stringify([tenantSlug, collection.id])}
            tenantSlug={tenantSlug}
            data={entries}
            collection={collection}
            totalRows={totalRows}
            search={search as Record<string, unknown>}
            navigate={navigate}
            onSortingChange={setSortParam}
          />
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
