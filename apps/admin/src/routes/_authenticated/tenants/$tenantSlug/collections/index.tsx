import { createFileRoute } from '@tanstack/react-router'
import { useEffect } from 'react'
import { Skeleton } from '@/components/ui/skeleton'
import { useCollections } from '@/features/collections/api/collections-api'
import { Main } from '@/components/layout/main'
import { requireActiveTenantSlug } from '@/lib/tenant-route'

export const Route = createFileRoute('/_authenticated/tenants/$tenantSlug/collections/')({
  beforeLoad: ({ location }) => {
    requireActiveTenantSlug(location.href)
  },
  component: CollectionsRedirect,
})

function CollectionsRedirect() {
  const { tenantSlug } = Route.useParams()
  const navigate = Route.useNavigate()
  const { data: collections, isLoading } = useCollections()

  useEffect(() => {
    if (isLoading) return

    const firstCollection = collections?.[0]
    if (firstCollection) {
      void navigate({
        to: '/tenants/$tenantSlug/collections/$collectionId/entries',
        params: { tenantSlug, collectionId: firstCollection.slug },
        replace: true,
      })
      return
    }

    void navigate({
      to: '/tenants/$tenantSlug/collections/create',
      params: { tenantSlug },
      replace: true,
    })
  }, [collections, isLoading, navigate, tenantSlug])

  return (
    <Main className='flex flex-1 flex-col gap-4 sm:gap-6'>
      <Skeleton className='h-10 w-full sm:w-72' />
      <Skeleton className='h-72 w-full' />
    </Main>
  )
}
