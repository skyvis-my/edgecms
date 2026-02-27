import { useQuery } from '@tanstack/react-query'
import { Activity, Database, Server, Users } from 'lucide-react'
import { ErrorBanner } from '@/components/error-banner'
import { AuthPageHeader } from '@/components/layout/auth-page-header'
import { Main } from '@/components/layout/main'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { setCurrentTenantSlug, useTenants } from '@/features/tenants/api'
import { buildTenantAdminUrl } from '@/lib/tenant-route'

type HealthStatus = {
  status: 'ok' | 'degraded'
  timestamp: string
  subsystems: {
    database: 'ok' | 'missing'
    cache: 'ok' | 'missing'
    media: 'ok' | 'missing'
    assets: 'ok' | 'missing'
    scheduler: 'ok' | 'missing'
    webhooks: 'ok' | 'missing'
  }
}

function useHealth() {
  return useQuery<HealthStatus>({
    queryKey: ['health'],
    queryFn: async () => {
      const res = await fetch('/api/health')
      if (!res.ok) {
        throw new Error('Failed to fetch health status')
      }
      return res.json()
    },
    staleTime: 30 * 1000,
    refetchInterval: 60 * 1000,
  })
}

function StatsCardSkeleton() {
  return (
    <Card>
      <CardHeader className='flex flex-row items-center justify-between space-y-0 pb-2'>
        <Skeleton className='h-4 w-24' />
        <Skeleton className='h-4 w-4' />
      </CardHeader>
      <CardContent>
        <Skeleton className='mb-1 h-7 w-16' />
        <Skeleton className='h-3 w-32' />
      </CardContent>
    </Card>
  )
}

function TenantCardSkeleton() {
  return (
    <Card>
      <CardHeader className='pb-3'>
        <Skeleton className='h-5 w-32' />
      </CardHeader>
      <CardContent className='space-y-2'>
        <Skeleton className='h-4 w-24' />
        <Skeleton className='h-4 w-20' />
        <Skeleton className='h-4 w-16' />
      </CardContent>
    </Card>
  )
}

