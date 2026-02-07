import { Link, useParams } from '@tanstack/react-router'
import { ArrowLeft } from 'lucide-react'
import { ConfigDrawer } from '@/components/config-drawer'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { Search } from '@/components/search'
import { ThemeSwitch } from '@/components/theme-switch'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { useCollection } from './api/collections-api'
import { CollectionForm } from './components/collection-form'

export function CollectionEdit() {
  const { tenantSlug, collectionId } = useParams({ strict: false }) as {
    tenantSlug?: string
    collectionId: string
  }
  const backPath = tenantSlug ? `/tenants/${tenantSlug}/collections` : '/admin/tenants'
  const { data: collection, isLoading, error } = useCollection(collectionId)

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
        <div className='flex flex-wrap items-center gap-2'>
          <Button variant='ghost' size='icon' asChild>
            <Link to={backPath}>
              <ArrowLeft className='size-4' />
              <span className='sr-only'>Back to collections</span>
            </Link>
          </Button>
          <div>
            <h2 className='text-2xl font-bold tracking-tight'>
              {collection ? `Edit ${collection.name}` : 'Edit Collection'}
            </h2>
            <p className='text-muted-foreground'>Update your collection definition and fields</p>
          </div>
        </div>

        {isLoading && (
          <div className='space-y-4'>
            <Skeleton className='h-48 w-full' />
            <Skeleton className='h-64 w-full' />
          </div>
        )}

        {error && (
          <div className='rounded-md border border-red-200 bg-red-50 p-4 text-red-600'>
            Failed to load collection. Please try again.
          </div>
        )}

        {collection && <CollectionForm mode='edit' collection={collection} />}
      </Main>
    </>
  )
}
