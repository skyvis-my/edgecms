import { useState } from 'react'
import { Link } from '@tanstack/react-router'
import { isValidTenantSlug } from '@/lib/tenant-slug'
import type { ComponentType } from 'react'
import { HardDrive, Plus, Users } from 'lucide-react'
import { ErrorBanner } from '@/components/error-banner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { formatBytes } from '@/features/assets/media-utils'
import type { Tenant } from '@/features/tenants/api'

export interface TenantFleetSectionProps {
  tenants: Tenant[] | undefined
  topTenants?: Tenant[]
  tenantsLoading: boolean
  tenantsError?: unknown
  totalMediaBytes: number
  totalMediaAssets: number
  assetUsageLoading: boolean
  assetUsageUnavailable?: boolean
  assetUsageByTenantId: Map<string, { totalBytes: number; assetCount: number }>
  /** Single tenant the summary media totals belong to (`'global'` = global partition). */
  assetUsageTenantId?: string | null
  /** Only global admins may be offered tenant creation (`/admin/tenants/new` guard). */
  canCreateTenant?: boolean
  TenantCardSkeleton: ComponentType
}

export function TenantFleetSection({
  tenants,
  topTenants = [],
  tenantsLoading,
  tenantsError,
  totalMediaBytes,
  totalMediaAssets,
  assetUsageLoading,
  assetUsageUnavailable = false,
  assetUsageByTenantId,
  assetUsageTenantId = null,
  canCreateTenant = false,
  TenantCardSkeleton,
}: TenantFleetSectionProps) {
  const [search, setSearch] = useState('')
  const query = search.trim().toLowerCase()
  const filtered =
    tenants?.filter(
      ({ name, slug }) =>
        (tenants?.length ?? 0) <= 6 || !query || (name + ' ' + slug).toLowerCase().includes(query)
    ) ?? []

  // Summary media is single-tenant scoped server-side: name that one scope
  // here once, instead of implying a fleet total or repeating a misleading
  // "unavailable" on every other tenant card below.
  const scopeTenant = assetUsageTenantId
    ? tenants?.find((tenant) => tenant.id === assetUsageTenantId)
    : undefined
  const scopeLabel = !assetUsageTenantId
    ? null
    : scopeTenant
      ? `${scopeTenant.name} (${scopeTenant.slug})`
      : assetUsageTenantId === 'global'
        ? 'global storage'
        : 'the selected workspace'

  return (
    <div
      id='dashboard-workspaces'
      tabIndex={-1}
      className='grid scroll-mt-20 gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(320px,0.8fr)]'
    >
      <Card>
        <CardHeader className='flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between'>
          <div>
            <CardTitle className='text-base'>Tenant Workspaces</CardTitle>
            <p className='text-sm text-foreground/80'>
              Workspace access with user count, media usage, and operational status.
            </p>
            {!assetUsageLoading && !assetUsageUnavailable && scopeLabel && (
              <p className='text-sm text-foreground/80'>
                Media totals cover only {scopeLabel}.
              </p>
            )}
          </div>
          <Badge variant='outline'>
            {assetUsageLoading
              ? 'Loading media…'
              : assetUsageUnavailable
                ? 'Media usage unavailable'
                : `${formatBytes(totalMediaBytes)} / ${totalMediaAssets} assets`}
          </Badge>
        </CardHeader>
        <CardContent>
          {Boolean(tenantsError) && (
            <ErrorBanner message='Failed to load tenants. Please try again.' />
          )}

          {tenantsLoading && (
            <div className='grid gap-4 md:grid-cols-2'>
              <TenantCardSkeleton />
              <TenantCardSkeleton />
            </div>
          )}

          {tenants && tenants.length === 0 && (
            <div className='rounded-md border py-8 text-center'>
              <p className='text-foreground/80'>
                No tenants found. Create first tenant to start operating EdgeCMS.
              </p>
              {canCreateTenant && (
                <Button asChild className='mt-4'>
                  <Link to='/admin/tenants/new'>
                    <Plus className='mr-2 size-4' />
                    Create tenant
                  </Link>
                </Button>
              )}
            </div>
          )}

          {!tenantsLoading && !tenants && !tenantsError && (
            <div className='rounded-md border py-8 text-center'>
              <p className='font-medium text-amber-700 dark:text-amber-400'>
                Tenant data unavailable
              </p>
            </div>
          )}

          {tenants && tenants.length > 6 && (
            <input
              type='search'
              aria-label='Find a workspace'
              placeholder='Find by name or slug'
              className='mb-3 h-11 w-full rounded-md border border-muted-foreground bg-background px-3 focus-visible:ring-2 focus-visible:ring-ring'
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          )}
          {tenants?.length && !filtered.length ? (
            <p role='status'>No matching workspaces.</p>
          ) : null}
          {tenants && tenants.length > 0 && (
            <div className='grid gap-4 md:grid-cols-2'>
              {filtered.map((tenant) => {
                // Only the summary-scoped tenant has media data; other cards
                // omit the line (header names the scope) rather than each
                // falsely reporting its own media as unavailable.
                const usage = assetUsageByTenantId.get(tenant.id)
                return (
                  <Card key={tenant.id} className='bg-muted/20'>
                    <CardHeader className='flex flex-row flex-wrap items-start justify-between pb-3'>
                      <div className='min-w-0 space-y-1 wrap-anywhere'>
                        <CardTitle className='text-base'>{tenant.name}</CardTitle>
                        <code className='rounded bg-muted px-2 py-0.5 text-xs'>{tenant.slug}</code>
                      </div>
                      <Badge variant={tenant.status === 'active' ? 'default' : 'secondary'}>
                        {tenant.status}
                      </Badge>
                    </CardHeader>
                    <CardContent>
                      <div className='flex flex-wrap items-center justify-between gap-3'>
                        <div className='space-y-1 text-sm text-foreground/80'>
                          <div className='flex items-center gap-1'>
                            <Users className='h-3.5 w-3.5' />
                            <span>
                              {tenant.userCount == null
                                ? 'Users unavailable'
                                : `${tenant.userCount} users`}
                            </span>
                          </div>
                          {usage && !assetUsageLoading && !assetUsageUnavailable && (
                            <div className='flex items-center gap-1'>
                              <HardDrive className='h-3.5 w-3.5' />
                              <span>
                                {formatBytes(usage.totalBytes)} / {usage.assetCount} assets
                              </span>
                            </div>
                          )}
                          <div>Locale catalog: {tenant.localeCatalog.length}</div>
                          <div>
                            Upload cap: {formatBytes(tenant.mediaUploadMaxBytes)}, resize{' '}
                            {tenant.mediaUploadMaxDimension}px
                          </div>
                        </div>
                        {tenant.status === 'active' && isValidTenantSlug(tenant.slug) && (
                          <Button asChild variant='outline' size='sm'>
                            <Link
                              preload={false}
                              to='/tenants/$tenantSlug/collections'
                              params={{ tenantSlug: tenant.slug }}
                              aria-label={`Open ${tenant.name}`}
                            >
                              Open
                            </Link>
                          </Button>
                        )}
                      </div>
                    </CardContent>
                  </Card>
                )
              })}
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className='text-base'>Largest workspaces by users</CardTitle>
          <p className='text-sm text-foreground/80'>Top workspaces by assigned admin users.</p>
        </CardHeader>
        <CardContent className='space-y-3'>
          {tenantsLoading ? (
            <>
              <Skeleton className='h-12 w-full' />
              <Skeleton className='h-12 w-full' />
              <Skeleton className='h-12 w-full' />
            </>
          ) : tenantsError || tenants === undefined ? (
            <p className='text-sm text-foreground/80'>
              Tenant data unavailable — largest workspaces cannot be shown.
            </p>
          ) : topTenants && topTenants.length > 0 ? (
            topTenants.map((tenant, index) => (
              <div
                key={tenant.id}
                className='flex flex-wrap items-center justify-between gap-2 wrap-anywhere rounded-md border p-3'
              >
                <div className='flex items-center gap-3'>
                  <div className='flex h-7 w-7 items-center justify-center rounded-md bg-muted text-xs font-medium'>
                    {index + 1}
                  </div>
                  <div>
                    <div className='text-sm font-medium'>{tenant.name}</div>
                    <div className='text-sm text-foreground/80'>{tenant.slug}</div>
                  </div>
                </div>
                <Badge variant='outline'>
                  {tenant.userCount == null ? 'Users unavailable' : `${tenant.userCount} users`}
                </Badge>
              </div>
            ))
          ) : (
            <p className='text-sm text-foreground/80'>No tenant activity yet.</p>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
