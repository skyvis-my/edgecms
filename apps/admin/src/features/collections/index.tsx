import { Link, useParams } from '@tanstack/react-router'
import { Plus } from 'lucide-react'
import { ConfigDrawer } from '@/components/config-drawer'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { Search } from '@/components/search'
import { ThemeSwitch } from '@/components/theme-switch'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { useCollections } from './api/collections-api'
import { CollectionsDeleteDialog } from './components/collections-delete-dialog'
import { CollectionsProvider } from './components/collections-provider'
import { CollectionsTable } from './components/collections-table'

export function Collections() {
  const { data: collections, isLoading, error } = useCollections()
  const { tenantSlug } = useParams({ strict: false }) as { tenantSlug?: string }
  const createSingletonPath = tenantSlug
    ? `/tenants/${tenantSlug}/collections/create-singleton`
    : '/admin/tenants'
  const createCollectionPath = tenantSlug
    ? `/tenants/${tenantSlug}/collections/create`
    : '/admin/tenants'

  return (
    <CollectionsProvider>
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
            <h2 className='text-2xl font-bold tracking-tight'>Collections</h2>
            <p className='text-muted-foreground'>Manage your content types and their fields.</p>
          </div>
          <div className='flex items-center gap-2'>
            <Button asChild variant='outline'>
              <Link to={createSingletonPath}>
                <Plus className='mr-2 size-4' />
                Create Singleton
              </Link>
            </Button>
            <Button asChild>
              <Link to={createCollectionPath}>
                <Plus className='mr-2 size-4' />
                Create Collection
              </Link>
            </Button>
          </div>
        </div>

        {isLoading && (
          <div className='space-y-4'>
            <Skeleton className='h-10 w-full' />
            <Skeleton className='h-64 w-full' />
          </div>
        )}

        {error && (
          <div className='rounded-md border border-red-200 bg-red-50 p-4 text-red-600'>
            Failed to load collections. Please try again.
          </div>
        )}

        {collections && <CollectionsTable data={collections} />}
      </Main>

      <CollectionsDeleteDialog />
    </CollectionsProvider>
  )
}