export function DashboardPage() {
  const { data: tenants, isLoading: tenantsLoading, error: tenantsError } = useTenants()
  const { data: health, isLoading: healthLoading, error: healthError } = useHealth()

  const totalTenants = tenants?.length ?? 0
  const activeTenants = tenants?.filter((t) => t.status === 'active').length ?? 0

  const openTenantWorkspace = (tenantSlug: string) => {
    setCurrentTenantSlug(tenantSlug)
    window.location.assign(buildTenantAdminUrl(tenantSlug))
  }

  return (
    <>
      <AuthPageHeader />

      <Main className='flex flex-1 flex-col gap-4 sm:gap-6'>
        <div>
          <h2 className='text-2xl font-bold tracking-tight'>Dashboard</h2>
          <p className='text-muted-foreground'>Overview of your EdgeCMS instance.</p>
        </div>

        {/* Stats row */}
        <div className='grid gap-4 sm:grid-cols-2 lg:grid-cols-4'>
          {tenantsLoading ? (
            <StatsCardSkeleton />
          ) : (
            <Card>
              <CardHeader className='flex flex-row items-center justify-between space-y-0 pb-2'>
                <CardTitle className='text-sm font-medium'>Total Tenants</CardTitle>
                <Server className='h-4 w-4 text-muted-foreground' />
              </CardHeader>
              <CardContent>
                <div className='text-2xl font-bold'>{totalTenants}</div>
                <p className='text-xs text-muted-foreground'>Registered tenant workspaces</p>
              </CardContent>
            </Card>
          )}

          {healthLoading ? (
            <StatsCardSkeleton />
          ) : (
            <Card>
              <CardHeader className='flex flex-row items-center justify-between space-y-0 pb-2'>
                <CardTitle className='text-sm font-medium'>System Status</CardTitle>
                <Activity className='h-4 w-4 text-muted-foreground' />
              </CardHeader>
              <CardContent>
                <div className='flex items-center gap-2'>
                  <div className='text-2xl font-bold capitalize'>
                    {health?.status ?? 'Unknown'}
                  </div>
                  {health?.status && (
                    <Badge variant={health.status === 'ok' ? 'default' : 'destructive'}>
                      {health.status === 'ok' ? 'Healthy' : 'Degraded'}
                    </Badge>
                  )}
                </div>
                <p className='text-xs text-muted-foreground'>Worker runtime health check</p>
              </CardContent>
            </Card>
          )}

          {tenantsLoading ? (
            <StatsCardSkeleton />
          ) : (
            <Card>
              <CardHeader className='flex flex-row items-center justify-between space-y-0 pb-2'>
                <CardTitle className='text-sm font-medium'>Active Tenants</CardTitle>
                <Users className='h-4 w-4 text-muted-foreground' />
              </CardHeader>
              <CardContent>
                <div className='text-2xl font-bold'>{activeTenants}</div>
                <p className='text-xs text-muted-foreground'>
                  {totalTenants > 0
                    ? `${Math.round((activeTenants / totalTenants) * 100)}% of all tenants`
                    : 'No tenants registered'}
                </p>
              </CardContent>
            </Card>
          )}

          {healthLoading ? (
            <StatsCardSkeleton />
          ) : (
            <Card>
              <CardHeader className='flex flex-row items-center justify-between space-y-0 pb-2'>
                <CardTitle className='text-sm font-medium'>Database</CardTitle>
                <Database className='h-4 w-4 text-muted-foreground' />
              </CardHeader>
              <CardContent>
                <div className='flex items-center gap-2'>
                  <div className='text-2xl font-bold capitalize'>
                    {health?.subsystems.database ?? 'Unknown'}
                  </div>
                  {health?.subsystems.database && (
                    <Badge
                      variant={health.subsystems.database === 'ok' ? 'default' : 'destructive'}
                    >
                      {health.subsystems.database === 'ok' ? 'Connected' : 'Missing'}
                    </Badge>
                  )}
                </div>
                <p className='text-xs text-muted-foreground'>D1 database binding</p>
              </CardContent>
            </Card>
          )}
        </div>

        {/* Health subsystems detail */}
        {healthError && (
          <ErrorBanner message='Failed to fetch system health. The API may be unavailable.' />
        )}

        {/* Tenants section */}
        <div>
          <h3 className='text-lg font-semibold tracking-tight'>Tenants</h3>
          <p className='text-sm text-muted-foreground'>
            Manage and access your tenant workspaces.
          </p>
        </div>

        {tenantsError && (
          <ErrorBanner message='Failed to load tenants. Please try again.' />
        )}

        {tenantsLoading && (
          <div className='grid gap-4 sm:grid-cols-2 lg:grid-cols-3'>
            <TenantCardSkeleton />
            <TenantCardSkeleton />
            <TenantCardSkeleton />
          </div>
        )}

        {tenants && tenants.length === 0 && (
          <Card>
            <CardContent className='py-8 text-center'>
              <p className='text-muted-foreground'>
                No tenants found. Create your first tenant to get started.
              </p>
            </CardContent>
          </Card>
        )}

        {tenants && tenants.length > 0 && (
          <div className='grid gap-4 sm:grid-cols-2 lg:grid-cols-3'>
            {tenants.map((tenant) => (
              <Card key={tenant.id}>
                <CardHeader className='flex flex-row items-center justify-between pb-3'>
                  <div className='space-y-1'>
                    <CardTitle className='text-base'>{tenant.name}</CardTitle>
                    <code className='rounded bg-muted px-2 py-0.5 text-xs'>{tenant.slug}</code>
                  </div>
                  <Badge variant={tenant.status === 'active' ? 'default' : 'secondary'}>
                    {tenant.status}
                  </Badge>
                </CardHeader>
                <CardContent>
                  <div className='flex items-center justify-between'>
                    <div className='flex items-center gap-1 text-sm text-muted-foreground'>
                      <Users className='h-3.5 w-3.5' />
                      <span>{tenant.userCount ?? 0} users</span>
                    </div>
                    <Button
                      variant='outline'
                      size='sm'
                      onClick={() => openTenantWorkspace(tenant.slug)}
                    >
                      Open
                    </Button>
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>
        )}
      </Main>
    </>
  )
}
