import { getCurrentTenantSlug, setCurrentTenantSlug } from '@/lib/tenant-storage'
import { createFileRoute } from '@tanstack/react-router'
import { DashboardPage } from '@/features/dashboard/dashboard-page'

export const Route = createFileRoute('/_authenticated/')({
  beforeLoad: ({ preload }) => {
    if (!preload && getCurrentTenantSlug()) setCurrentTenantSlug(null)
  },
  component: function HomePage() {
    const { user } = Route.useRouteContext()
    return <DashboardPage actorId={user.id} />
  },
})
