import { createFileRoute, Link } from '@tanstack/react-router'
import { ArrowLeft } from 'lucide-react'
import { ConfigDrawer } from '@/components/config-drawer'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { Search } from '@/components/search'
import { ThemeSwitch } from '@/components/theme-switch'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { useTenant } from '@/features/tenants/api'
import { TenantForm } from '@/features/tenants/pages/tenant-form'

export const Route = createFileRoute('/_authenticated/admin/tenants/$tenantSlug')({
  component: TenantEdit,
})

function TenantEdit() {
  const { tenantSlug } = Route.useParams()
  const { data: tenant, isLoading, error } = useTenant(tenantSlug)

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
            <Link to='/admin/tenants'>
              <ArrowLeft className='size-4' />
              <span className='sr-only'>Back to tenants</span>
            </Link>
          </Button>
          <div>
            <h2 className='text-2xl font-bold tracking-tight'>
              {tenant ? `Edit ${tenant.name}` : 'Edit Tenant'}
            </h2>
            <p className='text-muted-foreground'>Update tenant settings and manage users</p>
          </div>
        </div>

        {isLoading && (
          <div className='space-y-4'>
            <Skeleton className='h-64 w-full' />
          </div>
        )}

        {error && (
          <div className='rounded-md border border-red-200 bg-red-50 p-4 text-red-600'>
            Failed to load tenant. Please try again.
          </div>
        )}

        {tenant && <TenantForm tenant={tenant} mode='edit' />}
      </Main>
    </>
  )
}
