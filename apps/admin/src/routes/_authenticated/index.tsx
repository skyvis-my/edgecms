import { getCurrentTenantSlug, setCurrentTenantSlug } from '@/lib/tenant-storage'
import { createFileRoute, Link } from '@tanstack/react-router'
import { ErrorBanner } from '@/components/error-banner'
import { AuthPageHeader } from '@/components/layout/auth-page-header'
import { Main } from '@/components/layout/main'
import { Button } from '@/components/ui/button'
import { DashboardPage } from '@/features/dashboard/dashboard-page'
import { useTenantWorkspaces } from '@/features/tenants/api'
import { hasSuperAdminRole } from '@/lib/admin-role'

export const Route = createFileRoute('/_authenticated/')({
  beforeLoad: ({ preload }) => {
    if (!preload && getCurrentTenantSlug()) setCurrentTenantSlug(null)
  },
  component: HomePage,
})

function HomePage() {
  const { user } = Route.useRouteContext()
  return hasSuperAdminRole(user.role) ? <DashboardPage actorId={user.id} /> : <WorkspacePicker userId={user.id} />
}

function WorkspacePicker({ userId }: { userId: unknown }) {
  const { data: workspaces, isLoading, isError, refetch } = useTenantWorkspaces(userId)

  return (
    <>
      <AuthPageHeader />
      <Main className='flex flex-1 flex-col gap-4 sm:gap-6'>
        <h2 className='text-2xl font-bold tracking-tight'>Your workspaces</h2>
        {isLoading && <p role='status'>Loading workspaces…</p>}
        {isError && (
          <div className='flex flex-col items-start gap-3'>
            <ErrorBanner message='Failed to load your workspaces.' />
            <Button variant='outline' onClick={() => void refetch()}>Retry</Button>
          </div>
        )}
        {workspaces?.length === 0 && (
          <p className='text-muted-foreground'>Ask a tenant administrator to give you workspace access.</p>
        )}
        {!!workspaces?.length && (
          <ul className='space-y-2'>
            {workspaces.map((workspace) => (
              <li key={workspace.id}>
                <Link
                  className='inline-flex flex-col rounded-md border px-4 py-3 hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring'
                  to='/tenants/$tenantSlug/collections'
                  params={{ tenantSlug: workspace.slug }}
                >
                  <span className='font-medium'>{workspace.name}</span>
                  {workspace.name !== workspace.slug && (
                    <span className='text-sm text-muted-foreground'>{workspace.slug}</span>
                  )}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Main>
    </>
  )
}
